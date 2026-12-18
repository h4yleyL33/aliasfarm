import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from './admin.js';
import { admin, dashboard, dashboardAuth } from './admin.js';
import { gateway } from './gateway.js';
import { AppError } from '../lib/errors.js';
import { timingSafeEqual } from '../lib/secure.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionToken,
  generateCsrfToken,
} from '../lib/session.js';
import { readJsonObject } from '../lib/validate.js';
import { openRequestStream } from '../modules/dashboard.js';

/**
 * Urutan jalur auth (tidak boleh saling menembus):
 *   /api/health       -> publik
 *   /api/login        -> publik (body.key dibandingkan timing-safe dengan API_KEY)
 *   /api/logout       -> cookie sesi dashboard saja (dashboardAuth)
 *   /api/stream       -> cookie sesi dashboard saja (dashboardAuth)
 *   /api/dashboard/*  -> cookie sesi dashboard saja (app `dashboard`)
 *   /api/*            -> API_KEY (x-api-key / Bearer) di `admin` (rute mesin)
 *   /v1/*             -> client key (Fase 11)
 */
export const api = new Hono<AppEnv>();

api.get('/health', (c) => c.json({ ok: true }));

/** Jendela & ambang throttle login (Fase 12 closure): 3 gagal/60 dtk -> delay 1 dtk. */
const LOGIN_FAIL_WINDOW_SECONDS = 60;
const LOGIN_FAIL_THRESHOLD = 3;
const LOGIN_THROTTLE_MS = 1000;

function clientIp(req: Request): string {
  const cf = req.headers.get('cf-connecting-ip');
  if (cf !== null && cf.trim() !== '') return cf.trim();
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd !== null && fwd.trim() !== '') return fwd.split(',')[0].trim();
  return 'unknown';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** M15: login dashboard; sukses memasang cookie sesi HttpOnly + cookie CSRF. */
api.post('/login', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const key = typeof body.key === 'string' ? body.key : '';
  const ip = clientIp(c.req.raw);
  const now = Math.floor(Date.now() / 1000);
  // Prune kegagalan lebih tua dari 60 detik untuk IP ini.
  await c.env.DB
    .prepare('DELETE FROM login_failures WHERE ip = ? AND ts < ?')
    .bind(ip, now - LOGIN_FAIL_WINDOW_SECONDS)
    .run();
  const row = await c.env.DB
    .prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ?')
    .bind(ip)
    .first<{ n: number }>();
  // Sudah 3+ kegagalan dalam jendela: setiap attempt berikutnya dapat delay 1 detik.
  if (Number(row?.n ?? 0) >= LOGIN_FAIL_THRESHOLD) {
    await sleep(LOGIN_THROTTLE_MS);
  }
  if (!key || !(await timingSafeEqual(key, c.env.API_KEY))) {
    await c.env.DB.prepare('INSERT INTO login_failures (ip, ts) VALUES (?, ?)').bind(ip, now).run();
    throw new AppError('UNAUTHORIZED');
  }
  // Sukses: bersihkan riwayat kegagalan IP ini.
  await c.env.DB.prepare('DELETE FROM login_failures WHERE ip = ?').bind(ip).run();
  const token = await createSessionToken(c.env.API_KEY);
  const csrf = generateCsrfToken();
  const base = { sameSite: 'Strict' as const, secure: true, maxAge: SESSION_TTL_SECONDS, path: '/' };
  setCookie(c, SESSION_COOKIE, token, { ...base, httpOnly: true });
  setCookie(c, CSRF_COOKIE, csrf, { ...base, httpOnly: false });
  return c.json({ ok: true, expires_in: SESSION_TTL_SECONDS, csrf });
});

/** M15: logout dashboard — cookie-only, tanpa API_KEY. */
api.post('/logout', dashboardAuth, (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  deleteCookie(c, CSRF_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

/** SSE: 50 request terakhir lalu aliran langsung; 1 koneksi per sesi. */
api.get('/stream', dashboardAuth, (c) => {
  const key = getCookie(c, SESSION_COOKIE) ?? 'bearer';
  return openRequestStream(c.env.DB, key, c.req.raw.signal);
});

api.route('/dashboard', dashboard);

api.route('/', admin);

export const v1 = gateway;