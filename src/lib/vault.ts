/**
 * Akses vault per-request: kunci diturunkan sekali per isolate (cache memori
 * ber-TTL 5 menit di key_version yang sama), lalu dibuka/ditutup per rahasia.
 */
import type { Env } from '../env.js';
import { AppError } from './errors.js';
import { deriveVaultKey, seal, unseal, type Sealed } from './crypto.js';
import { getKeyVersion } from './settings.js';

const CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedKey {
  keyVersion: number;
  key: CryptoKey;
  loadedAt: number;
}

let cache: CachedKey | null = null;

async function vaultKey(env: Env): Promise<{ key: CryptoKey; keyVersion: number }> {
  const keyVersion = await getKeyVersion(env.DB);
  if (cache && cache.keyVersion === keyVersion && Date.now() - cache.loadedAt < CACHE_TTL_MS) {
    return { key: cache.key, keyVersion };
  }
  const key = await deriveVaultKey(env.VAULT_KEY, keyVersion);
  cache = { key, keyVersion, loadedAt: Date.now() };
  return { key, keyVersion };
}

/** Uji cepat konfigurasi: VAULT_KEY wajib ada di runtime. */
function assertVaultKey(env: Env): void {
  if (!env.VAULT_KEY || env.VAULT_KEY.length < 8) throw new AppError('INTERNAL', 'VAULT_KEY belum diset');
}

export async function sealSecret(env: Env, plaintext: string): Promise<Sealed> {
  assertVaultKey(env);
  const { key } = await vaultKey(env);
  return seal(key, plaintext);
}

export async function unsealSecret(env: Env, sealed: Sealed): Promise<string> {
  assertVaultKey(env);
  const { key } = await vaultKey(env);
  try {
    return await unseal(key, sealed);
  } catch {
    // Jangan bocorkan detail kriptografi ke respons; operator lihat log.
    console.error('vault_unseal_failed', { keyVersion: cache?.keyVersion ?? null });
    throw new AppError('INTERNAL', 'vault');
  }
}

/** Dipakai tes rotasi (Fase 21) dan setelah `key_version` berubah. */
export function resetVaultCache(): void {
  cache = null;
}
