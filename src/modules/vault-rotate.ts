/**
 * M19 (Fase 10) — rotasi VAULT_KEY bertahap.
 *
 * Satu panggilan memigrasi maksimal 100 baris ke versi kunci terbaru di ring
 * `VAULT_KEYS`. Progres disimpan di `settings.rotate_progress` sehingga bisa
 * dijalankan berulang sampai `remaining = 0` tanpa mengunci tabel.
 *
 * Rollback: hapus kunci tujuan dari ring di tengah rotasi -> panggilan
 * berikutnya 503 KEY_MISSING; baris yang belum termigrasi tetap terbaca dengan
 * kunci lamanya.
 */
import type { Env } from '../env.js';
import { AppError } from '../lib/errors.js';
import { seal, type Sealed } from '../lib/crypto.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { keyForVersion, latestKeyVersion, unsealSecret } from '../lib/vault.js';

export const ROTATE_BATCH = 100;

interface Progress {
  version: number;
  before: number;
}

interface RotateRow {
  id: number;
  key_version: number;
  password_ct: string | null;
  password_iv: string | null;
  totp_secret_ct: string | null;
  totp_secret_iv: string | null;
  backup_codes_ct: string | null;
  backup_codes_iv: string | null;
}

async function readProgress(db: D1Database): Promise<Progress | null> {
  const raw = await getSetting(db, 'rotate_progress');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Progress>;
    if (Number.isInteger(parsed.version) && Number(parsed.before) >= 0) {
      return { version: Number(parsed.version), before: Number(parsed.before) };
    }
  } catch {
    // setting rusak -> mulai episode baru
  }
  return null;
}

async function countBelow(db: D1Database, version: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM accounts WHERE key_version < ?')
    .bind(version)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function reencrypt(
  env: Env,
  row: RotateRow,
  key: CryptoKey,
): Promise<{ password: Sealed | null; totp: Sealed | null; backup: Sealed | null }> {
  const reseal = async (ct: string | null, iv: string | null): Promise<Sealed | null> => {
    if (!ct || !iv) return null;
    const plaintext = await unsealSecret(env, { ct, iv }, row.key_version);
    return seal(key, plaintext);
  };
  return {
    password: await reseal(row.password_ct, row.password_iv),
    totp: await reseal(row.totp_secret_ct, row.totp_secret_iv),
    backup: await reseal(row.backup_codes_ct, row.backup_codes_iv),
  };
}

export async function rotateVaultKey(env: Env, db: D1Database): Promise<{ remaining: number; version: number }> {
  const progress = await readProgress(db);
  const version = progress?.version ?? (await latestKeyVersion(env));
  // Kunci tujuan wajib ada; menghapusnya dari ring = rollback, bukan 500.
  const key = await keyForVersion(env, version);

  const before = progress?.before ?? (await countBelow(db, version));
  if (before === 0 && (await countBelow(db, version)) === 0) {
    await setSetting(db, 'rotate_progress', '');
    return { remaining: 0, version };
  }
  await setSetting(db, 'rotate_progress', JSON.stringify({ version, before }));

  const rows = await db
    .prepare(
      `SELECT id, key_version, password_ct, password_iv, totp_secret_ct, totp_secret_iv,
              backup_codes_ct, backup_codes_iv
         FROM accounts
        WHERE key_version < ?
        ORDER BY key_version ASC, id ASC
        LIMIT ${ROTATE_BATCH}`,
    )
    .bind(version)
    .all<RotateRow>();

  for (const row of rows.results ?? []) {
    const next = await reencrypt(env, row, key);
    await db
      .prepare(
        `UPDATE accounts
            SET password_ct = ?, password_iv = ?, totp_secret_ct = ?, totp_secret_iv = ?,
                backup_codes_ct = ?, backup_codes_iv = ?, key_version = ?
          WHERE id = ?`,
      )
      .bind(
        next.password?.ct ?? null,
        next.password?.iv ?? null,
        next.totp?.ct ?? null,
        next.totp?.iv ?? null,
        next.backup?.ct ?? null,
        next.backup?.iv ?? null,
        version,
        row.id,
      )
      .run();
  }

  const remaining = await countBelow(db, version);
  await setSetting(db, 'rotate_progress', remaining === 0 ? '' : JSON.stringify({ version, before }));
  return { remaining, version };
}

/** Status rotasi tanpa mengubah apa pun. */
export async function rotateStatus(env: Env, db: D1Database): Promise<{ remaining: number; version: number }> {
  const progress = await readProgress(db);
  const version = progress?.version ?? (await latestKeyVersion(env));
  const remaining = await countBelow(db, version);
  if (remaining === 0 && progress) await setSetting(db, 'rotate_progress', '');
  return { remaining, version };
}

/** True bila error adalah KEY_MISSING (dipakai pemanggil untuk menormalkan status). */
export function isKeyMissing(error: unknown): boolean {
  return error instanceof AppError && error.code === 'KEY_MISSING';
}
