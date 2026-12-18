/**
 * Fase 18 — M6: kartu & telepon (asset pembayaran/verifikasi).
 * Status usable dihitung saat baca: tidak kedaluwarsa (kartu), assign_count < max_uses,
 * dan cooldown_until sudah lewat. Assign menaikkan assign_count + menyetel cooldown.
 */
import { AppError } from '../lib/errors.js';

export const DEFAULT_COOLDOWN_MINUTES = 60;
export const MAX_COOLDOWN_MINUTES = 10_080;
export const MIN_COOLDOWN_MINUTES = 1;

export interface CardRow {
  id: number;
  label: string;
  last4: string;
  bin: string | null;
  exp_month: number | null;
  exp_year: number | null;
  max_uses: number | null;
  assign_count: number;
  cooldown_minutes: number;
  cooldown_until: string | null;
  notes: string | null;
}

export interface PhoneRow {
  id: number;
  label: string;
  e164: string;
  provider: string | null;
  max_uses: number | null;
  assign_count: number;
  cooldown_minutes: number;
  cooldown_until: string | null;
}

export type AssetReason = 'expired' | 'exhausted' | 'cooldown';

export interface PublicCard extends CardRow {
  usable: boolean;
  reason: AssetReason | null;
}

export interface PublicPhone extends PhoneRow {
  usable: boolean;
  reason: AssetReason | null;
}

const CARD_COLUMNS =
  'id, label, last4, bin, exp_month, exp_year, max_uses, assign_count, cooldown_minutes, cooldown_until, notes';
const PHONE_COLUMNS = 'id, label, e164, provider, max_uses, assign_count, cooldown_minutes, cooldown_until';

/** Cap waktu SQLite UTC `YYYY-MM-DD HH:MM:SS`. */
function sqlNow(at = new Date()): string {
  return at.toISOString().slice(0, 19).replace('T', ' ');
}

function isCooling(cooldownUntil: string | null, nowIso: string): boolean {
  return cooldownUntil !== null && cooldownUntil > nowIso;
}

function isExhausted(row: { max_uses: number | null; assign_count: number }): boolean {
  return row.max_uses !== null && row.assign_count >= row.max_uses;
}

function isExpired(expYear: number | null, expMonth: number | null, at: Date): boolean {
  if (expYear === null || expMonth === null) return false;
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth() + 1;
  return expYear < y || (expYear === y && expMonth < m);
}

export function toPublicCard(row: CardRow, at = new Date()): PublicCard {
  const nowIso = sqlNow(at);
  let reason: AssetReason | null = null;
  if (isExpired(row.exp_year, row.exp_month, at)) reason = 'expired';
  else if (isExhausted(row)) reason = 'exhausted';
  else if (isCooling(row.cooldown_until, nowIso)) reason = 'cooldown';
  return { ...row, usable: reason === null, reason };
}

export function toPublicPhone(row: PhoneRow, at = new Date()): PublicPhone {
  const nowIso = sqlNow(at);
  let reason: AssetReason | null = null;
  if (isExhausted(row)) reason = 'exhausted';
  else if (isCooling(row.cooldown_until, nowIso)) reason = 'cooldown';
  return { ...row, usable: reason === null, reason };
}

export async function listCards(db: D1Database): Promise<CardRow[]> {
  const { results } = await db.prepare(`SELECT ${CARD_COLUMNS} FROM cards ORDER BY id ASC`).all<CardRow>();
  return results ?? [];
}

