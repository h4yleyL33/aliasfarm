/**
 * M11 (Fase 13) — purge & arsip.
 *
 * Kandidat:
 * - alias `status = 'active'` dengan `expires_at` yang sudah lewat;
 * - akun `state = 'dormant'` dengan `dormant_at` lebih dari 90 hari lalu dan
 *   provider `trial_kind = 'throwaway'` (durable tidak pernah; active tidak
 *   pernah; unknown diperlakukan non-throwaway agar aman).
 *
 * Dry-run hanya membaca D1 (tidak menulis D1/R2). Apply:
 * - sebelum menghapus akun, seluruh baris JSON ditulis ke R2
 *   `archive/YYYY-MM-DD/account-<id>.json` (ciphertext tetap ciphertext),
 *   sha256 dicatat; bila tulis R2 gagal akun TIDAK dihapus dan masuk `failed`;
 * - setiap penghapusan menulis `tombstones` (retensi 90 hari, alias terkunci
 *   30 hari); tombstone > 90 hari dibersihkan saat apply;
 * - hapus akun + orphan `requests`/`otps` + tombstone berada dalam satu batch
 *   D1 (satu transaksi), jadi tidak ada baris yatim bila akun terhapus;
 * - setiap apply menulis event `purge.done` berisi hitungan.
 *
 * Cron 03:30 selalu menjalankan dry-run dan menulis `purge.report` ke `events`.
 * Apply berjalan bila `purge_enabled = 1` (flag permanen, TIDAK pernah direset)
 * atau `purge_once = 1` (sekali pakai; sesudah apply direset ke 0).
 */
import type { Env } from '../env.js';
import { recordEvent } from '../lib/events.js';
import { getSettingBool, setSetting } from '../lib/settings.js';
import { enqueueWebhookEvent } from './webhooks.js';

export const PURGE_DORMANT_DAYS = 90;
export const TOMBSTONE_REUSE_DAYS = 30;
export const REASON_ALIAS_EXPIRED = 'alias_expired';
export const REASON_ACCOUNT_DORMANT = 'account_dormant_90d';

export interface PurgeCounts {
  alias_candidates: number;
  account_candidates: number;
  bytes_estimate: number;
}

export interface PurgeArchived {
  id: number;
  archive_key: string;
  sha256: string;
  requests_deleted: number;
  otps_deleted: number;
}

export interface PurgeFailure {
  id: number;
  error: string;
}

export interface PurgeApplyResult extends PurgeCounts {
  applied: true;
  aliases_purged: number;
  accounts_purged: number;
  tombstones_pruned: number;
  requests_deleted: number;
  otps_deleted: number;
  archived: PurgeArchived[];
  failed: PurgeFailure[];
}

export type PurgeTrigger = 'purge_enabled' | 'purge_once';

export interface PurgeCronResult {
  applied: boolean;
  dry_run: PurgeCounts;
  trigger?: PurgeTrigger;
  apply?: PurgeApplyResult;
}

interface AliasCandidateRow {
  alias: string;
  provider_slug: string | null;
}

interface AccountRow {
  id: number;
  alias: string;
  provider_slug: string;
  [key: string]: unknown;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toHex(digest);
}

function utcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

async function aliasCandidateRows(db: D1Database): Promise<AliasCandidateRow[]> {
  const { results } = await db
    .prepare(
      `SELECT alias, provider_slug
         FROM aliases
        WHERE status = 'active'
          AND expires_at IS NOT NULL
          AND expires_at < datetime('now')
        ORDER BY alias ASC`,
    )
    .all<AliasCandidateRow>();
  return results ?? [];
}

async function accountCandidateRows(db: D1Database): Promise<AccountRow[]> {
  const { results } = await db
    .prepare(
      `SELECT a.*
         FROM accounts a
         JOIN providers p ON p.slug = a.provider_slug
        WHERE a.state = 'dormant'
          AND a.dormant_at IS NOT NULL
          AND a.dormant_at < datetime('now', ?)
          AND p.trial_kind = 'throwaway'
        ORDER BY a.id ASC`,
    )
    .bind(`-${PURGE_DORMANT_DAYS} days`)
    .all<AccountRow>();
  return results ?? [];
}

/** Dry-run: hanya SELECT; tidak menulis D1 maupun R2. */
export async function purgeDryRun(db: D1Database): Promise<PurgeCounts> {
  const [aliases, accounts] = await Promise.all([aliasCandidateRows(db), accountCandidateRows(db)]);
  let bytes = 0;
  for (const account of accounts) bytes += new TextEncoder().encode(JSON.stringify(account)).length;
  return {
    alias_candidates: aliases.length,
    account_candidates: accounts.length,
    bytes_estimate: bytes,
  };
}

/**
 * Apply: arsip akun ke R2 lalu hapus; tombstone + event `purge.done`.
 * `archiveBucket` bisa di-override oleh rute internal untuk menguji kegagalan R2.
 */
