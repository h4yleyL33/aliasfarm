/**
 * Fase 20 — M10: antrean rescue untuk akun cooling/dormant.
 *
 * Satu item terbuka (pending/working) per akun; enqueue idempoten. Checklist
 * disimpan sebagai array JSON. Menyelesaikan rescue mengaktifkan akun kembali;
 * membatalkan membiarkan akun dormant. Item terbuka > 14 hari memicu alert
 * `rescue.stale` sekali per item.
 */
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import type { Env } from '../env.js';
import { recordAlert } from './alerts.js';

export const RESCUE_STATES = ['pending', 'working', 'done', 'abandoned'] as const;
export type RescueState = (typeof RESCUE_STATES)[number];

export const RESCUE_ENQUEUE_REASONS = ['cooling', 'dormant'] as const;
export type RescueReason = (typeof RESCUE_ENQUEUE_REASONS)[number];

export const DEFAULT_CHECKLISTS: Record<RescueReason, string[]> = {
  cooling: ['cek email terbaru', 'login manual', 'isi TOTP', 'catat hasil'],
  dormant: ['cek apakah akun masih ada', 'reset password bila bisa', 'login ulang', 'catat hasil'],
};

export const RESCUE_STALE_DAYS = 14;

export interface RescueRow {
  id: number;
  account_id: number;
  alias: string | null;
  provider_slug: string | null;
  reason: string;
  state: RescueState;
  checklist: string;
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
}

export interface PublicRescue {
  id: number;
  account_id: number;
  alias: string | null;
  provider_slug: string | null;
  reason: string;
  state: RescueState;
  checklist: string[];
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
}

function parseChecklist(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    // checklist rusak diperlakukan kosong
  }
  return [];
}

export function toPublicRescue(row: RescueRow): PublicRescue {
  return {
    id: Number(row.id),
    account_id: Number(row.account_id),
    alias: row.alias ?? null,
    provider_slug: row.provider_slug ?? null,
    reason: row.reason,
    state: row.state,
    checklist: parseChecklist(row.checklist),
    created_at: row.created_at,
    closed_at: row.closed_at ?? null,
    closed_by: row.closed_by ?? null,
  };
}

const SELECT_RESCUE = `SELECT r.id, r.account_id, a.alias, a.provider_slug, r.reason, r.state,
                              r.checklist, r.created_at, r.closed_at, r.closed_by
                         FROM rescue_queue r
                         LEFT JOIN accounts a ON a.id = r.account_id`;

/**
 * Enqueue item rescue untuk akun cooling/dormant. Idempoten: bila sudah ada
 * item pending/working untuk akun itu, tidak ada baris baru.
 */
export async function enqueueRescue(
  db: D1Database,
  accountId: number,
  reason: RescueReason,
): Promise<PublicRescue | null> {
  const checklist = JSON.stringify(DEFAULT_CHECKLISTS[reason]);
  const result = await db
    .prepare(
      `INSERT INTO rescue_queue (account_id, reason, state, checklist)
       SELECT ?1, ?2, 'pending', ?3
        WHERE NOT EXISTS (
          SELECT 1 FROM rescue_queue
           WHERE account_id = ?1 AND state IN ('pending', 'working')
        )`,
    )
    .bind(accountId, reason, checklist)
    .run();
  if (Number(result.meta?.changes ?? 0) === 0) return null;
  const row = await db
    .prepare(`${SELECT_RESCUE} WHERE r.id = last_insert_rowid()`)
    .first<RescueRow>();
  return row ? toPublicRescue(row) : null;
}

export interface ListRescueOptions {
  state?: string | null;
}

export async function listRescue(db: D1Database, options: ListRescueOptions = {}): Promise<PublicRescue[]> {
  const state = options.state === undefined || options.state === null || options.state === ''
    ? null
    : options.state;
  if (state !== null) {
    if (!(RESCUE_STATES as readonly string[]).includes(state)) {
      throw new AppError('VALIDATION', { field: 'state' });
    }
    const { results } = await db
      .prepare(`${SELECT_RESCUE} WHERE r.state = ? ORDER BY r.id ASC`)
      .bind(state)
      .all<RescueRow>();
    return (results ?? []).map(toPublicRescue);
  }
  const { results } = await db
    .prepare(`${SELECT_RESCUE} WHERE r.state IN ('pending', 'working') ORDER BY r.id ASC`)
    .all<RescueRow>();
  return (results ?? []).map(toPublicRescue);
}

export interface RescuePatch {
  state: string;
  checklist?: string[];
}

const PATCHABLE_STATES: readonly RescueState[] = ['working', 'done', 'abandoned'];

