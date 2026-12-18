/**
 * Fase 14 — M18 backup & DR.
 *
 * - Snapshot seluruh tabel aplikasi (tanpa `d1_migrations`) menjadi dump SQL
 *   data-only. Ciphertext vault (password_ct, totp_secret_ct, ...) disalin apa
 *   adanya; tidak ada dekripsi saat backup.
 * - Cron tiap jam menulis `inc/YYYY-MM-DDTHH.sql`, cron 04:00 menulis
 *   `backup/YYYY-MM-DD.sql`. Setiap objek punya manifest JSON di
 *   `<key>.manifest.json` berisi sha256 per file + total byte.
 * - `backups` menyimpan (key, size, sha256, created_at, kind, drill_at).
 * - Retensi: inc > 7 hari, full > 30 hari (objek SQL + manifest + baris DB).
 * - Ekspor JSON untuk `GET /api/export`; impor idempoten untuk
 *   `POST /api/import` dengan checksum SHA-256 body di header `x-checksum`.
 */
import type { Env } from '../env.js';
import { BACKUP_SALT_BYTES, deriveBackupKey } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { getSetting } from '../lib/settings.js';

export const INC_RETENTION_DAYS = 7;
export const FULL_RETENTION_DAYS = 30;
export const EXPORT_FORMAT = 'aliasfarm-export/v2';
export const BACKUP_MANIFEST_FORMAT = 'aliasfarm-backup-manifest/v2';
export const BACKUP_ENCRYPTION = 'aes-256-gcm';
export const BACKUP_NONCE_BYTES = 12;
export const BACKUP_LARGE_BYTES = 5 * 1024 * 1024;

export type BackupKind = 'inc' | 'full';

export interface Snapshot {
  tables: Record<string, Record<string, unknown>[]>;
  row_counts: Record<string, number>;
}

export interface BackupFileInfo {
  key: string;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  format: string;
  kind: BackupKind;
  key: string;
  created_at: string;
  encrypted: boolean;
  crypto: string;
  nonce_bytes: number;
  files: BackupFileInfo[];
  total_files: number;
  total_bytes: number;
  tables: number;
  row_counts: Record<string, number>;
}

export interface BackupsRow {
  key: string;
  size: number;
  sha256: string;
  created_at: string;
  kind: string;
  drill_at: string | null;
}

export interface PruneResult {
  inc: number;
  full: number;
}

export interface BackupResult {
  key: string;
  manifest_key: string;
  size: number;
  sha256: string;
  kind: BackupKind;
  created_at: string;
  manifest: BackupManifest;
  pruned: PruneResult;
  row: BackupsRow | null;
}

export interface ExportPayload {
  format: string;
  created_at: string;
  tables: Record<string, Record<string, unknown>[]>;
  row_counts: Record<string, number>;
}

export interface ExportResult {
  payload: ExportPayload;
  bytes: Uint8Array<ArrayBuffer>;
  checksum: string;
}

export interface ImportResult {
  imported: true;
  checksum: string;
  encrypted: boolean;
  tables: number;
  rows: number;
  row_counts: Record<string, number>;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return toHex(digest);
}

export function exportChecksumOf(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}

export const BACKUP_SALT_SETTING = 'backup_salt';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Salt HKDF acak 16 byte, dibuat sekali saat pertama dipakai dan disimpan
 * sebagai hex di `settings.backup_salt`. Idempoten (INSERT OR IGNORE + baca ulang).
 */
