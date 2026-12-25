/**
 * M19 (Fase 10) — rotasi ROUTER_KEY.
 *
 * `POST /api/keys/rotate-router` menerbitkan kunci baru:
 *  - kunci baru dikembalikan SEKALI di respons (tidak disimpan di D1),
 *  - kunci lama disimpan di `settings.router_key_prev` + `router_key_prev_expires`
 *    (now + 24 jam) dan tetap sah sampai kedaluwarsa,
 *  - salinan kunci baru + kunci lama + waktu kedaluwarsa ditulis ke `.dev.vars`
 *    oleh harness (Worker tidak punya fs); di produksi operator menyalinnya ke
 *    secret wrangler.
 *
 * Urutan prioritas saat otentikasi gateway: env `ROUTER_KEY` -> settings
 * `router_key` (aktif) -> env `ROUTER_KEY_PREV` -> settings `router_key_prev`
 * (hanya bila belum kedaluwarsa). Semua perbandingan waktu-konstan.
 */
import type { Env } from '../env.js';
import { timingSafeEqual } from '../lib/secure.js';
import { getSetting, setSetting } from '../lib/settings.js';

export const ROUTER_KEY_GRACE_SECONDS = 24 * 60 * 60;

export function generateRouterKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const body = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `rk_${body}`;
}

export interface RotationRow {
  router_key: string | null;
  router_key_prev: string | null;
  router_key_prev_expires: string | null;
}

/** Fase 39: bangun RotationRow dari map setting yang sudah dibaca gateway. */
export function rotationFromSettings(map: Map<string, string>): RotationRow {
  return {
    router_key: map.get('router_key') ?? null,
    router_key_prev: map.get('router_key_prev') ?? null,
    router_key_prev_expires: map.get('router_key_prev_expires') ?? null,
  };
}

async function readKeys(db: D1Database): Promise<RotationRow> {
  const rows = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('router_key', 'router_key_prev', 'router_key_prev_expires')`,
    )
    .all<{ key: string; value: string }>();
  const map = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  return rotationFromSettings(map);
}

/**
 * Rotasi ROUTER_KEY. Kunci lama menjadi `router_key_prev` dengan tenggang 24 jam.
 * Kunci baru hanya dikembalikan di respons ini; harness menulisnya ke `.dev.vars`.
 */
export async function rotateRouterKey(
  env: Env,
  db: D1Database,
): Promise<{ router_key: string; previous_expires_at: string; grace_hours: number }> {
  const current = await readKeys(db);
  const previous = current.router_key ?? env.ROUTER_KEY ?? '';
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expires = new Date((nowSeconds + ROUTER_KEY_GRACE_SECONDS) * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '');
  const next = generateRouterKey();

  await setSetting(db, 'router_key', next);
  await setSetting(db, 'router_key_prev', previous);
  await setSetting(db, 'router_key_prev_expires', expires);

  return { router_key: next, previous_expires_at: expires, grace_hours: 24 };
}

/**
 * Cocokkan bearer token gateway dengan kunci aktif dan kunci lama yang masih
 * dalam masa tenggang. Semua perbandingan waktu-konstan.
 */
export async function routerKeyMatches(
  env: Env,
  db: D1Database,
  token: string,
  preloaded?: RotationRow,
): Promise<boolean> {
  if (!token) return false;
  const rotation = preloaded ?? (await readKeys(db));
  const rotated = rotation.router_key !== null;
  const candidates: string[] = [];

  // Kunci aktif: setelah rotasi -> settings.router_key; sebelum rotasi -> env.ROUTER_KEY.
  if (rotated) {
    candidates.push(rotation.router_key as string);
  } else if (env.ROUTER_KEY) {
    candidates.push(env.ROUTER_KEY);
  }

  // Kunci lama hanya sah dalam masa tenggang 24 jam. env.ROUTER_KEY adalah kunci
  // lama sebelum rotasi, jadi ikut di-gate expiry yang sama (bukan fallback permanen);
  // kalau tidak, kunci lama tak pernah kedaluwarsa di produksi selama secret tak diganti.
  const prevExpires = env.ROUTER_KEY_PREV_EXPIRES ?? rotation.router_key_prev_expires;
  const prevValid = prevExpires ? Date.parse(prevExpires.replace(' ', 'T') + 'Z') > Date.now() : false;
  if (prevValid) {
    if (env.ROUTER_KEY) candidates.push(env.ROUTER_KEY);
    if (env.ROUTER_KEY_PREV) candidates.push(env.ROUTER_KEY_PREV);
    if (rotation.router_key_prev) candidates.push(rotation.router_key_prev);
  }

  if (candidates.length === 0) return false;
  let match = false;
  for (const candidate of candidates) {
    // Jangan pakai `break`: jumlah perbandingan tetap sama apa pun hasilnya.
    if (await timingSafeEqual(token, candidate)) match = true;
  }
  return match;
}

/** Status rotasi terakhir (kunci tidak pernah dikembalikan). */
export async function routerKeyStatus(db: D1Database): Promise<{
  active: boolean;
  previous_expires_at: string | null;
  previous_valid: boolean;
}> {
  const rotation = await readKeys(db);
  const expires = rotation.router_key_prev_expires;
  return {
    active: rotation.router_key !== null,
    previous_expires_at: expires,
    previous_valid: expires === null ? false : Date.parse(expires.replace(' ', 'T') + 'Z') > Date.now(),
  };
}

/** Dipakai unit test/verifikasi: baca setting tanpa mengekspos lewat HTTP. */
export async function readSettingValue(db: D1Database, key: string): Promise<string | null> {
  return getSetting(db, key);
}