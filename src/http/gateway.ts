import { Hono } from 'hono';
import {
  applyGatewayGuard,
  authenticateGateway,
  loadGatewaySettings,
  requireGatewayScope,
} from './gateway-auth.js';
import { AppError } from '../lib/errors.js';
import { listEnabledModelAliases } from '../modules/model-map.js';
import { handleChatCompletions } from '../modules/router.js';
import type { AppEnv } from './admin.js';

/**
 * Gateway OpenAI-compatible.
 * - Kredensial /v1/*: client key (`af_...`) atau ROUTER_KEY (master, semua
 *   scope, tanpa bucket). API_KEY admin tidak diterima di sini (401).
 * - GET /v1/models: wajib kredensial dengan scope `models`; bebas kill switch.
 * - POST /v1/chat/completions: wajib scope `chat` (client key) atau ROUTER_KEY
 *   master; router_enabled=0 -> 503 ROUTER_OFF, maintenance=1 -> 503 MAINTENANCE.
 * - Fase 10: ROUTER_KEY boleh berganti; kunci lama sah 24 jam (M19).
 * - Fase 11: client key + scope + model_allow + token bucket (M14).
 * - Fase 39: kunci router + kill switch dibaca dalam 1 query settings.
 * - Fase 40: auth chat dipindah ke router agar query settings ikut batch D1
 *   pra-upstream (hemat 1 roundtrip D1 per request chat).
 */
export const gateway = new Hono<AppEnv>();

gateway.get('/models', async (c) => {
  const settings = await loadGatewaySettings(c.env.DB);
  const auth = await authenticateGateway(c, settings);
  requireGatewayScope(auth, 'models');
  const aliases = await listEnabledModelAliases(c.env.DB);
  return c.json({
    object: 'list',
    data: aliases.map((id) => ({ id, object: 'model' })),
  });
});

gateway.post('/chat/completions', async (c) => handleChatCompletions(c));

gateway.all('*', async (c) => {
  const settings = await loadGatewaySettings(c.env.DB);
  const auth = await authenticateGateway(c, settings);
  applyGatewayGuard(c, auth, settings);
  throw new AppError('NOT_FOUND');
});
