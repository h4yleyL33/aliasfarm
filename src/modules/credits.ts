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

/**
 * Mutasi atomik: baca saldo + insert entri + update saldo dijalankan dalam
 * satu `db.batch`. INSERT ... SELECT menghitung `balance_after` dari saldo
 * terkini dan menolak saldo negatif (kecuali `reason='adjust'`) tanpa menulis
 * apa pun; UPDATE menyinkronkan `accounts.credit_balance` dari entri barusan.
 */
export async function addCredit(
  db: D1Database,
  accountId: number,
  delta: number,
  reason: string,
): Promise<CreditMutationResult> {
  if (!Number.isInteger(delta) || delta === 0) {
    throw new AppError('VALIDATION', { field: 'delta' });
  }
  const insert = db
    .prepare(
      `INSERT INTO credits_ledger (account_id, delta, reason, balance_after)
       SELECT id, ?1, ?2, credit_balance + ?1
         FROM accounts
        WHERE id = ?3
          AND (?1 > 0 OR ?2 = 'adjust' OR credit_balance + ?1 >= 0)`,
    )
    .bind(delta, reason, accountId);
  const sync = db
    .prepare(
      `UPDATE accounts
          SET credit_balance = COALESCE((
            SELECT balance_after FROM credits_ledger
             WHERE account_id = ?1
             ORDER BY id DESC LIMIT 1
          ), credit_balance)
        WHERE id = ?1`,
    )
    .bind(accountId);
  const pick = db
    .prepare(
      `SELECT id, account_id, delta, reason, balance_after, created_at
         FROM credits_ledger
        WHERE id = last_insert_rowid() AND account_id = ?`,
    )
    .bind(accountId);
  const results = await db.batch([insert, sync, pick]);
  const changed = Number(results[0]?.meta?.changes ?? 0);
  if (changed === 0) {
    const current = await db
      .prepare('SELECT credit_balance FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ credit_balance: number }>();
    if (!current) throw new AppError('NOT_FOUND');
    throw new AppError('INSUFFICIENT_CREDIT', {
      credit_balance: Number(current.credit_balance ?? 0),
      delta,
    });
  }
  const entry = ((results[2]?.results ?? [])[0] as unknown as CreditEntry | undefined) ?? null;
  if (!entry) {
    const last = await db
      .prepare(
        `SELECT id, account_id, delta, reason, balance_after, created_at
           FROM credits_ledger WHERE account_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .bind(accountId)
      .first<CreditEntry>();
    if (!last) throw new AppError('INTERNAL');
    return { account_id: accountId, credit_balance: Number(last.balance_after), entry: last };
  }
  return { account_id: accountId, credit_balance: Number(entry.balance_after), entry };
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
  const daysUntilZero = rate > 0 && balance > 0 ? Math.ceil(balance / rate) : null;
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
