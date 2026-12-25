import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Env } from './env.js';
import { AppError, errorEnvelope, ERROR_STATUS } from './lib/errors.js';
import { bodyGuard } from './lib/guard.js';
import { logError, logInfo } from './lib/log.js';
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
import { runAbliteratedRefill } from './modules/refill.js';

const app = new Hono<AppEnv>();

/** Fase 24: header keamanan dasar untuk semua respons (termasuk error). */
const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  // Halaman /login dan /monitor memakai script/style inline tanpa CDN.
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

app.use('*', async (c, next) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
  await next();
});

/** Cache pola regex per path rute Hono (`:param` satu segmen, `*` sisa path). */
const routePatternCache = new Map<string, RegExp>();

function compileRoutePath(path: string): RegExp {
  const cached = routePatternCache.get(path);
  if (cached) return cached;
  const parts = path.split('/').map((segment) => {
    if (segment === '*') return '.*';
    if (segment.startsWith(':') && segment.length > 1) return '[^/]+';
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  const pattern = new RegExp(`^${parts.join('/')}$`);
  routePatternCache.set(path, pattern);
  return pattern;
}

const METHOD_ORDER = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * Fase 24: metode salah pada rute yang ADA -> 405 METHOD_NOT_ALLOWED + Allow.
 * Path yang tidak dikenal sama sekali dilepas ke alur normal (auth/404).
 *
 * Fase 39: tabel rute dikompilasi sekali (bukan regex per route per request).
 * Path statis (mis. /api/health, /v1/chat/completions, /v1/models) cukup satu
 * lookup Map; hanya path dinamis yang mencoba regex.
 */
interface RouteMethodEntry {
  methods: Set<string>;
  allow: string;
}

interface RouteTable {
  exact: Map<string, RouteMethodEntry>;
  dynamic: { pattern: RegExp; entry: RouteMethodEntry }[];
}

let routeTableCache: RouteTable | null = null;

function buildRouteTable(): RouteTable {
  const exact = new Map<string, RouteMethodEntry>();
  const dynamic = new Map<string, RouteMethodEntry>();
  for (const route of app.routes) {
    const routeMethod = String(route.method ?? '').toUpperCase();
    if (!routeMethod || routeMethod === 'ALL') continue;
    const target = route.path.includes(':') || route.path.includes('*') ? dynamic : exact;
    let entry = target.get(route.path);
    if (!entry) {
      entry = { methods: new Set<string>(), allow: '' };
      target.set(route.path, entry);
    }
    entry.methods.add(routeMethod);
    // Hono melayani HEAD lewat handler GET.
    if (routeMethod === 'GET') entry.methods.add('HEAD');
  }
  const finalize = (entry: RouteMethodEntry): void => {
    const allow = [...entry.methods].sort((a, b) => {
      const ai = METHOD_ORDER.indexOf(a);
      const bi = METHOD_ORDER.indexOf(b);
      if (ai === -1 && bi === -1) return a.localeCompare(b);
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });
    entry.allow = allow.join(', ');
  };
  for (const entry of exact.values()) finalize(entry);
  for (const entry of dynamic.values()) finalize(entry);
  return {
    exact,
    dynamic: [...dynamic.entries()].map(([path, entry]) => ({ pattern: compileRoutePath(path), entry })),
  };
}

function routeEntryFor(pathname: string): RouteMethodEntry | null {
  if (!routeTableCache) routeTableCache = buildRouteTable();
  const exact = routeTableCache.exact.get(pathname);
  if (exact) return exact;
  for (const candidate of routeTableCache.dynamic) {
    if (candidate.pattern.test(pathname)) return candidate.entry;
  }
  return null;
}

app.use('*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  // Fase 40: Hono sudah menghitung path; hindari parsing URL kedua kalinya.
  const entry = routeEntryFor(c.req.path);
  if (!entry || entry.methods.has(method)) return next();
  const allow = entry.allow.split(', ');
  c.header('Allow', entry.allow);
  const error = new AppError('METHOD_NOT_ALLOWED', { method, allow });
  return c.json(errorEnvelope(error), 405 as never);
});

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
 * Fase 24: log error diredaksi lewat `logError` (nilai secret tidak ditulis).
 */
app.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(errorEnvelope(error), error.status as never);
  }
  logError('unhandled_error', c.env, error);
  const fallback = new AppError('INTERNAL');
  return c.json(errorEnvelope(fallback), ERROR_STATUS.INTERNAL as never);
});

/** Email handler (M4): disposisi per penerima, simpan OTP, teruskan sisanya. */
async function email(message: ForwardableEmailMessage, env: Env): Promise<void> {
  try {
    await handleInboundEmail(env, message);
  } catch (error) {
    logError('email_handler_error', env, error);
    message.setReject('aliasfarm: email handler gagal');
  }
}

