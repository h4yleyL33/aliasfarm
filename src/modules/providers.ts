/**
 * M12 (bagian data) — providers.
 *
 * Tabel ini menyimpan apa yang *diketahui* tentang tiap layanan trial: URL
 * pendaftaran, jenis trial, apakah butuh kartu/telepon/TOTP, skor kelayakan.
 * Kolom yang tidak diketahui tetap `NULL` (lihat `TODO.md`); modul ini tidak
 * pernah mengisinya dengan tebakan.
 *
 * `reviewed_at` sengaja tidak diisi otomatis: itu tanda operator sudah meninjau
 * baris tersebut, jadi hanya berubah kalau diminta eksplisit.
 */
import { AppError } from '../lib/errors.js';

export const TRIAL_KINDS = ['durable', 'throwaway', 'unknown'] as const;
export const PROVIDER_STATUSES = ['active', 'probe', 'skip', 'dead'] as const;

export interface ProviderDbRow {
  slug: string;
  name: string;
  signup_url: string | null;
  trial_kind: string;
  card_required: number;
  phone_required: number;
  totp_required: number;
  credits: number | null;
  window_days: number | null;
  score: number;
  status: string;
  confidence: number;
  reviewed_at: string | null;
  refresh_url: string | null;
  health_url: string | null;
  daily_cap: number | null;
  notes: string | null;
}

/** Bentuk publik: flag 0/1 diubah menjadi boolean. */
export interface PublicProvider {
  slug: string;
  name: string;
  signup_url: string | null;
  trial_kind: string;
  card_required: boolean;
  phone_required: boolean;
  totp_required: boolean;
  credits: number | null;
  window_days: number | null;
  score: number;
  status: string;
  confidence: number;
  reviewed_at: string | null;
  refresh_url: string | null;
  health_url: string | null;
  daily_cap: number | null;
  notes: string | null;
}

const COLUMNS = `slug, name, signup_url, trial_kind, card_required, phone_required,
  totp_required, credits, window_days, score, status, confidence, reviewed_at,
  refresh_url, health_url, daily_cap, notes`;

const PATCHABLE = [
  'name',
  'signup_url',
  'trial_kind',
  'card_required',
  'phone_required',
  'totp_required',
  'credits',
  'window_days',
  'score',
  'status',
  'confidence',
  'reviewed_at',
  'refresh_url',
  'health_url',
  'daily_cap',
  'notes',
] as const;

export type ProviderPatch = Partial<{
  name: string;
  signup_url: string | null;
  trial_kind: string;
  card_required: boolean;
  phone_required: boolean;
  totp_required: boolean;
  credits: number | null;
  window_days: number | null;
  score: number;
  status: string;
  confidence: number;
  reviewed_at: string | null;
  refresh_url: string | null;
  health_url: string | null;
  daily_cap: number | null;
  notes: string | null;
}>;

export function toPublicProvider(row: ProviderDbRow): PublicProvider {
  return {
    slug: row.slug,
    name: row.name,
    signup_url: row.signup_url,
    trial_kind: row.trial_kind,
    card_required: row.card_required === 1,
    phone_required: row.phone_required === 1,
    totp_required: row.totp_required === 1,
    credits: row.credits,
    window_days: row.window_days,
    score: row.score,
    status: row.status,
    confidence: row.confidence,
    reviewed_at: row.reviewed_at,
    refresh_url: row.refresh_url,
    health_url: row.health_url,
    daily_cap: row.daily_cap,
    notes: row.notes,
  };
}

export async function listProviders(db: D1Database): Promise<ProviderDbRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM providers ORDER BY score DESC, slug ASC`)
    .all<ProviderDbRow>();
  return results ?? [];
}

export async function getProvider(db: D1Database, slug: string): Promise<ProviderDbRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM providers WHERE slug = ?`)
    .bind(slug)
    .first<ProviderDbRow>();
  return row ?? null;
}

