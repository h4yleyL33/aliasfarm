/**
 * M1 — personas.
 *
 * Tabel referensi identitas (nama, tanggal lahir, zona waktu, UA). Tidak ada
 * rahasia di sini, jadi respons boleh memuat seluruh baris.
 *
 * Aturan A5 (satu persona hanya untuk satu akun per provider) ditegakkan di
 * `modules/accounts.ts` + index parsial `ux_accounts_persona`; modul ini hanya
 * menyediakan `personaUsage()` supaya penghapusan persona yang masih dipakai
 * dijawab CONFLICT, bukan 500 dari constraint.
 */
import { AppError } from '../lib/errors.js';

export interface PersonaRow {
  id: number;
  label: string;
  full_name: string;
  dob: string | null;
  timezone: string | null;
  locale: string | null;
  ua: string | null;
  notes: string | null;
}

const COLUMNS = 'id, label, full_name, dob, timezone, locale, ua, notes';
const PATCHABLE = ['label', 'full_name', 'dob', 'timezone', 'locale', 'ua', 'notes'] as const;

export type PersonaPatch = Partial<{
  label: string;
  full_name: string;
  dob: string | null;
  timezone: string | null;
  locale: string | null;
  ua: string | null;
  notes: string | null;
}>;

export async function listPersonas(db: D1Database): Promise<PersonaRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM personas ORDER BY id ASC`)
    .all<PersonaRow>();
  return results ?? [];
}

export async function getPersona(db: D1Database, id: number): Promise<PersonaRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM personas WHERE id = ?`)
    .bind(id)
    .first<PersonaRow>();
  return row ?? null;
}

export async function getPersonaByLabel(db: D1Database, label: string): Promise<PersonaRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM personas WHERE label = ?`)
    .bind(label)
    .first<PersonaRow>();
  return row ?? null;
}

/** Dipakai `accounts` sebelum insert/update: persona harus ada. */
export async function assertPersonaExists(db: D1Database, id: number): Promise<void> {
  const row = await db.prepare('SELECT id FROM personas WHERE id = ?').bind(id).first<{ id: number }>();
  if (!row) throw new AppError('VALIDATION', { field: 'persona_id' });
}

function isUniqueLabel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed: personas.label');
}

export async function createPersona(
  db: D1Database,
  input: { label: string; full_name: string } & PersonaPatch,
): Promise<PersonaRow> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO personas (label, full_name, dob, timezone, locale, ua, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.label,
        input.full_name,
        input.dob ?? null,
        input.timezone ?? null,
        input.locale ?? null,
        input.ua ?? null,
        input.notes ?? null,
      )
      .run();
    const id = Number(result.meta.last_row_id ?? 0);
    const row = await getPersona(db, id);
    if (!row) throw new AppError('INTERNAL', 'persona');
    return row;
  } catch (error) {
    if (isUniqueLabel(error)) throw new AppError('CONFLICT', { field: 'label' });
    throw error;
  }
}

export async function updatePersona(
  db: D1Database,
  id: number,
  patch: PersonaPatch,
): Promise<PersonaRow | null> {
  const assignments: string[] = [];
  const values: (string | null)[] = [];
  for (const field of PATCHABLE) {
    if (!(field in patch)) continue;
    assignments.push(`${field} = ?`);
    values.push(patch[field] ?? null);
  }
  if (assignments.length > 0) {
    try {
      await db
        .prepare(`UPDATE personas SET ${assignments.join(', ')} WHERE id = ?`)
        .bind(...values, id)
        .run();
    } catch (error) {
      if (isUniqueLabel(error)) throw new AppError('CONFLICT', { field: 'label' });
      throw error;
    }
  }
  return getPersona(db, id);
}

/** Berapa akun yang memakai persona ini, dan di provider mana. */
export async function personaUsage(
  db: D1Database,
  id: number,
): Promise<{ total: number; providers: string[] }> {
  const { results } = await db
    .prepare('SELECT provider_slug FROM accounts WHERE persona_id = ?')
    .bind(id)
    .all<{ provider_slug: string }>();
  const providers = [...new Set((results ?? []).map((row) => row.provider_slug))].sort();
  return { total: results?.length ?? 0, providers };
}

/** Hapus persona; ditolak CONFLICT bila masih dipakai akun (A5). */
export async function deletePersona(db: D1Database, id: number): Promise<void> {
  const usage = await personaUsage(db, id);
  if (usage.total > 0) {
    throw new AppError('CONFLICT', {
      field: 'id',
      reason: 'persona_dipakai_akun',
      accounts: usage.total,
      providers: usage.providers,
    });
  }
  await db.prepare('DELETE FROM personas WHERE id = ?').bind(id).run();
}
