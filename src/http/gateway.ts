import { Hono } from 'hono';
import { AppError } from '../lib/errors.js';
import { isOn } from '../lib/flags.js';
import type { AppEnv } from './admin.js';

/**
 * Gateway OpenAI-compatible.
 * Fase 0: stub. Auth client key baru ada di Fase 11, routing di Fase 9.
 * Kontrak status yang sudah final sejak sekarang:
 *   maintenance=1 -> 503 MAINTENANCE
 *   selain itu    -> 503 ROUTER_OFF (router_enabled=0)
 */
export const gateway = new Hono<AppEnv>();

gateway.all('*', (c) => {
  if (isOn(c.env.MAINTENANCE)) throw new AppError('MAINTENANCE');
  throw new AppError('ROUTER_OFF');
});