export async function purgeApply(
  env: Env,
  archiveBucket: Pick<R2Bucket, 'put'> = env.ARCHIVE,
): Promise<PurgeApplyResult> {
  const db = env.DB;
  const [aliases, accounts] = await Promise.all([aliasCandidateRows(db), accountCandidateRows(db)]);
  let bytesEstimate = 0;
  for (const account of accounts) bytesEstimate += new TextEncoder().encode(JSON.stringify(account)).length;

  const counts: PurgeCounts = {
    alias_candidates: aliases.length,
    account_candidates: accounts.length,
    bytes_estimate: bytesEstimate,
  };

  // Retensi tombstone 90 hari: dibersihkan hanya saat apply.
  const pruned = await db
    .prepare("DELETE FROM tombstones WHERE deleted_at < datetime('now', ?)")
    .bind(`-${PURGE_DORMANT_DAYS} days`)
    .run();
  const tombstonesPruned = Number(pruned.meta?.changes ?? 0);

  // (1) Akun throwaway dormant > 90 hari: arsipkan lengkap lalu hapus.
  const archived: PurgeArchived[] = [];
  const failed: PurgeFailure[] = [];
  let accountsPurged = 0;
  let requestsDeleted = 0;
  let otpsDeleted = 0;
  const date = utcDate();
  for (const row of accounts) {
    const json = JSON.stringify(row);
    const sha256 = await sha256Hex(json);
    const key = `archive/${date}/account-${row.id}.json`;
    try {
      await archiveBucket.put(key, json, {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { sha256, account_id: String(row.id) },
      });
    } catch (error) {
      failed.push({ id: Number(row.id), error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    // Satu batch = satu transaksi D1: akun, requests, otps, dan tombstone
    // berpindah bersama; tidak boleh ada baris yatim kalau akun terhapus.
    const batch = await db.batch([
      db.prepare('DELETE FROM requests WHERE account_id = ?').bind(row.id),
      db.prepare('DELETE FROM otps WHERE alias = ?').bind(row.alias),
      db.prepare('DELETE FROM accounts WHERE id = ?').bind(row.id),
      db
        .prepare('INSERT INTO tombstones (alias, provider_slug, reason, archive_key) VALUES (?, ?, ?, ?)')
        .bind(row.alias, row.provider_slug, REASON_ACCOUNT_DORMANT, key),
    ]);
    const reqDeleted = Number(batch[0]?.meta?.changes ?? 0);
    const otpDeleted = Number(batch[1]?.meta?.changes ?? 0);
    requestsDeleted += reqDeleted;
    otpsDeleted += otpDeleted;
    archived.push({
      id: Number(row.id),
      archive_key: key,
      sha256,
      requests_deleted: reqDeleted,
      otps_deleted: otpDeleted,
    });
    accountsPurged += 1;
  }

  // (2) Alias aktif yang kedaluwarsa: hapus alias saja, akun tidak disentuh.
  let aliasesPurged = 0;
  for (const row of aliases) {
    const removed = await db
      .prepare("DELETE FROM aliases WHERE alias = ? AND status = 'active'")
      .bind(row.alias)
      .run();
    if (Number(removed.meta?.changes ?? 0) > 0) {
      await db
        .prepare('INSERT INTO tombstones (alias, provider_slug, reason, archive_key) VALUES (?, ?, ?, NULL)')
        .bind(row.alias, row.provider_slug, REASON_ALIAS_EXPIRED)
        .run();
      aliasesPurged += 1;
    }
  }

  const result: PurgeApplyResult = {
    ...counts,
    applied: true,
    aliases_purged: aliasesPurged,
    accounts_purged: accountsPurged,
    tombstones_pruned: tombstonesPruned,
    requests_deleted: requestsDeleted,
    otps_deleted: otpsDeleted,
    archived,
    failed,
  };

  const purgeEventData = {
    alias_candidates: counts.alias_candidates,
    account_candidates: counts.account_candidates,
    aliases_purged: aliasesPurged,
    accounts_purged: accountsPurged,
    requests_deleted: requestsDeleted,
    otps_deleted: otpsDeleted,
    failed: failed.length,
    bytes_estimate: bytesEstimate,
  };
  await recordEvent(db, 'purge.done', null, purgeEventData);
  // Fase 21 (M20): event webhook purge.done.
  await enqueueWebhookEvent(db, 'purge.done', null, purgeEventData);

  return result;
}

/**
 * Cron 03:30: selalu dry-run + catat `purge.report`. Apply bila
 * `purge_enabled = 1` (flag permanen; tidak direset) atau `purge_once = 1`
 * (sekali pakai; direset ke 0 setelah apply). `purge_enabled` tidak disentuh.
 */
export async function runPurgeCron(env: Env): Promise<PurgeCronResult> {
  const dryRun = await purgeDryRun(env.DB);
  const enabled = await getSettingBool(env.DB, 'purge_enabled', false);
  const once = await getSettingBool(env.DB, 'purge_once', false);
  await recordEvent(env.DB, 'purge.report', 'cron', {
    ...dryRun,
    purge_enabled: enabled,
    purge_once: once,
  });
  if (!enabled && !once) return { applied: false, dry_run: dryRun };
  const trigger: PurgeTrigger = enabled ? 'purge_enabled' : 'purge_once';
  const apply = await purgeApply(env);
  if (once) await setSetting(env.DB, 'purge_once', '0');
  return { applied: true, dry_run: dryRun, trigger, apply };
}