export async function patchRescue(db: D1Database, id: number, patch: RescuePatch): Promise<PublicRescue> {
  if (!(PATCHABLE_STATES as readonly string[]).includes(patch.state as RescueState)) {
    throw new AppError('VALIDATION', { field: 'state' });
  }
  const target = patch.state as RescueState;
  const existing = await db
    .prepare(`${SELECT_RESCUE} WHERE r.id = ?`)
    .bind(id)
    .first<RescueRow>();
  if (!existing) throw new AppError('NOT_FOUND');
  if (existing.state === 'done' || existing.state === 'abandoned') {
    throw new AppError('VALIDATION', { field: 'state', reason: 'closed' });
  }
  const checklistJson = patch.checklist ? JSON.stringify(patch.checklist) : existing.checklist;

  if (target === 'done') {
    await db
      .prepare(
        "UPDATE rescue_queue SET state = 'done', checklist = ?, closed_at = datetime('now'), closed_by = 'manual' WHERE id = ?",
      )
      .bind(checklistJson, id)
      .run();
    const before = await db
      .prepare('SELECT id, alias, provider_slug, state FROM accounts WHERE id = ?')
      .bind(existing.account_id)
      .first<{ id: number; alias: string; provider_slug: string; state: string }>();
    // Akun yang sudah purged tidak dihidupkan lagi; item tetap ditutup.
    if (before && before.state !== 'purged') {
      await db
        .prepare(
          "UPDATE accounts SET state = 'active', fail_count = 0, cooling_at = NULL, health = 'ok' WHERE id = ?",
        )
        .bind(existing.account_id)
        .run();
      if (before.state !== 'active') {
        await recordEvent(db, 'state.changed', before.alias, {
          account_id: existing.account_id,
          from: before.state,
          to: 'active',
          reason: 'rescue.done',
        });
      }
    }
    await recordEvent(db, 'rescue.done', before?.alias ?? null, {
      rescue_id: id,
      account_id: existing.account_id,
      provider_slug: before?.provider_slug ?? null,
      reason: existing.reason,
    });
  } else if (target === 'abandoned') {
    await db
      .prepare(
        "UPDATE rescue_queue SET state = 'abandoned', checklist = ?, closed_at = datetime('now'), closed_by = 'manual' WHERE id = ?",
      )
      .bind(checklistJson, id)
      .run();
    const before = await db
      .prepare('SELECT id, alias, provider_slug, state FROM accounts WHERE id = ?')
      .bind(existing.account_id)
      .first<{ id: number; alias: string; provider_slug: string; state: string }>();
    // Akun cooling yang ditinggalkan menjadi dormant; yang sudah dormant tetap.
    if (before && before.state === 'cooling') {
      await db
        .prepare("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now') WHERE id = ?")
        .bind(existing.account_id)
        .run();
      await recordEvent(db, 'state.changed', before.alias, {
        account_id: existing.account_id,
        from: before.state,
        to: 'dormant',
        reason: 'rescue.abandoned',
      });
    }
    await recordEvent(db, 'rescue.abandoned', before?.alias ?? null, {
      rescue_id: id,
      account_id: existing.account_id,
      provider_slug: before?.provider_slug ?? null,
      reason: existing.reason,
    });
  } else {
    await db
      .prepare('UPDATE rescue_queue SET state = ?, checklist = ? WHERE id = ?')
      .bind(target, checklistJson, id)
      .run();
  }

  const row = await db.prepare(`${SELECT_RESCUE} WHERE r.id = ?`).bind(id).first<RescueRow>();
  if (!row) throw new AppError('NOT_FOUND');
  return toPublicRescue(row);
}

/**
 * Fase 20 closure: probe `probe.recovered` menutup item rescue terbuka milik
 * akun (state=done, closed_at, closed_by='probe') dan menulis event
 * `rescue.auto`. Mengembalikan id item yang ditutup, atau null bila tidak ada.
 */
export async function closeRescueOnProbeRecovered(
  db: D1Database,
  accountId: number,
  alias: string | null,
  providerSlug: string | null,
): Promise<number | null> {
  const open = await db
    .prepare(
      `SELECT id, reason FROM rescue_queue
        WHERE account_id = ? AND state IN ('pending', 'working')
        ORDER BY id ASC LIMIT 1`,
    )
    .bind(accountId)
    .first<{ id: number; reason: string }>();
  if (!open) return null;
  await db
    .prepare(
      "UPDATE rescue_queue SET state = 'done', closed_at = datetime('now'), closed_by = 'probe' WHERE id = ?",
    )
    .bind(open.id)
    .run();
  await recordEvent(db, 'rescue.auto', alias, {
    rescue_id: Number(open.id),
    account_id: accountId,
    provider_slug: providerSlug,
    reason: open.reason,
    closed_by: 'probe',
  });
  return Number(open.id);
}

/**
 * Item terbuka lebih dari 14 hari -> alert warn `rescue.stale` sekali per item.
 * Dicek lewat riwayat alerts (bukan hanya jendela dedupe 30 menit).
 */
export async function checkStaleRescue(env: Env): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.account_id, r.reason, r.state, r.created_at, a.alias, a.provider_slug
       FROM rescue_queue r
       LEFT JOIN accounts a ON a.id = r.account_id
      WHERE r.state IN ('pending', 'working')
        AND datetime(r.created_at) < datetime('now', ?)
      ORDER BY r.id ASC`,
  )
    .bind(`-${RESCUE_STALE_DAYS} days`)
    .all<RescueRow>();

  let inserted = 0;
  for (const row of results ?? []) {
    const dedupeKey = `rescue.stale:${row.id}`;
    const existing = await env.DB.prepare(
      "SELECT 1 AS x FROM alerts WHERE kind = 'rescue.stale' AND dedupe_key = ? LIMIT 1",
    )
      .bind(dedupeKey)
      .first<{ x: number }>();
    if (existing) continue;
    await recordAlert(env.DB, {
      kind: 'rescue.stale',
      severity: 'warn',
      ref: row.alias ?? `rescue:${row.id}`,
      body: {
        rescue_id: Number(row.id),
        account_id: Number(row.account_id),
        alias: row.alias,
        provider_slug: row.provider_slug,
        reason: row.reason,
        state: row.state,
        created_at: row.created_at,
        stale_days: RESCUE_STALE_DAYS,
      },
      dedupe_key: dedupeKey,
    });
    inserted += 1;
  }
  return inserted;
}
