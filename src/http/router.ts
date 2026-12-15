import { Hono } from 'hono';
import type { AppEnv } from './admin.js';
import { admin } from './admin.js';
import { gateway } from './gateway.js';

/**
 * Urutan jalur auth (tidak boleh saling menembus):
 *   /api/health  -> publik
 *   /api/*       -> API_KEY (di dalam `admin`)
 *   /v1/*        -> client key (Fase 11; Fase 0 stub 503)
 */
export const api = new Hono<AppEnv>();

api.get('/health', (c) => c.json({ ok: true }));
api.route('/', admin);

export const v1 = gateway;