/**
 * M15 (Fase 9) — cache respons non-stream.
 *
 * Aktif hanya bila model_map.cache_ttl > 0, header `x-cache: on` (atau
 * `refresh` untuk lewati baca tapi tetap tulis), dan stream=false.
 * Key = sha256(alias + JSON kanonik messages + temperature).
 * Hanya respons 2xx dengan body <= 256 KB yang disimpan; 4xx/5xx tidak pernah.
 */
import type { Json } from '../lib/validate.js';

export const CACHE_MAX_BYTES = 256 * 1024;

export interface CacheRow {
  key: string;
  provider_slug: string | null;
  body: string;
  status: number;
  expires_at: string;
  hits: number;
}

/** JSON kanonik: objek diurutkan kuncinya rekursif, array tetap berurutan. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${parts.join(',')}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function cacheKey(
  alias: string,
  messages: unknown,
  temperature: unknown,
): Promise<string> {
  const raw = `${alias}|${canonicalJson(messages)}|${canonicalJson(temperature ?? null)}`;
  return sha256Hex(raw);
}

export async function getLiveCache(db: D1Database, key: string): Promise<CacheRow | null> {
  const row = await db
    .prepare(
      `SELECT key, provider_slug, body, status, expires_at, hits
         FROM cache
        WHERE key = ? AND expires_at > datetime('now')`,
    )
    .bind(key)
    .first<CacheRow>();
  return row ?? null;
}

export async function touchCacheHit(db: D1Database, key: string): Promise<void> {
  await db.prepare('UPDATE cache SET hits = hits + 1 WHERE key = ?').bind(key).run();
}

export async function putCache(
  db: D1Database,
  input: { key: string; provider_slug: string; body: string; status: number; ttl: number },
): Promise<boolean> {
  const bytes = new TextEncoder().encode(input.body).byteLength;
  if (bytes > CACHE_MAX_BYTES) return false;
  await db
    .prepare(
      `INSERT INTO cache (key, provider_slug, body, status, expires_at, hits)
       VALUES (?, ?, ?, ?, datetime('now', ?), 0)
       ON CONFLICT(key) DO UPDATE SET
         provider_slug = excluded.provider_slug,
         body = excluded.body,
         status = excluded.status,
         expires_at = excluded.expires_at`,
    )
    .bind(
      input.key,
      input.provider_slug,
      input.body,
      input.status,
      `+${Math.max(1, Math.trunc(input.ttl))} seconds`,
    )
    .run();
  return true;
}

export async function purgeExpiredCache(db: D1Database): Promise<number> {
  const res = await db.prepare("DELETE FROM cache WHERE expires_at <= datetime('now')").run();
  return Number(res.meta.changes ?? 0);
}

export async function clearCache(db: D1Database): Promise<number> {
  const res = await db.prepare('DELETE FROM cache').run();
  return Number(res.meta.changes ?? 0);
}

export function cacheModeFromHeader(header: string | undefined): 'off' | 'on' | 'refresh' {
  const value = (header ?? '').trim().toLowerCase();
  if (value === 'on') return 'on';
  if (value === 'refresh') return 'refresh';
  return 'off';
}

export function bodyWithinCacheLimit(body: string): boolean {
  return new TextEncoder().encode(body).byteLength <= CACHE_MAX_BYTES;
}

export type CachePayload = Pick<Json, never>;
