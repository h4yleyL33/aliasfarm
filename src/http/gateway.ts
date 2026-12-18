import { Hono } from 'hono';
import { AppError } from '../lib/errors.js';
import { getSettingBool } from '../lib/settings.js';
import { bearerToken } from '../lib/secure.js';
import { routerKeyMatches } from '../modules/router-key.js';
import {
  findClientKeyByToken,
  keyHasScope,
  type ClientKeyRow,
  type ClientScope,
} from '../modules/client-keys.js';
import { listEnabledModelAliases } from '../modules/model-map.js';
import { handleChatCompletions } from '../modules/router.js';
import type { AppEnv } from './admin.js';
import type { Context } from 'hono';

/**
 * Gateway OpenAI-compatible.
 * - Kredensial /v1/*: client key (`af_...`) atau ROUTER_KEY (master, semua
 *   scope, tanpa bucket). API_KEY admin tidak diterima di sini (401).
 * - GET /v1/models: wajib kredensial dengan scope `models`; bebas kill switch.
 * - POST /v1/chat/completions: wajib scope `chat` (client key) atau ROUTER_KEY
 *   master; router_enabled=0 -> 503 ROUTER_OFF, maintenance=1 -> 503 MAINTENANCE.
 * - Fase 10: ROUTER_KEY boleh berganti; kunci lama sah 24 jam (M19).
 * - Fase 11: client key + scope + model_allow + token bucket (M14).
 */
export const gateway = new Hono<AppEnv>();

type GatewayAuth = { kind: 'router' } | { kind: 'client'; row: ClientKeyRow };

async function authenticate(c: Context<AppEnv>): Promise<GatewayAuth> {
  const token = bearerToken(c.req.header('authorization'));
  if (await routerKeyMatches(c.env, c.env.DB, token)) return { kind: 'router' };
  const row = await findClientKeyByToken(c.env.DB, token);
  if (row) return { kind: 'client', row };
  throw new AppError('UNAUTHORIZED');
}

function requireScope(auth: GatewayAuth, scope: ClientScope): void {
  if (auth.kind === 'router') return;
  if (!keyHasScope(auth.row, scope)) {
    throw new AppError('FORBIDDEN', { reason: 'scope_not_allowed', scope });
  }
}

gateway.get('/models', async (c) => {
  const auth = await authenticate(c);
  requireScope(auth, 'models');
  const aliases = await listEnabledModelAliases(c.env.DB);
  return c.json({
    object: 'list',
    data: aliases.map((id) => ({ id, object: 'model' })),
  });
});

async function guardTraffic(c: Context<AppEnv>, auth: GatewayAuth): Promise<void> {
  c.set('clientKey', auth.kind === 'client' ? auth.row : null);
  if (!(await getSettingBool(c.env.DB, 'router_enabled', false))) {
    throw new AppError('ROUTER_OFF');
  }
  if (await getSettingBool(c.env.DB, 'maintenance', false)) {
    throw new AppError('MAINTENANCE');
  }
}

gateway.post('/chat/completions', async (c) => {
  const auth = await authenticate(c);
  requireScope(auth, 'chat');
  await guardTraffic(c, auth);
  return handleChatCompletions(c);
});

gateway.all('*', async (c) => {
  const auth = await authenticate(c);
  await guardTraffic(c, auth);
  throw new AppError('NOT_FOUND');
});
