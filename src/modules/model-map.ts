/**
 * M12 (Fase 6) — model_map: alias model publik -> provider + upstream_model.
 *
 * Bentuk alias wajib `{provider}/{nama}` dan segmen provider harus sama dengan
 * provider_slug. Tier dan cache_ttl mengikuti CHECK tabel model_map.
 */
import { AppError } from '../lib/errors.js';
import { assertProviderExists } from './providers.js';

export const MODEL_TIERS = ['cheap', 'standard', 'expensive'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

const ALIAS_RE = /^([a-z0-9][a-z0-9_-]{0,39})\/([A-Za-z0-9][A-Za-z0-9._:-]{0,79})$/;

export interface ModelMapRow {
  alias: string;
  provider_slug: string;
  upstream_model: string | null;
  tier: string;
  cache_ttl: number;
  enabled: number;
}

export interface PublicModelMap {
  alias: string;
  provider_slug: string;
  upstream_model: string | null;
  tier: string;
  cache_ttl: number;
  enabled: boolean;
}

export function toPublicModelMap(row: ModelMapRow): PublicModelMap {
  return {
    alias: row.alias,
    provider_slug: row.provider_slug,
    upstream_model: row.upstream_model,
    tier: row.tier,
    cache_ttl: row.cache_ttl,
    enabled: row.enabled === 1,
  };
}

export interface CreateModelMapInput {
  alias: string;
  provider_slug: string;
  upstream_model: string;
  tier: ModelTier;
  cache_ttl: number;
}

export async function createModelMap(
  db: D1Database,
  input: CreateModelMapInput,
): Promise<PublicModelMap> {
  const match = ALIAS_RE.exec(input.alias);
  if (!match || match[1] !== input.provider_slug) {
    throw new AppError('VALIDATION', { field: 'alias' });
  }
  await assertProviderExists(db, input.provider_slug);
  try {
    await db
      .prepare(
        `INSERT INTO model_map (alias, provider_slug, upstream_model, tier, cache_ttl, enabled)
         VALUES (?, ?, ?, ?, ?, 1)`,
      )
      .bind(
        input.alias,
        input.provider_slug,
        input.upstream_model,
        input.tier,
        input.cache_ttl,
      )
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('UNIQUE constraint failed: model_map.alias')) {
      throw new AppError('CONFLICT', { field: 'alias' });
    }
    throw error;
  }
  const row = await getModelMap(db, input.alias);
  if (!row) throw new AppError('INTERNAL', 'model_map');
  return toPublicModelMap(row);
}

export interface UpdateModelMapInput {
  enabled?: boolean;
  upstream_model?: string;
  tier?: ModelTier;
  cache_ttl?: number;
}

/** M15: ubah sebagian field model_map; alias 404 bila tidak ada. */
export async function updateModelMap(
  db: D1Database,
  alias: string,
  patch: UpdateModelMapInput,
): Promise<PublicModelMap> {
  const existing = await getModelMap(db, alias);
  if (!existing) throw new AppError('NOT_FOUND');
  const next = {
    upstream_model: patch.upstream_model ?? existing.upstream_model,
    tier: patch.tier ?? existing.tier,
    cache_ttl: patch.cache_ttl ?? existing.cache_ttl,
    enabled: patch.enabled === undefined ? existing.enabled : patch.enabled ? 1 : 0,
  };
  await db
    .prepare('UPDATE model_map SET upstream_model = ?, tier = ?, cache_ttl = ?, enabled = ? WHERE alias = ?')
    .bind(next.upstream_model, next.tier, next.cache_ttl, next.enabled, alias)
    .run();
  const row = await getModelMap(db, alias);
  if (!row) throw new AppError('INTERNAL', 'model_map');
  return toPublicModelMap(row);
}

export async function getModelMap(db: D1Database, alias: string): Promise<ModelMapRow | null> {
  const row = await db
    .prepare('SELECT alias, provider_slug, upstream_model, tier, cache_ttl, enabled FROM model_map WHERE alias = ?')
    .bind(alias)
    .first<ModelMapRow>();
  return row ?? null;
}

export async function listModelMap(db: D1Database): Promise<ModelMapRow[]> {
  const { results } = await db
    .prepare('SELECT alias, provider_slug, upstream_model, tier, cache_ttl, enabled FROM model_map ORDER BY alias ASC')
    .all<ModelMapRow>();
  return results ?? [];
}

/**
 * Dipakai GET /v1/models: alias enabled=1 yang provider-nya punya adapter
 * dengan enabled=1. Urut alfabetis supaya respons stabil.
 */
export async function listEnabledModelAliases(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT alias FROM model_map WHERE enabled = 1 ORDER BY alias ASC')
    .all<{ alias: string }>();
  return (results ?? []).map((row) => row.alias);
}