export async function getCard(db: D1Database, id: number): Promise<CardRow | null> {
  const row = await db.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE id = ?`).bind(id).first<CardRow>();
  return row ?? null;
}

export interface CardInput {
  label: string;
  last4: string;
  bin: string | null;
  exp_month: number;
  exp_year: number;
  max_uses: number | null;
  cooldown_minutes: number;
  notes: string | null;
}

export async function createCard(db: D1Database, input: CardInput): Promise<CardRow> {
  const row = await db
    .prepare(
      `INSERT INTO cards (label, last4, bin, exp_month, exp_year, max_uses, assign_count, cooldown_minutes, cooldown_until, notes)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)
       RETURNING ${CARD_COLUMNS}`,
    )
    .bind(
      input.label,
      input.last4,
      input.bin,
      input.exp_month,
      input.exp_year,
      input.max_uses,
      input.cooldown_minutes,
      input.notes,
    )
    .first<CardRow>();
  if (!row) throw new AppError('INTERNAL');
  return row;
}

export async function updateCard(db: D1Database, id: number, patch: Partial<CardInput>): Promise<CardRow | null> {
  const sets: string[] = [];
  const bind: unknown[] = [];
  for (const key of ['label', 'last4', 'bin', 'exp_month', 'exp_year', 'max_uses', 'cooldown_minutes', 'notes'] as const) {
    if (key in patch) {
      sets.push(`${key} = ?`);
      bind.push(patch[key]);
    }
  }
  if (sets.length === 0) return getCard(db, id);
  bind.push(id);
  const row = await db
    .prepare(`UPDATE cards SET ${sets.join(', ')} WHERE id = ? RETURNING ${CARD_COLUMNS}`)
    .bind(...bind)
    .first<CardRow>();
  return row ?? null;
}

/** Hapus kartu; semua akun yang memakai kartu ini di-reset card_id = NULL. */
export async function deleteCard(db: D1Database, id: number): Promise<boolean> {
  const existing = await getCard(db, id);
  if (!existing) return false;
  await db.prepare('UPDATE accounts SET card_id = NULL WHERE card_id = ?').bind(id).run();
  const res = await db.prepare('DELETE FROM cards WHERE id = ?').bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function listPhones(db: D1Database): Promise<PhoneRow[]> {
  const { results } = await db.prepare(`SELECT ${PHONE_COLUMNS} FROM phones ORDER BY id ASC`).all<PhoneRow>();
  return results ?? [];
}

export async function getPhone(db: D1Database, id: number): Promise<PhoneRow | null> {
  const row = await db.prepare(`SELECT ${PHONE_COLUMNS} FROM phones WHERE id = ?`).bind(id).first<PhoneRow>();
  return row ?? null;
}

export interface PhoneInput {
  label: string;
  e164: string;
  provider: string | null;
  max_uses: number | null;
  cooldown_minutes: number;
}

export async function createPhone(db: D1Database, input: PhoneInput): Promise<PhoneRow> {
  const row = await db
    .prepare(
      `INSERT INTO phones (label, e164, provider, max_uses, assign_count, cooldown_minutes, cooldown_until)
       VALUES (?, ?, ?, ?, 0, ?, NULL)
       RETURNING ${PHONE_COLUMNS}`,
    )
    .bind(input.label, input.e164, input.provider, input.max_uses, input.cooldown_minutes)
    .first<PhoneRow>();
  if (!row) throw new AppError('INTERNAL');
  return row;
}

export async function updatePhone(db: D1Database, id: number, patch: Partial<PhoneInput>): Promise<PhoneRow | null> {
  const sets: string[] = [];
  const bind: unknown[] = [];
  for (const key of ['label', 'e164', 'provider', 'max_uses', 'cooldown_minutes'] as const) {
    if (key in patch) {
      sets.push(`${key} = ?`);
      bind.push(patch[key]);
    }
  }
  if (sets.length === 0) return getPhone(db, id);
  bind.push(id);
  const row = await db
    .prepare(`UPDATE phones SET ${sets.join(', ')} WHERE id = ? RETURNING ${PHONE_COLUMNS}`)
    .bind(...bind)
    .first<PhoneRow>();
  return row ?? null;
}

/** Hapus telepon; semua akun yang memakai telepon ini di-reset phone_id = NULL. */
export async function deletePhone(db: D1Database, id: number): Promise<boolean> {
  const existing = await getPhone(db, id);
  if (!existing) return false;
  await db.prepare('UPDATE accounts SET phone_id = NULL WHERE phone_id = ?').bind(id).run();
  const res = await db.prepare('DELETE FROM phones WHERE id = ?').bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

/** Saran kartu usable, urut assign_count paling sedikit lalu id. */
export async function suggestCards(db: D1Database, at = new Date()): Promise<PublicCard[]> {
  const rows = await listCards(db);
  return rows
    .map((row) => toPublicCard(row, at))
    .filter((row) => row.usable)
    .sort((a, b) => a.assign_count - b.assign_count || a.id - b.id);
}

/** Saran telepon usable, urut assign_count paling sedikit lalu id. */
export async function suggestPhones(db: D1Database, at = new Date()): Promise<PublicPhone[]> {
  const rows = await listPhones(db);
  return rows
    .map((row) => toPublicPhone(row, at))
    .filter((row) => row.usable)
    .sort((a, b) => a.assign_count - b.assign_count || a.id - b.id);
}

export interface AssignInput {
  card_id?: number;
  phone_id?: number;
}

export interface AssignResult {
  account_id: number;
  card_id: number | null;
  phone_id: number | null;
  card: PublicCard | null;
  phone: PublicPhone | null;
}

/**
 * Pemakaian aset: naikkan assign_count + setel cooldown_until = now + cooldown_minutes.
 * 409 ASSET_EXPIRED bila kartu kedaluwarsa; 409 ASSET_EXHAUSTED bila
 * assign_count >= max_uses atau masih cooldown.
 */
export async function assignAssets(db: D1Database, accountId: number, input: AssignInput, at = new Date()): Promise<AssignResult> {
  const account = await db.prepare('SELECT id, card_id, phone_id FROM accounts WHERE id = ?').bind(accountId).first<{
    id: number;
    card_id: number | null;
    phone_id: number | null;
  }>();
  if (!account) throw new AppError('NOT_FOUND');

  let cardRow: CardRow | null = null;
  let phoneRow: PhoneRow | null = null;

  if (input.card_id !== undefined) {
    cardRow = await getCard(db, input.card_id);
    if (!cardRow) throw new AppError('NOT_FOUND', { field: 'card_id' });
    const pub = toPublicCard(cardRow, at);
    if (!pub.usable) {
      throw new AppError(pub.reason === 'expired' ? 'ASSET_EXPIRED' : 'ASSET_EXHAUSTED', {
        asset: 'card',
        id: cardRow.id,
        reason: pub.reason,
      });
    }
  }
  if (input.phone_id !== undefined) {
    phoneRow = await getPhone(db, input.phone_id);
    if (!phoneRow) throw new AppError('NOT_FOUND', { field: 'phone_id' });
    const pub = toPublicPhone(phoneRow, at);
    if (!pub.usable) {
      throw new AppError('ASSET_EXHAUSTED', { asset: 'phone', id: phoneRow.id, reason: pub.reason });
    }
  }

  let updatedCard: PublicCard | null = null;
  let updatedPhone: PublicPhone | null = null;
  const assignments: string[] = [];
  const binds: unknown[] = [];

  if (cardRow) {
    const row = await db
      .prepare(
        `UPDATE cards
            SET assign_count = assign_count + 1,
                cooldown_until = datetime('now', '+' || cooldown_minutes || ' minutes')
          WHERE id = ?
          RETURNING ${CARD_COLUMNS}`,
      )
      .bind(cardRow.id)
      .first<CardRow>();
    if (!row) throw new AppError('INTERNAL');
    updatedCard = toPublicCard(row, at);
    assignments.push('card_id = ?');
    binds.push(cardRow.id);
  }
  if (phoneRow) {
    const row = await db
      .prepare(
        `UPDATE phones
            SET assign_count = assign_count + 1,
                cooldown_until = datetime('now', '+' || cooldown_minutes || ' minutes')
          WHERE id = ?
          RETURNING ${PHONE_COLUMNS}`,
      )
      .bind(phoneRow.id)
      .first<PhoneRow>();
    if (!row) throw new AppError('INTERNAL');
    updatedPhone = toPublicPhone(row, at);
    assignments.push('phone_id = ?');
    binds.push(phoneRow.id);
  }

  if (assignments.length > 0) {
    binds.push(accountId);
    await db
      .prepare(`UPDATE accounts SET ${assignments.join(', ')} WHERE id = ?`)
      .bind(...binds)
      .run();
  }

  return {
    account_id: accountId,
    card_id: cardRow ? cardRow.id : account.card_id,
    phone_id: phoneRow ? phoneRow.id : account.phone_id,
    card: updatedCard,
    phone: updatedPhone,
  };
}
