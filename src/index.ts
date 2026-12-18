import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Env } from './env.js';
import { AppError, errorEnvelope, ERROR_STATUS } from './lib/errors.js';
import { bodyGuard } from './lib/guard.js';
import { SESSION_COOKIE, verifySessionToken } from './lib/session.js';
import { api, v1 } from './http/router.js';
import { loginPageHtml, monitorPageHtml } from './http/dashboard-page.js';
import type { AppEnv } from './http/admin.js';
import { handleInboundEmail } from './modules/mail.js';
import { resetUsedToday, runWarmupCron } from './modules/accounts.js';
import { runProbeCron } from './modules/probes.js';
import { purgeExpiredCache } from './modules/cache.js';
import { resetClientKeyTokens } from './modules/client-keys.js';
import { runPurgeCron } from './modules/purge.js';
import { runBackupCron } from './modules/backup.js';
import { runDomainHealthCron } from './modules/domains.js';
import { runAlertCron } from './modules/alerts.js';
import { runMetricsDailyCron, runMetricsHourlyCron } from './modules/metrics.js';
import { checkStaleRescue } from './modules/rescue.js';
import { runWebhookCron } from './modules/webhooks.js';

const app = new Hono<AppEnv>();

app.use('/api/*', bodyGuard);
app.use('/v1/*', bodyGuard);

app.route('/api', api);
app.route('/v1', v1);

/** M15: halaman dashboard (HTML inline, tanpa framework/CDN). */
app.get('/login', (c) => c.html(loginPageHtml()));
app.get('/monitor', async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!(await verifySessionToken(c.env.API_KEY, token))) {
    return c.redirect('/login', 302);
  }
  return c.html(monitorPageHtml());
});

app.notFound(() => {
  throw new AppError('NOT_FOUND');
});

/**
 * Catch-all terakhir (Fase 10): hanya di sini status & body error ditulis.
 * AppError memakai envelope yang sama; error tak terduga menjadi 500 INTERNAL
 * dengan pesan tetap, tanpa stack dan tanpa nama internal.
 */
app.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(errorEnvelope(error), error.status as never);
  }
  console.error('unhandled_error', error);
  const fallback = new AppError('INTERNAL');
  return c.json(errorEnvelope(fallback), ERROR_STATUS.INTERNAL as never);
});

/** Email handler (M4): disposisi per penerima, simpan OTP, teruskan sisanya. */
async function email(message: ForwardableEmailMessage, env: Env): Promise<void> {
  try {
    await handleInboundEmail(env, message);
  } catch (error) {
    console.error('email_handler_error', error);
    message.setReject('aliasfarm: email handler gagal');
  }
}

/**
 * Cron: slot dideklarasikan di wrangler.jsonc.
 * - setiap slot: pelacak warmup (`onboarded→warm`, `warmup_day > 7` → `warm→active`)
 * - `0 * * * *`: bersihkan cache kedaluwarsa + backup inkremental per jam (retensi 7 hari)
 * - `0 4 * * *`: backup penuh harian (retensi 30 hari)
 * - tiap 6 jam (0 slash-6): cek kesehatan MX semua domain aktif lewat DoH
 * - `30 3 * * *`: laporan purge; apply bila purge_enabled=1 atau purge_once=1
 * - `0 0 * * *`: reset token bucket client key + used_today
 */
async function scheduled(controller: ScheduledController, env: Env): Promise<void> {
  console.log('cron', controller.cron);
  const result = await runWarmupCron(env.DB);
  if (result.warmed > 0 || result.activated > 0) {
    console.log('cron_warmup', JSON.stringify(result));
  }
  if (controller.cron === '* * * * *') {
    // M16: kirim alert yang belum terkirim & memenuhi ambang ke Telegram.
    const alerts = await runAlertCron(env);
    console.log('cron_alerts', JSON.stringify(alerts));
    // M20 (Fase 21): proses antrean webhook (retry/DLQ) tiap menit.
    const hooks = await runWebhookCron(env);
    console.log('cron_webhooks', JSON.stringify(hooks));
  }
  if (controller.cron === '*/15 * * * *') {
    const probe = await runProbeCron(env);
    console.log('cron_probe', JSON.stringify(probe));
    // M10: item rescue terbuka > 14 hari -> alert warn rescue.stale sekali.
    const stale = await checkStaleRescue(env);
    if (stale > 0) console.log('cron_rescue_stale', JSON.stringify({ alerts: stale }));
  }
  if (controller.cron === '0 */6 * * *') {
    // M2/Fase 15: cek MX lewat DoH tiap 6 jam; transisi tulis domain.mx_ok/mx_fail.
    const domains = await runDomainHealthCron(env);
    console.log('cron_domain_health', JSON.stringify(domains));
  }
  if (controller.cron === '0 * * * *') {
    const removed = await purgeExpiredCache(env.DB);
    console.log('cron_cache_purge', JSON.stringify({ removed }));
    // M17: rollup metrik per bucket jam (idempoten, hitung ulang).
    const metrics = await runMetricsHourlyCron(env);
    console.log('cron_metrics_hourly', JSON.stringify(metrics));
    // M18: backup per jam ke inc/YYYY-MM-DDTHH.sql + manifest, prune > 7 hari.
    const inc = await runBackupCron(env, 'inc');
    console.log('cron_backup_inc', JSON.stringify({ key: inc.key, size: inc.size, sha256: inc.sha256, pruned: inc.pruned }));
  }
  if (controller.cron === '0 4 * * *') {
    // M18: backup penuh harian ke backup/YYYY-MM-DD.sql + manifest, prune > 30 hari.
    const full = await runBackupCron(env, 'full');
    console.log('cron_backup_full', JSON.stringify({ key: full.key, size: full.size, sha256: full.sha256, pruned: full.pruned }));
  }
  if (controller.cron === '0 0 * * *') {
    // M14: reset token bucket client key ke min(daily_cap, 5) + used_today 00:00 UTC.
    const clientKeys = await resetClientKeyTokens(env.DB);
    const accounts = await resetUsedToday(env.DB);
    console.log('cron_daily_reset', JSON.stringify({ client_keys: clientKeys, accounts }));
    // M17: gabung bucket jam -> hari, retensi requests 30 hari + metrics 400 hari.
    const metrics = await runMetricsDailyCron(env);
    console.log('cron_metrics_daily', JSON.stringify(metrics));
  }
  if (controller.cron === '30 3 * * *') {
    // M11: selalu dry-run + `purge.report`; apply bila purge_enabled=1
    // (permanen, tidak direset) atau purge_once=1 (sekali pakai).
    const purge = await runPurgeCron(env);
    console.log('cron_purge', JSON.stringify(purge));
  }
}

export default {
  fetch: app.fetch,
  email,
  scheduled,
} satisfies ExportedHandler<Env>;