export async function getOrCreateBackupSalt(db: D1Database): Promise<Uint8Array> {
  const saltPattern = new RegExp(`^[0-9a-f]{${BACKUP_SALT_BYTES * 2}}$`);
  const existing = await getSetting(db, BACKUP_SALT_SETTING);
  if (existing && saltPattern.test(existing)) return hexToBytes(existing);
  const fresh = toHex(crypto.getRandomValues(new Uint8Array(BACKUP_SALT_BYTES)).buffer);
  await db
    .prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`)
    .bind(BACKUP_SALT_SETTING, fresh)
    .run();
  const saved = await getSetting(db, BACKUP_SALT_SETTING);
  if (!saved || !saltPattern.test(saved)) throw new AppError('INTERNAL', 'backup_salt tidak valid');
  return hexToBytes(saved);
}

/**
 * Format payload terenkripsi v3:
 *   4 byte magic "AFB3" + salt acak 16 byte + nonce 12 byte + ciphertext AES-GCM (termasuk tag 16 byte).
 * Salt ikut di envelope (bukan rahasia) supaya export bisa diimpor ke DB kosong.
 * Payload lama tanpa magic (nonce+ct) tetap didukung memakai salt tetap v2.
 */
const BACKUP_MAGIC = new Uint8Array([0x41, 0x46, 0x42, 0x33]); // "AFB3"
const BACKUP_HEADER_BYTES = BACKUP_MAGIC.byteLength + BACKUP_SALT_BYTES + BACKUP_NONCE_BYTES;
const LEGACY_BACKUP_SALT = 'aliasfarm-backup-v2';

function hasMagic(payload: Uint8Array): boolean {
  if (payload.byteLength < BACKUP_MAGIC.byteLength) return false;
  for (let i = 0; i < BACKUP_MAGIC.byteLength; i++) {
    if (payload[i] !== BACKUP_MAGIC[i]) return false;
  }
  return true;
}

export async function encryptBackupBytes(env: Env, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (!env.VAULT_KEY) throw new AppError('INTERNAL', 'VAULT_KEY belum diset');
  const salt = await getOrCreateBackupSalt(env.DB);
  const key = await deriveBackupKey(env.VAULT_KEY, salt);
  const nonce = crypto.getRandomValues(new Uint8Array(BACKUP_NONCE_BYTES));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintext),
  );
  const out = new Uint8Array(BACKUP_HEADER_BYTES + cipher.byteLength);
  out.set(BACKUP_MAGIC, 0);
  out.set(salt, BACKUP_MAGIC.byteLength);
  out.set(nonce, BACKUP_MAGIC.byteLength + BACKUP_SALT_BYTES);
  out.set(cipher, BACKUP_HEADER_BYTES);
  return out;
}

export async function decryptBackupBytes(env: Env, payload: Uint8Array): Promise<Uint8Array> {
  if (!env.VAULT_KEY) throw new AppError('INTERNAL', 'VAULT_KEY belum diset');
  let nonce: Uint8Array;
  let cipher: Uint8Array;
  let key: CryptoKey;
  if (hasMagic(payload)) {
    if (payload.byteLength <= BACKUP_HEADER_BYTES + 16) {
      throw new AppError('DECRYPT_FAILED', { field: 'body', reason: 'too_short' });
    }
    const salt = payload.slice(BACKUP_MAGIC.byteLength, BACKUP_MAGIC.byteLength + BACKUP_SALT_BYTES);
    nonce = payload.slice(BACKUP_MAGIC.byteLength + BACKUP_SALT_BYTES, BACKUP_HEADER_BYTES);
    cipher = payload.slice(BACKUP_HEADER_BYTES);
    key = await deriveBackupKey(env.VAULT_KEY, salt);
  } else {
    if (payload.byteLength <= BACKUP_NONCE_BYTES + 16) {
      throw new AppError('DECRYPT_FAILED', { field: 'body', reason: 'too_short' });
    }
    key = await deriveBackupKey(env.VAULT_KEY, new TextEncoder().encode(LEGACY_BACKUP_SALT));
    nonce = payload.slice(0, BACKUP_NONCE_BYTES);
    cipher = payload.slice(BACKUP_NONCE_BYTES);
  }
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, cipher);
    return new Uint8Array(plain);
  } catch {
    throw new AppError('DECRYPT_FAILED', { field: 'body', reason: 'gcm_tag' });
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Format cap waktu SQLite: YYYY-MM-DD HH:MM:SS (UTC). */
export function sqlTimestamp(at: Date): string {
  return at.toISOString().slice(0, 19).replace('T', ' ');
}

/** `inc/YYYY-MM-DDTHH.sql` atau `backup/YYYY-MM-DD.sql` (UTC). */
export function backupKey(kind: BackupKind, at: Date): string {
  const y = at.getUTCFullYear();
  const m = pad2(at.getUTCMonth() + 1);
  const d = pad2(at.getUTCDate());
  if (kind === 'inc') return `inc/${y}-${m}-${d}T${pad2(at.getUTCHours())}.sql`;
  return `backup/${y}-${m}-${d}.sql`;
}

async function appTables(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name <> 'd1_migrations'
        ORDER BY name ASC`,
    )
    .all<{ name: string }>();
  return (results ?? []).map((row) => row.name);
}

