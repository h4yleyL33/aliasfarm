import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../env.js';
import { assertBearer } from '../lib/secure.js';
import { AppError } from '../lib/errors.js';
import { readJsonObject, requireString, optionalInt } from '../lib/validate.js';
import {
  ACCOUNT_HEALTH,
  ACCOUNT_STATES,
  createAccount,
  listAccounts,
  revealAccountSecrets,
  toPublicAccount,
  verifyAccountTotp,
} from '../modules/accounts.js';

export type AppEnv = { Bindings: Env; Variables: { bodyBytes: Uint8Array } };

/**
 * Admin API. Semua rute di sini wajib `API_KEY`.
 * Rute yang belum diimplementasikan jatuh ke fallback 404 NOT_FOUND.
 */
export const admin = new Hono<AppEnv>();

admin.use('*', async (c, next) => {
  assertBearer(c.req.header('authorization'), c.env.API_KEY);
  await next();
});

// ---------- M5/M8: accounts ----------

admin.get('/accounts', async (c) => {
  const rows = await listAccounts(c.env.DB);
  const accounts = rows.map(toPublicAccount);
  return c.json({ accounts, count: accounts.length });
});

admin.post('/accounts', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const alias = requireString(body, 'alias', { min: 3, max: 254 });
  if (!/^[^@\s]+@[^@\s]+$/.test(alias)) throw new AppError('VALIDATION', { field: 'alias' });
  const providerSlug = requireString(body, 'provider_slug', { min: 1, max: 40 });
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(providerSlug)) {
    throw new AppError('VALIDATION', { field: 'provider_slug' });
  }
  const email = requireString(body, 'email', { min: 3, max: 254 });

  const state = body.state === undefined ? 'created' : requireString(body, 'state', { max: 20 });
  if (!(ACCOUNT_STATES as readonly string[]).includes(state)) {
    throw new AppError('VALIDATION', { field: 'state' });
  }
  const health = body.health === undefined ? 'unknown' : requireString(body, 'health', { max: 20 });
  if (!(ACCOUNT_HEALTH as readonly string[]).includes(health)) {
    throw new AppError('VALIDATION', { field: 'health' });
  }

  // password & TOTP selalu dibuat Worker; klien tidak boleh mengirim rahasia.
  if ('password' in body || 'totp_secret' in body) {
    throw new AppError('VALIDATION', { field: 'secrets' });
  }

  const { account, secrets } = await createAccount(c.env, {
    alias,
    provider_slug: providerSlug,
    email,
    persona_id: optionalInt(body, 'persona_id', { min: 1 }) ?? null,
    state,
    health,
    with_password: true,
    with_totp: true,
    with_backup_codes: true,
  });

  // Rahasia hanya muncul di respons pembuatan ini, sekali. Setelah itu hanya
  // lewat `POST /api/accounts/:id/reveal`.
  return c.json({ account, secrets }, 201 as ContentfulStatusCode);
});

admin.post('/accounts/:id/reveal', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const field = (c.req.query('field') ?? 'password').toLowerCase();
  if (field !== 'password' && field !== 'totp' && field !== 'backup_codes') {
    throw new AppError('VALIDATION', { field: 'field' });
  }
  const secrets = await revealAccountSecrets(c.env, id, field);
  return c.json({ id, ...secrets });
});

admin.post('/accounts/:id/verify-totp', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const code = requireString(body, 'code', { min: 6, max: 8 });
  if (!/^\d{6,8}$/.test(code)) throw new AppError('VALIDATION', { field: 'code' });
  const at = optionalInt(body, 'at', { min: 0 });
  const now = at ?? Math.floor(Date.now() / 1000);
  const valid = await verifyAccountTotp(c.env, id, code, now);
  return c.json({ id, at: now, valid });
});

function requireIntParam(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new AppError('VALIDATION', { field: 'id' });
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new AppError('VALIDATION', { field: 'id' });
  return id;
}

admin.all('*', () => {
  throw new AppError('NOT_FOUND');
});