/**
 * Cron: 5 slot di wrangler.jsonc (maksimal Workers Free = 5 cron trigger).
 * - setiap slot: pelacak warmup (`onboarded→warm`, `warmup_day > 7` → `warm→active`)
 * - `* * * * *`: alert Telegram + antrean webhook berurutan (setiap menit)
 * - tiap 15 menit: probe akun + rescue stale
 * - `0 * * * *`: cache purge + rollup metrik 1h + backup inkremental; pada jam
 *   UTC kelipatan 6 juga cek MX domain lewat DoH; pada jam UTC 03:00 juga
 *   laporan purge harian (apply bila purge_enabled=1 atau purge_once=1)
 * - `0 4 * * *`: backup penuh harian (retensi 30 hari)
 * - `0 0 * * *`: reset token bucket client key + used_today + rollup harian
 *
 * Slot lama tiap-6-jam dan 03:30 tetap dikenali agar harness lokal
 * (`/__scheduled?cron=...`) bisa menguji job gabungan tanpa menunggu jam UTC.
 */
async function scheduled(controller: ScheduledController, env: Env): Promise<void> {
  logInfo('cron', env, controller.cron);
  const scheduledMs = typeof controller.scheduledTime === 'number' ? controller.scheduledTime : Number.NaN;
  const utcHour = Number.isNaN(scheduledMs) ? null : new Date(scheduledMs).getUTCHours();
  const isHourlySlot = controller.cron === '0 * * * *';
  const result = await runWarmupCron(env.DB);
  if (result.warmed > 0 || result.activated > 0) {
    logInfo('cron_warmup', env, JSON.stringify(result));
  }
  if (controller.cron === '* * * * *') {
    // M16: kirim alert yang belum terkirim & memenuhi ambang ke Telegram.
    const alerts = await runAlertCron(env);
    logInfo('cron_alerts', env, JSON.stringify(alerts));
    // M20 (Fase 21): proses antrean webhook (retry/DLQ) tiap menit.
    const hooks = await runWebhookCron(env);
    logInfo('cron_webhooks', env, JSON.stringify(hooks));
  }
  if (controller.cron === '*/15 * * * *') {
    const probe = await runProbeCron(env);
    logInfo('cron_probe', env, JSON.stringify(probe));
    // M10: item rescue terbuka > 14 hari -> alert warn rescue.stale sekali.
    const stale = await checkStaleRescue(env);
    if (stale > 0) logInfo('cron_rescue_stale', env, JSON.stringify({ alerts: stale }));
    // Fase 32: auto-refill akun Abliterated.cc bila saldo/akun sehat kurang.
    const refill = await runAbliteratedRefill(env);
    if (refill.action !== 'disabled' && refill.action !== 'enough') {
      logInfo('cron_refill_abliterated', env, JSON.stringify(refill));
    }
  }
  const runDomainHealth =
    controller.cron === '0 */6 * * *' || (isHourlySlot && utcHour !== null && utcHour % 6 === 0);
  if (runDomainHealth) {
    // M2/Fase 15: cek MX lewat DoH tiap 6 jam; transisi tulis domain.mx_ok/mx_fail.
    const domains = await runDomainHealthCron(env);
    logInfo('cron_domain_health', env, JSON.stringify(domains));
  }
  if (controller.cron === '0 * * * *') {
    const removed = await purgeExpiredCache(env.DB);
    logInfo('cron_cache_purge', env, JSON.stringify({ removed }));
    // M17: rollup metrik per bucket jam (idempoten, hitung ulang).
    const metrics = await runMetricsHourlyCron(env);
    logInfo('cron_metrics_hourly', env, JSON.stringify(metrics));
    // M18: backup per jam ke inc/YYYY-MM-DDTHH.sql + manifest, prune > 7 hari.
    const inc = await runBackupCron(env, 'inc');
    logInfo('cron_backup_inc', env, JSON.stringify({ key: inc.key, size: inc.size, sha256: inc.sha256, pruned: inc.pruned }));
  }
  if (controller.cron === '0 4 * * *') {
    // M18: backup penuh harian ke backup/YYYY-MM-DD.sql + manifest, prune > 30 hari.
    const full = await runBackupCron(env, 'full');
    logInfo('cron_backup_full', env, JSON.stringify({ key: full.key, size: full.size, sha256: full.sha256, pruned: full.pruned }));
  }
  if (controller.cron === '0 0 * * *') {
    // M14: reset token bucket client key ke min(daily_cap, 5) + used_today 00:00 UTC.
    const clientKeys = await resetClientKeyTokens(env.DB);
    const accounts = await resetUsedToday(env.DB);
    logInfo('cron_daily_reset', env, JSON.stringify({ client_keys: clientKeys, accounts }));
    // M17: gabung bucket jam -> hari, retensi requests 30 hari + metrics 400 hari.
    const metrics = await runMetricsDailyCron(env);
    logInfo('cron_metrics_daily', env, JSON.stringify(metrics));
  }
  const runPurge = controller.cron === '30 3 * * *' || (isHourlySlot && utcHour === 3);
  if (runPurge) {
    // M11: selalu dry-run + `purge.report`; apply bila purge_enabled=1
    // (permanen, tidak direset) atau purge_once=1 (sekali pakai).
    const purge = await runPurgeCron(env);
    logInfo('cron_purge', env, JSON.stringify(purge));
  }
}

export default {
  fetch: app.fetch,
  email,
  scheduled,
} satisfies ExportedHandler<Env>;