/** Baca seluruh tabel aplikasi menjadi snapshot JSON (ciphertext apa adanya). */
export async function readSnapshot(db: D1Database): Promise<Snapshot> {
  const tables = await appTables(db);
  const out: Snapshot = { tables: {}, row_counts: {} };
  for (const table of tables) {
    const { results } = await db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all<Record<string, unknown>>();
    const rows = results ?? [];
    out.tables[table] = rows;
    out.row_counts[table] = rows.length;
  }
  return out;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Uint8Array) {
    return `X'${Array.from(value)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Dump SQL data-only: DELETE tiap tabel lalu INSERT seluruh baris. */
export function snapshotToSql(snapshot: Snapshot, createdAt: string): string {
  const lines: string[] = [
    '-- aliasfarm SQL dump (data-only; terapkan sesudah migrasi)',
    `-- created_at: ${createdAt}`,
    '',
  ];
  for (const [table, rows] of Object.entries(snapshot.tables)) {
    const q = quoteIdent(table);
    lines.push(`DELETE FROM ${q};`);
    if (rows.length === 0) {
      lines.push('');
      continue;
    }
    const columns = Object.keys(rows[0] ?? {});
    const colSql = columns.map(quoteIdent).join(', ');
    for (const row of rows) {
      const values = columns.map((col) => sqlLiteral(row[col])).join(', ');
      lines.push(`INSERT INTO ${q} (${colSql}) VALUES (${values});`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function pruneBackups(env: Env): Promise<PruneResult> {
  const { results } = await env.DB.prepare(
    `SELECT key, kind
       FROM backups
      WHERE (kind = 'inc' AND datetime(created_at) < datetime('now', ?))
         OR (kind = 'full' AND datetime(created_at) < datetime('now', ?))`,
  )
    .bind(`-${INC_RETENTION_DAYS} days`, `-${FULL_RETENTION_DAYS} days`)
    .all<{ key: string; kind: string }>();

  const pruned: PruneResult = { inc: 0, full: 0 };
  for (const row of results ?? []) {
    try {
      await env.BACKUP.delete([row.key, `${row.key}.manifest.json`]);
    } catch {
      // Objek mungkin sudah hilang; baris tetap dibersihkan di bawah.
    }
    await env.DB.prepare('DELETE FROM backups WHERE key = ?').bind(row.key).run();
    if (row.kind === 'inc') pruned.inc += 1;
    else pruned.full += 1;
  }
  return pruned;
}

export interface RunBackupOptions {
  /** Default true. Matikan untuk menyemai fixture retensi lewat rute manual. */
  prune?: boolean;
}

/**
 * Buat satu backup (inc/full) pada waktu `at` (default sekarang): dump SQL +
 * manifest ke R2, catat baris `backups`, lalu prune retensi.
 */
export async function runBackup(
  env: Env,
  kind: BackupKind,
  at: Date = new Date(),
  options: RunBackupOptions = {},
): Promise<BackupResult> {
  const createdAt = sqlTimestamp(at);
  const snapshot = await readSnapshot(env.DB);
  const sql = snapshotToSql(snapshot, createdAt);
  const plainBytes = new TextEncoder().encode(sql);
  // Fase 15: payload (inc/full) dienkripsi AES-GCM; sha256 atas ciphertext.
  const bytes = await encryptBackupBytes(env, plainBytes);
  const sha256 = await sha256Hex(bytes);
  const key = backupKey(kind, at);
  const manifestKey = `${key}.manifest.json`;
  const manifest: BackupManifest = {
    format: BACKUP_MANIFEST_FORMAT,
    kind,
    key,
    created_at: createdAt,
    encrypted: true,
    crypto: BACKUP_ENCRYPTION,
    nonce_bytes: BACKUP_NONCE_BYTES,
    files: [{ key, size: bytes.byteLength, sha256 }],
    total_files: 1,
    total_bytes: bytes.byteLength,
    tables: Object.keys(snapshot.tables).length,
    row_counts: snapshot.row_counts,
  };
  const manifestText = JSON.stringify(manifest);
  const manifestSha256 = await sha256Hex(manifestText);

  await env.BACKUP.put(key, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { sha256, kind, manifest_key: manifestKey, encrypted: BACKUP_ENCRYPTION },
  });
  await env.BACKUP.put(manifestKey, manifestText, {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { sha256: manifestSha256, backup_key: key, kind },
  });

  await env.DB.prepare(
    `INSERT INTO backups (key, size, sha256, created_at, kind, drill_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(key) DO UPDATE SET
       size = excluded.size,
       sha256 = excluded.sha256,
       created_at = excluded.created_at,
       kind = excluded.kind`,
  )
    .bind(key, bytes.byteLength, sha256, createdAt, kind)
    .run();

  const pruned = options.prune === false ? { inc: 0, full: 0 } : await pruneBackups(env);
  const totalRows = Object.values(snapshot.row_counts).reduce((sum, n) => sum + n, 0);
  await recordEvent(env.DB, 'backup.done', key, {
    kind,
    size: bytes.byteLength,
    sha256,
    manifest_key: manifestKey,
    tables: manifest.tables,
    rows: totalRows,
    pruned_inc: pruned.inc,
    pruned_full: pruned.full,
    encrypted: true,
  });

  // Size guard Fase 15: satu file inc > 5 MB -> event backup.large.
  // Dedupe: paling banyak satu event backup.large per hari per key backup.
  if (kind === 'inc' && bytes.byteLength > BACKUP_LARGE_BYTES) {
    const existing = await env.DB.prepare(
      `SELECT 1 AS x FROM events
        WHERE kind = 'backup.large' AND ref = ?
          AND date(created_at) = date('now')
        LIMIT 1`,
    )
      .bind(key)
      .first<{ x: number }>();
    if (!existing) {
      await recordEvent(env.DB, 'backup.large', key, {
        kind,
        size: bytes.byteLength,
        threshold: BACKUP_LARGE_BYTES,
        encrypted: true,
      });
    }
  }

  const row = await env.DB.prepare(
    'SELECT key, size, sha256, created_at, kind, drill_at FROM backups WHERE key = ?',
  )
    .bind(key)
    .first<BackupsRow>();

  return {
    key,
    manifest_key: manifestKey,
    size: bytes.byteLength,
    sha256,
    kind,
    created_at: createdAt,
    manifest,
    pruned,
    row: row ?? null,
  };
}

export async function runBackupCron(env: Env, kind: BackupKind): Promise<BackupResult> {
  return runBackup(env, kind, new Date(), { prune: true });
}

/**
 * Semua tabel untuk `GET /api/export`; JSON payload dienkripsi AES-GCM dan
 * checksum = SHA-256 byte ciphertext.
 */
export async function buildExport(env: Env): Promise<ExportResult> {
  const snapshot = await readSnapshot(env.DB);
  const payload: ExportPayload = {
    format: EXPORT_FORMAT,
    created_at: new Date().toISOString(),
    tables: snapshot.tables,
    row_counts: snapshot.row_counts,
  };
  const json = JSON.stringify(payload);
  const bytes = await encryptBackupBytes(env, new TextEncoder().encode(json));
  const checksum = await sha256Hex(bytes);
  return { payload, bytes, checksum };
}

function normalizeImportValue(value: unknown, table: string, column: string): string | number | null | Uint8Array {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Uint8Array) return value;
  throw new AppError('VALIDATION', { field: 'tables', table, column });
}

/**
 * Impor snapshot JSON. Checksum dihitung atas byte body; bila tidak cocok
 * `CHECKSUM_MISMATCH` dilempar SEBELUM satu statement pun dijalankan.
 * Tabel ber-PK memakai INSERT OR REPLACE (alias = PK `aliases.alias`);
 * tabel tanpa PK diganti utuh. Semua statement dieksekusi dalam satu batch D1.
 */
export async function importExport(
  env: Env,
  bodyBytes: Uint8Array,
  checksumHeader: string | undefined,
): Promise<ImportResult> {
  const provided = (checksumHeader ?? '').trim().toLowerCase();
  if (provided === '') throw new AppError('VALIDATION', { field: 'x-checksum' });
  // Checksum diverifikasi atas ciphertext SEBELUM dekripsi dan penulisan apa pun.
  const actual = await sha256Hex(bodyBytes);
  if (provided !== actual) {
    throw new AppError('CHECKSUM_MISMATCH', { expected: actual, received: provided });
  }

  const db = env.DB;
  let parsed: unknown;
  let encrypted = true;
  // Backward compat v1: payload JSON polos (diawali '{') diimpor tanpa dekripsi.
  const firstByte = bodyBytes.find((b) => b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09);
  if (firstByte === 0x7b) {
    try {
      parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
      encrypted = false;
    } catch {
      parsed = undefined;
    }
  }
  if (parsed === undefined) {
    try {
      const plain = await decryptBackupBytes(env, bodyBytes);
      parsed = JSON.parse(new TextDecoder().decode(plain));
      encrypted = true;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('VALIDATION', { field: 'body' });
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION', { field: 'body' });
  }
  const tablesRaw = (parsed as { tables?: unknown }).tables;
  if (!tablesRaw || typeof tablesRaw !== 'object' || Array.isArray(tablesRaw)) {
    throw new AppError('VALIDATION', { field: 'tables' });
  }
  const tablesInput = tablesRaw as Record<string, unknown>;

  const allowed = await appTables(db);
  const allowedSet = new Set(allowed);
  for (const table of Object.keys(tablesInput)) {
    if (!allowedSet.has(table)) throw new AppError('VALIDATION', { field: 'tables', table });
  }

  const statements: D1PreparedStatement[] = [];
  let totalRows = 0;

  for (const table of allowed) {
    if (!(table in tablesInput)) continue;
    const rawRows = tablesInput[table];
    if (!Array.isArray(rawRows)) throw new AppError('VALIDATION', { field: 'tables', table });

    const info = await db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all<{ name: string; pk: number }>();
    const cols = info.results ?? [];
    const colSet = new Set(cols.map((col) => col.name));
    const pkCols = cols
      .filter((col) => Number(col.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk));

    if (pkCols.length === 0) statements.push(db.prepare(`DELETE FROM ${quoteIdent(table)}`));

    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
        throw new AppError('VALIDATION', { field: 'tables', table });
      }
      const row = rawRow as Record<string, unknown>;
      const names = Object.keys(row);
      if (names.length === 0) throw new AppError('VALIDATION', { field: 'tables', table });
      for (const name of names) {
        if (!colSet.has(name)) throw new AppError('VALIDATION', { field: 'tables', table, column: name });
      }
      const values = names.map((name) => normalizeImportValue(row[name], table, name));
      const colSql = names.map(quoteIdent).join(', ');
      const placeholders = names.map(() => '?').join(', ');
      statements.push(
        db
          .prepare(`INSERT OR REPLACE INTO ${quoteIdent(table)} (${colSql}) VALUES (${placeholders})`)
          .bind(...values),
      );
      totalRows += 1;
    }
  }

  try {
    if (statements.length > 0) await db.batch(statements);
  } catch {
    throw new AppError('VALIDATION', { field: 'tables', reason: 'constraint' });
  }

  const rowCounts: Record<string, number> = {};
  for (const table of allowed) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).first<{ n: number }>();
    rowCounts[table] = Number(row?.n ?? 0);
  }

  return {
    imported: true,
    checksum: actual,
    encrypted,
    tables: Object.keys(tablesInput).length,
    rows: totalRows,
    row_counts: rowCounts,
  };
}
