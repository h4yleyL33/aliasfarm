import type { Context } from 'hono';
import { AppError } from '../lib/errors.js';
import { settingBoolFromMap } from '../lib/settings.js';
import { bearerToken } from '../lib/secure.js';
import { rotationFromSettings, routerKeyMatches } from '../modules/router-key.js';
import {
  findClientKeyByToken,
  keyHasScope,
  type ClientKeyRow,
  type ClientScope,
} from '../modules/client-keys.js';
import type { AppEnv } from './admin.js';

/**
 * Fase 40: helper auth gateway dipisah supaya jalur panas chat bisa menggabung
 * query settings ke batch D1 router (1 roundtrip untuk settings + rute + klaim).
 */
export type GatewayAuth = { kind: 'router' } | { kind: 'client'; row: ClientKeyRow };

export const GATEWAY_SETTING_KEYS = [
  'router_key',
  'router_key_prev',
  'router_key_prev_expires',
  'router_enabled',
  'maintenance',
] as const;

export type GatewaySettings = Map<string, string>;

/** Statement SELECT settings gateway untuk dijadikan bagian dari `db.batch`. */
export function gatewaySettingsStatement(db: D1Database): D1PreparedStatement {
  const placeholders = GATEWAY_SETTING_KEYS.map(() => '?').join(', ');
  return db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...GATEWAY_SETTING_KEYS);
}

export function gatewaySettingsFromRows(
  rows: readonly { key: string; value: string }[] | undefined,
): GatewaySettings {
  return new Map((rows ?? []).map((row) => [row.key, row.value]));
}

export async function loadGatewaySettings(db: D1Database): Promise<GatewaySettings> {
  const { results } = await gatewaySettingsStatement(db).all<{ key: string; value: string }>();
  return gatewaySettingsFromRows(results);
}

export async function authenticateGateway(
  c: Context<AppEnv>,
  settings: GatewaySettings,
): Promise<GatewayAuth> {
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

export function requireGatewayScope(auth: GatewayAuth, scope: ClientScope): void {
  if (auth.kind === 'router') return;
  if (!keyHasScope(auth.row, scope)) {
    throw new AppError('FORBIDDEN', { reason: 'scope_not_allowed', scope });
  }
}

/** Set `clientKey` di context lalu tegakkan kill switch router_enabled/maintenance. */
export function applyGatewayGuard(
  c: Context<AppEnv>,
  auth: GatewayAuth,
  settings: GatewaySettings,
): void {
  c.set('clientKey', auth.kind === 'client' ? auth.row : null);
  if (!settingBoolFromMap(settings, 'router_enabled', false)) {
    throw new AppError('ROUTER_OFF');
  }
  if (settingBoolFromMap(settings, 'maintenance', false)) {
    throw new AppError('MAINTENANCE');
  }
}
