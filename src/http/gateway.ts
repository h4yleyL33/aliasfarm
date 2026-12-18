import { Hono } from 'hono';
import { AppError } from '../lib/errors.js';
import { getSettingBool } from '../lib/settings.js';
import { bearerToken } from '../lib/secure.js';
import { routerKeyMatches } from '../modules/router-key.js';
import { listEnabledModelAliases } from '../modules/model-map.js';
import { handleChatCompletions } from '../modules/router.js';
import type { AppEnv } from './admin.js';
import type { Context } from 'hono';

/**
 * Gateway OpenAI-compatible.
 * - GET /v1/models: metadata, bebas kill switch & tanpa auth (keputusan Fase 6).
 * - Trafik /v1/* lain: wajib `Authorization: Bearer <ROUTER_KEY>`, lalu
 *   router_enabled=0 -> 503 ROUTER_OFF, maintenance=1 -> 503 MAINTENANCE.
 * - POST /v1/chat/completions: router inti M13 (Fase 8).
 * - Fase 10: ROUTER_KEY boleh berganti; kunci lama sah 24 jam (M19).
 * Auth client key menyusul Fase 11.
 */
export const gateway = new Hono<AppEnv>();

gateway.get('/models', async (c) => {
  const aliases = await listEnabledModelAliases(c.env.DB);
  return c.json({
    object: 'list',
    data: aliases.map((id) => ({ id, object: 'model' })),
  });
});

async function guardTraffic(c: Context<AppEnv>): Promise<void> {
  const token = bearerToken(c.req.header('authorization'));
  if (!(await routerKeyMatches(c.env, c.env.DB, token))) {
    throw new AppError('UNAUTHORIZED');
  }
  if (!(await getSettingBool(c.env.DB, 'router_enabled', false))) {
    throw new AppError('ROUTER_OFF');
  }
  if (await getSettingBool(c.env.DB, 'maintenance', false)) {
    throw new AppError('MAINTENANCE');
  }
}

gateway.post('/chat/completions', async (c) => {
  await guardTraffic(c);
  return handleChatCompletions(c);
});

gateway.all('*', async (c) => {
  await guardTraffic(c);
  throw new AppError('NOT_FOUND');
});
