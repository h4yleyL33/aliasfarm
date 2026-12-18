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
 * Cron: slot sudah dideklarasikan di wrangler.jsonc. Fase 5 menjalankan
 * pelacak warmup di setiap slot (`onboarded→warm`, `warmup_day > 7` → `warm→active`);
 * slot probe/rollup/purge/MX menyusul di fase berikutnya.
 */
async function scheduled(controller: ScheduledController, env: Env): Promise<void> {
  console.log('cron', controller.cron);
  const result = await runWarmupCron(env.DB);
  if (result.warmed > 0 || result.activated > 0) {
    console.log('cron_warmup', JSON.stringify(result));
  }
  if (controller.cron === '*/15 * * * *') {
    const probe = await runProbeCron(env);
    console.log('cron_probe', JSON.stringify(probe));
  }
  if (controller.cron === '0 * * * *') {
    const removed = await purgeExpiredCache(env.DB);
    console.log('cron_cache_purge', JSON.stringify({ removed }));
  }
  if (controller.cron === '0 0 * * *') {
    // M14: reset token bucket client key ke min(daily_cap, 5) + used_today 00:00 UTC.
    const clientKeys = await resetClientKeyTokens(env.DB);
    const accounts = await resetUsedToday(env.DB);
    console.log('cron_daily_reset', JSON.stringify({ client_keys: clientKeys, accounts }));
  }
  if (controller.cron === '30 3 * * *') {
    // M11: selalu dry-run + `purge.report`; apply hanya bila purge_enabled=1.
    const purge = await runPurgeCron(env);
    console.log('cron_purge', JSON.stringify(purge));
  }
}

export default {
  fetch: app.fetch,
  email,
  scheduled,
} satisfies ExportedHandler<Env>;
