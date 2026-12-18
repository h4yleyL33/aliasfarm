/**
 * Fase 19 — M7: ledger kredit per akun.
 *
 * accounts.credit_balance selalu sama dengan balance_after entri terakhir.
 * Setiap mutasi menulis satu baris credits_ledger dan memperbarui saldo.
 * Saldo negatif ditolak 409 INSUFFICIENT_CREDIT kecuali reason = 'adjust'.
 */
import { AppError } from '../lib/errors.js';

export const BURN_WINDOW_DAYS = 7;

export interface CreditEntry {
  id: number;
  account_id: number;
  delta: number;
  reason: string;
  balance_after: number;
  created_at: string;
}

export interface CreditHistory {
  account_id: number;
  credit_balance: number;
  entries: CreditEntry[];
  count: number;
}

export interface CreditMutationResult {
  account_id: number;
  credit_balance: number;
  entry: CreditEntry;
}

async function getBalance(db: D1Database, accountId: number): Promise<number> {
  const row = await db.prepare('SELECT credit_balance FROM accounts WHERE id = ?').bind(accountId).first<{
    credit_balance: number;
  }>();
  if (!row) throw new AppError('NOT_FOUND');
  return Number(row.credit_balance ?? 0);
}

export async function addCredit(
  db: D1Database,
  accountId: number,
  delta: number,
  reason: string,
): Promise<CreditMutationResult> {
  const current = await getBalance(db, accountId);
  const next = current + delta;
  if (next < 0 && reason !== 'adjust') {
    throw new AppError('INSUFFICIENT_CREDIT', { credit_balance: current, delta });
  }
  const entry = await db
    .prepare(
      `INSERT INTO credits_ledger (account_id, delta, reason, balance_after)
       VALUES (?, ?, ?, ?)
       RETURNING id, account_id, delta, reason, balance_after, created_at`,
    )
    .bind(accountId, delta, reason, next)
    .first<CreditEntry>();
  if (!entry) throw new AppError('INTERNAL');
  await db.prepare('UPDATE accounts SET credit_balance = ? WHERE id = ?').bind(next, accountId).run();
  return { account_id: accountId, credit_balance: next, entry };
}

export async function creditHistory(db: D1Database, accountId: number): Promise<CreditHistory> {
  const balance = await getBalance(db, accountId);
  const { results } = await db
    .prepare(
      `SELECT id, account_id, delta, reason, balance_after, created_at
         FROM credits_ledger
        WHERE account_id = ?
        ORDER BY id ASC`,
    )
    .bind(accountId)
    .all<CreditEntry>();
  const entries = results ?? [];
  return { account_id: accountId, credit_balance: balance, entries, count: entries.length };
}

export interface BurnReport {
  account_id: number;
  credit_balance: number;
  window_days: number;
  total_delta_negatif: number;
  rate_per_day: number;
  days_until_zero: number | null;
}

/** Laju pemakaian 7 hari: |jumlah delta negatif|/7 per hari + proyeksi hari sampai saldo 0. */
export async function burnReport(db: D1Database, accountId: number): Promise<BurnReport> {
  const balance = await getBalance(db, accountId);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(delta), 0) AS total_negative
         FROM credits_ledger
        WHERE account_id = ?
          AND delta < 0
          AND datetime(created_at) >= datetime('now', ?)`,
    )
    .bind(accountId, `-${BURN_WINDOW_DAYS} days`)
    .first<{ total_negative: number }>();
  const totalNegative = Number(row?.total_negative ?? 0);
  const rate = Math.abs(totalNegative) / BURN_WINDOW_DAYS;
  let daysUntilZero: number | null = null;
  if (rate > 0) daysUntilZero = balance <= 0 ? 0 : Math.ceil(balance / rate);
  return {
    account_id: accountId,
    credit_balance: balance,
    window_days: BURN_WINDOW_DAYS,
    total_delta_negatif: totalNegative,
    rate_per_day: rate,
    days_until_zero: daysUntilZero,
  };
}

export interface LowCreditAccount {
  id: number;
  alias: string;
  provider_slug: string;
  credit_balance: number;
  trial_kind: string;
  state: string;
}

/** Akun saldo 0 (habis) pada provider trial_kind = throwaway. */
export async function lowCreditReport(db: D1Database): Promise<LowCreditAccount[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.alias, a.provider_slug, a.credit_balance, p.trial_kind, a.state
         FROM accounts a
         JOIN providers p ON p.slug = a.provider_slug
        WHERE a.credit_balance = 0
          AND p.trial_kind = 'throwaway'
        ORDER BY a.id ASC`,
    )
    .all<LowCreditAccount>();
  return results ?? [];
}
