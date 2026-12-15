import { Hono } from 'hono';
import type { Env } from '../env.js';
import { assertBearer } from '../lib/secure.js';
import { AppError } from '../lib/errors.js';

export type AppEnv = { Bindings: Env; Variables: { bodyBytes: Uint8Array } };

/**
 * Admin API. Semua rute di sini wajib `API_KEY`.
 * Fase 0: belum ada modul, jadi fallback-nya 404 dengan envelope NOT_FOUND.
 */
export const admin = new Hono<AppEnv>();

admin.use('*', async (c, next) => {
  assertBearer(c.req.header('authorization'), c.env.API_KEY);
  await next();
});

admin.all('*', () => {
  throw new AppError('NOT_FOUND');
});