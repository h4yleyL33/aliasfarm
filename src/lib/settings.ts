/**
 * Pembacaan & penulisan tabel `settings` (sumber kill switch, PRD §15).
 * Nilai selalu TEXT; pembaca mengubahnya ke tipe yang ia butuhkan.
 */

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

/** Fase 39: baca beberapa setting sekaligus (1 query) untuk jalur panas. */
export async function getSettings(db: D1Database, keys: readonly string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const placeholders = keys.map(() => '?').join(', ');
  const { results } = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all<{ key: string; value: string }>();
  return new Map((results ?? []).map((row) => [row.key, row.value]));
}

/** Aturan boolean yang sama dengan `getSettingBool`, dari map hasil `getSettings`. */
export function settingBoolFromMap(
  map: Map<string, string>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = map.get(key);
  if (raw === undefined) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export async function getSettingInt(db: D1Database, key: string, fallback: number): Promise<number> {
  const raw = await getSetting(db, key);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export async function getSettingBool(db: D1Database, key: string, fallback: boolean): Promise<boolean> {
  const raw = await getSetting(db, key);
  if (raw === null) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(key, value)
    .run();
}

/** Versi kunci vault. Wajib ada di seed; kalau hilang, 1 supaya tidak diam-diam salah. */
export async function getKeyVersion(db: D1Database): Promise<number> {
  return getSettingInt(db, 'key_version', 1);
}
