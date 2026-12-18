import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppEnv } from './admin.js';
import { admin } from './admin.js';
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

/**
 * Urutan jalur auth (tidak boleh saling menembus):
 *   /api/health  -> publik
 *   /api/login   -> publik (body.key dibandingkan timing-safe dengan API_KEY)
 *   /api/*       -> API_KEY (Bearer) atau cookie sesi dashboard (di `admin`)
 *   /v1/*        -> client key (Fase 11)
 */
export const api = new Hono<AppEnv>();

api.get('/health', (c) => c.json({ ok: true }));

/** M15: login dashboard; sukses memasang cookie sesi HttpOnly + cookie CSRF. */
api.post('/login', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const key = typeof body.key === 'string' ? body.key : '';
  if (!key || !(await timingSafeEqual(key, c.env.API_KEY))) {
    throw new AppError('UNAUTHORIZED');
  }
  const token = await createSessionToken(c.env.API_KEY);
  const csrf = generateCsrfToken();
  const base = { sameSite: 'Strict' as const, secure: true, maxAge: SESSION_TTL_SECONDS, path: '/' };
  setCookie(c, SESSION_COOKIE, token, { ...base, httpOnly: true });
  setCookie(c, CSRF_COOKIE, csrf, { ...base, httpOnly: false });
  return c.json({ ok: true, expires_in: SESSION_TTL_SECONDS, csrf });
});

api.route('/', admin);

export const v1 = gateway;