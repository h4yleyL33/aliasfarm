/**
 * Pembacaan & penulisan tabel `settings` (sumber kill switch, PRD §15).
 * Nilai selalu TEXT; pembaca mengubahnya ke tipe yang ia butuhkan.
 */

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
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