/** Dipakai modul lain sebelum menulis `provider_slug`. */
export async function assertProviderExists(db: D1Database, slug: string): Promise<void> {
  const row = await db
    .prepare('SELECT slug FROM providers WHERE slug = ?')
    .bind(slug)
    .first<{ slug: string }>();
  if (!row) throw new AppError('VALIDATION', { field: 'provider_slug' });
}

function isUniqueSlug(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed: providers.slug');
}

export async function createProvider(
  db: D1Database,
  input: { slug: string; name: string } & ProviderPatch,
): Promise<PublicProvider> {
  try {
    await db
      .prepare(
        `INSERT INTO providers
           (slug, name, signup_url, trial_kind, card_required, phone_required, totp_required,
            credits, window_days, score, status, confidence, reviewed_at,
            refresh_url, health_url, daily_cap, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.slug,
        input.name,
        input.signup_url ?? null,
        input.trial_kind ?? 'unknown',
        input.card_required ? 1 : 0,
        input.phone_required ? 1 : 0,
        input.totp_required ? 1 : 0,
        input.credits ?? null,
        input.window_days ?? null,
        input.score ?? 0,
        input.status ?? 'probe',
        input.confidence ?? 0,
        input.reviewed_at ?? null,
        input.refresh_url ?? null,
        input.health_url ?? null,
        input.daily_cap ?? null,
        input.notes ?? null,
      )
      .run();
  } catch (error) {
    if (isUniqueSlug(error)) throw new AppError('CONFLICT', { field: 'slug' });
    throw error;
  }
  const row = await getProvider(db, input.slug);
  if (!row) throw new AppError('INTERNAL', 'provider');
  return toPublicProvider(row);
}

export async function updateProvider(
  db: D1Database,
  slug: string,
  patch: ProviderPatch,
): Promise<PublicProvider | null> {
  const assignments: string[] = [];
  const values: (string | number | null)[] = [];
  for (const field of PATCHABLE) {
    if (!(field in patch)) continue;
    const value = patch[field];
    assignments.push(`${field} = ?`);
    if (typeof value === 'boolean') values.push(value ? 1 : 0);
    else values.push(value ?? null);
  }
  if (assignments.length > 0) {
    await db
      .prepare(`UPDATE providers SET ${assignments.join(', ')} WHERE slug = ?`)
      .bind(...values, slug)
      .run();
  }
  const row = await getProvider(db, slug);
  return row ? toPublicProvider(row) : null;
}

/** Berapa akun/alias/adapter yang menunjuk provider ini. */
export async function providerUsage(
  db: D1Database,
  slug: string,
): Promise<{ accounts: number; aliases: number; adapters: number; model_map: number }> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM accounts   WHERE provider_slug = ?) AS accounts,
         (SELECT COUNT(*) FROM aliases    WHERE provider_slug = ?) AS aliases,
         (SELECT COUNT(*) FROM adapters   WHERE provider_slug = ?) AS adapters,
         (SELECT COUNT(*) FROM model_map  WHERE provider_slug = ?) AS model_map`,
    )
    .bind(slug, slug, slug, slug)
    .first<{ accounts: number; aliases: number; adapters: number; model_map: number }>();
  return {
    accounts: row?.accounts ?? 0,
    aliases: row?.aliases ?? 0,
    adapters: row?.adapters ?? 0,
    model_map: row?.model_map ?? 0,
  };
}

/**
 * Hapus provider hanya bila tidak ada satu pun baris lain yang menunjuknya.
 * Selain itu CONFLICT — data riwayat tidak boleh ikut hilang diam-diam.
 */
export async function deleteProvider(db: D1Database, slug: string): Promise<void> {
  const usage = await providerUsage(db, slug);
  const blockers = Object.entries(usage)
    .filter(([, count]) => count > 0)
    .map(([table]) => table);
  if (blockers.length > 0) {
    throw new AppError('CONFLICT', { field: 'slug', reason: 'provider_masih_dipakai', blockers });
  }
  await db.prepare('DELETE FROM providers WHERE slug = ?').bind(slug).run();
}
