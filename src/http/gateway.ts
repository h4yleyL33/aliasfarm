import { Hono } from 'hono';
import { AppError } from '../lib/errors.js';
import { getSettingBool } from '../lib/settings.js';
import { listEnabledModelAliases } from '../modules/model-map.js';
import type { AppEnv } from './admin.js';

/**
 * Gateway OpenAI-compatible.
 * Fase 6: GET /v1/models dibebaskan dari kill switch (metadata, bukan trafik)
 * dan mengembalikan alias model_map yang enabled.
 * Auth client key baru ada di Fase 11, routing chat di Fase 9.
 * Kontrak rute trafik (/v1/* selain models):
 *   maintenance=1     -> 503 MAINTENANCE
 *   router_enabled=0  -> 503 ROUTER_OFF
 */
export const gateway = new Hono<AppEnv>();

gateway.get('/models', async (c) => {
  const aliases = await listEnabledModelAliases(c.env.DB);
  return c.json({
    object: 'list',
    data: aliases.map((id) => ({ id, object: 'model' })),
  });
});

gateway.all('*', async (c) => {
  if (await getSettingBool(c.env.DB, 'maintenance', false)) {
    throw new AppError('MAINTENANCE');
  }
  // Routing chat baru dibangun di Fase 9; sebelum itu tetap ROUTER_OFF.
  throw new AppError('ROUTER_OFF');
});
