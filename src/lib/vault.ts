/**
 * Akses vault per-request dengan ring versi kunci (rotasi M19/Fase 10).
 *
 * Ring dibaca dari secret `VAULT_KEYS` (JSON `{"1":"<hex>","2":"<hex>"}`).
 * Bila secret itu tidak ada, `VAULT_KEY` tunggal dipakai sebagai versi 1.
 *
 * Aturan:
 *  - dekripsi memakai kunci sesuai `key_version` baris, bukan kunci terbaru,
 *  - penyegelan baru selalu memakai versi tertinggi di ring,
 *  - versi yang hilang dari ring -> 503 KEY_MISSING (bukan 500 buram).
 *
 * Kunci turunan di-cache per versi (TTL 5 menit) supaya isolat tidak menurunkan
 * SHA-256 berulang-ulang.
 */
import type { Env } from '../env.js';
import { AppError } from './errors.js';
import { deriveVaultKey, seal, unseal, type Sealed } from './crypto.js';

const CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedKey {
  key: CryptoKey;
  loadedAt: number;
}

let cache = new Map<number, CachedKey>();
let cacheAt = 0;

function readRing(env: Env): Map<number, string> {
  const raw = env.VAULT_KEYS?.trim();
  if (!raw) {
    if (!env.VAULT_KEY || env.VAULT_KEY.length < 8) {
      throw new AppError('INTERNAL', 'VAULT_KEY belum diset');
    }
    return new Map([[1, env.VAULT_KEY]]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('INTERNAL', 'VAULT_KEYS bukan JSON');
  }
  const ring = new Map<number, string>();
  if (parsed && typeof parsed === 'object') {
    for (const [label, value] of Object.entries(parsed as Record<string, unknown>)) {
      const version = Number.parseInt(label, 10);
      if (Number.isInteger(version) && version >= 1 && typeof value === 'string' && value.length >= 8) {
        ring.set(version, value);
      }
    }
  }
  if (ring.size === 0) throw new AppError('INTERNAL', 'VAULT_KEYS kosong');
  return ring;
}

export function resetVaultCache(): void {
  cache = new Map();
  cacheAt = 0;
}

async function ring(env: Env): Promise<Map<number, string>> {
  if (cacheAt !== 0 && Date.now() - cacheAt < CACHE_TTL_MS) return readRing(env);
  resetVaultCache();
  cacheAt = Date.now();
  return readRing(env);
}

/** Versi tertinggi yang ada di ring = target rotasi & penyegelan baru. */
export async function latestKeyVersion(env: Env): Promise<number> {
  const versions = [...(await ring(env)).keys()];
  return Math.max(...versions);
}

/** Kunci untuk versi tertentu; versi yang tidak ada di ring = 503 KEY_MISSING. */
export async function keyForVersion(env: Env, version: number): Promise<CryptoKey> {
  if (!Number.isInteger(version) || version < 1) {
    throw new AppError('KEY_MISSING', { key_version: version });
  }
  const cached = cache.get(version);
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) return cached.key;
  const secret = (await ring(env)).get(version);
  if (!secret) throw new AppError('KEY_MISSING', { key_version: version });
  const key = await deriveVaultKey(secret, version);
  cache.set(version, { key, loadedAt: Date.now() });
  return key;
}

/** Segel rahasia baru dengan versi tertinggi; versi ikut dikembalikan untuk kolom `key_version`. */
export async function sealSecret(
  env: Env,
  plaintext: string,
): Promise<{ sealed: Sealed; keyVersion: number }> {
  const keyVersion = await latestKeyVersion(env);
  const key = await keyForVersion(env, keyVersion);
  return { sealed: await seal(key, plaintext), keyVersion };
}

/** Buka rahasia dengan versi milik baris (default: versi tertinggi). */
export async function unsealSecret(env: Env, sealed: Sealed, keyVersion?: number): Promise<string> {
  const version = keyVersion ?? (await latestKeyVersion(env));
  const key = await keyForVersion(env, version);
  try {
    return await unseal(key, sealed);
  } catch {
    // Jangan bocorkan detail kriptografi ke respons; operator lihat log.
    console.error('vault_unseal_failed', { keyVersion: version });
    throw new AppError('INTERNAL', 'vault');
  }
}

/** Rotasi memakai dua kunci sekaligus (dekripsi versi lama -> segel versi baru). */
