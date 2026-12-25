import { Hono } from 'hono';
import { AppError } from '../lib/errors.js';
import { getSettings, settingBoolFromMap } from '../lib/settings.js';
import { bearerToken } from '../lib/secure.js';
import { rotationFromSettings, routerKeyMatches } from '../modules/router-key.js';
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
 * - Fase 39: kunci router + kill switch dibaca dalam 1 query settings.
 */
export const gateway = new Hono<AppEnv>();

type GatewayAuth = { kind: 'router' } | { kind: 'client'; row: ClientKeyRow };

const GATEWAY_SETTING_KEYS = [
  'router_key',
  'router_key_prev',
  'router_key_prev_expires',
  'router_enabled',
  'maintenance',
] as const;

type GatewaySettings = Map<string, string>;

async function loadGatewaySettings(c: Context<AppEnv>): Promise<GatewaySettings> {
  return getSettings(c.env.DB, GATEWAY_SETTING_KEYS);
}

async function authenticate(c: Context<AppEnv>, settings: GatewaySettings): Promise<GatewayAuth> {
  const token = bearerToken(c.req.header('authorization'));
  if (
    token &&
    (await routerKeyMatches(c.env, c.env.DB, token, rotationFromSettings(settings)))
  ) {
    return { kind: 'router' };
  }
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
  const settings = await loadGatewaySettings(c);
  const auth = await authenticate(c, settings);
  requireScope(auth, 'models');
  const aliases = await listEnabledModelAliases(c.env.DB);
  return c.json({
    object: 'list',
    data: aliases.map((id) => ({ id, object: 'model' })),
  });
});

function guardTraffic(c: Context<AppEnv>, auth: GatewayAuth, settings: GatewaySettings): void {
  c.set('clientKey', auth.kind === 'client' ? auth.row : null);
  if (!settingBoolFromMap(settings, 'router_enabled', false)) {
    throw new AppError('ROUTER_OFF');
  }
  if (settingBoolFromMap(settings, 'maintenance', false)) {
    throw new AppError('MAINTENANCE');
  }
}

gateway.post('/chat/completions', async (c) => {
  const settings = await loadGatewaySettings(c);
  const auth = await authenticate(c, settings);
  requireScope(auth, 'chat');
  guardTraffic(c, auth, settings);
  return handleChatCompletions(c);
});

gateway.all('*', async (c) => {
  const settings = await loadGatewaySettings(c);
  const auth = await authenticate(c, settings);
  guardTraffic(c, auth, settings);
  throw new AppError('NOT_FOUND');
});
