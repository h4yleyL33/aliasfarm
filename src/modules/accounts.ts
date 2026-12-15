/**
 * M8 (bagian data) — accounts.
 *
 * Fase 2 hanya memakai tabel ini dari sisi vault: password, secret TOTP, dan
 * backup codes selalu disimpan sebagai ciphertext + iv terpisah. Kolom rahasia
 * TIDAK PERNAH masuk ke `SELECT *` yang dikirim ke klien; setiap baris melewati
 * `toPublicAccount()` dulu.
 *
 * Aturan A5 (satu persona per provider) dicek di sini sebelum insert/update
 * supaya jawabannya CONFLICT, bukan 500 dari index.
 */
import { AppError } from '../lib/errors.js';
import { sealSecret, unsealSecret } from '../lib/vault.js';
import type { Env } from '../env.js';
import { generateBackupCodes, generatePassword, generateTotpSecret, totpVerify } from '../lib/crypto.js';
import { assertPersonaExists } from './personas.js';
import { assertProviderExists } from './providers.js';

export const ACCOUNT_STATES = [
  'created',
  'verified',
  'onboarded',
  'warm',
  'active',
  'cooling',
  'dormant',
  'purged',
] as const;
export const ACCOUNT_HEALTH = ['ok', 'unknown', 'cooling', 'dead'] as const;

interface AccountDbRow {
  id: number;
  alias: string;
  provider_slug: string;
  persona_id: number | null;
  email: string;
  password_ct: string | null;
  password_iv: string | null;
  totp_secret_ct: string | null;
  totp_secret_iv: string | null;
  backup_codes_ct: string | null;
  backup_codes_iv: string | null;
  state: string;
  health: string;
  fail_count: number;
  warmup_day: number;
  daily_quota: number;
  max_concurrency: number;
  used_today: number;
  used_total: number;
  cooldown_until: string | null;
  created_at: string;
}

/** Bentuk yang boleh keluar dari Worker: tanpa ciphertext, tanpa token. */
export interface PublicAccount {
  id: number;
  alias: string;
  provider_slug: string;
  persona_id: number | null;
  email: string;
  state: string;
  health: string;
  fail_count: number;
  warmup_day: number;
  daily_quota: number;
  max_concurrency: number;
  used_today: number;
  used_total: number;
  cooldown_until: string | null;
  created_at: string;
  has_password: boolean;
  has_totp: boolean;
  has_backup_codes: boolean;
}

const SAFE_COLUMNS = `id, alias, provider_slug, persona_id, email,
  password_ct, password_iv, totp_secret_ct, totp_secret_iv,
  backup_codes_ct, backup_codes_iv,
  state, health, fail_count, warmup_day, daily_quota, max_concurrency,
  used_today, used_total, cooldown_until, created_at`;

export function toPublicAccount(row: AccountDbRow): PublicAccount {
  return {
    id: row.id,
    alias: row.alias,
    provider_slug: row.provider_slug,
    persona_id: row.persona_id,
    email: row.email,
    state: row.state,
    health: row.health,
    fail_count: row.fail_count,
    warmup_day: row.warmup_day,
    daily_quota: row.daily_quota,
    max_concurrency: row.max_concurrency,
    used_today: row.used_today,
    used_total: row.used_total,
    cooldown_until: row.cooldown_until,
    created_at: row.created_at,
    has_password: row.password_ct !== null && row.password_iv !== null,
    has_totp: row.totp_secret_ct !== null && row.totp_secret_iv !== null,
    has_backup_codes: row.backup_codes_ct !== null && row.backup_codes_iv !== null,
  };
}

export async function listAccounts(db: D1Database): Promise<AccountDbRow[]> {
  const { results } = await db
    .prepare(`SELECT ${SAFE_COLUMNS} FROM accounts ORDER BY id ASC`)
    .all<AccountDbRow>();
  return results ?? [];
}

export async function getAccount(db: D1Database, id: number): Promise<AccountDbRow | null> {
  const row = await db.prepare(`SELECT ${SAFE_COLUMNS} FROM accounts WHERE id = ?`).bind(id).first<AccountDbRow>();
  return row ?? null;
}

/** Cek A5 sebelum tulis: persona sudah dipakai provider yang sama? */
async function assertPersonaFree(
  db: D1Database,
  providerSlug: string,
  personaId: number | null,
  exceptAccountId?: number,
): Promise<void> {
  if (personaId === null) return;
  const row = await db
    .prepare('SELECT id FROM accounts WHERE provider_slug = ? AND persona_id = ?')
    .bind(providerSlug, personaId)
    .first<{ id: number }>();
  if (row && row.id !== exceptAccountId) {
    throw new AppError('CONFLICT', { field: 'persona_id', reason: 'persona_dipakai_provider_sama' });
  }
}

export interface CreateAccountInput {
  alias: string;
  provider_slug: string;
  email: string;
  persona_id?: number | null;
  state?: string;
  health?: string;
  warmup_day?: number;
  daily_quota?: number;
  max_concurrency?: number;
  /** Bila true, password acak dibuat dan disegel; teks aslinya dikembalikan sekali. */
  with_password?: boolean;
  /** Bila true, secret TOTP dibuat dan disegel; teks aslinya dikembalikan sekali. */
  with_totp?: boolean;
  /** Bila true, 10 backup code dibuat dan disegel; teks aslinya dikembalikan sekali. */
  with_backup_codes?: boolean;
}

/** Nilai sekali-tampil: hanya ada di memori selama respons dibuat. */
export interface AccountSecrets {
  password?: string;
  totp_secret?: string;
  backup_codes?: string[];
}

export async function createAccount(
  env: Env,
  input: CreateAccountInput,
): Promise<{ account: PublicAccount; secrets: AccountSecrets }> {
  const personaId = input.persona_id ?? null;
  await assertProviderExists(env.DB, input.provider_slug);
  if (personaId !== null) await assertPersonaExists(env.DB, personaId);
  await assertPersonaFree(env.DB, input.provider_slug, personaId);

  const secrets: AccountSecrets = {};
  let passwordSealed = { ct: '', iv: '' };
  let totpSealed = { ct: '', iv: '' };
  let backupSealed = { ct: '', iv: '' };

  if (input.with_password) {
    secrets.password = generatePassword();
    passwordSealed = await sealSecret(env, secrets.password);
  }
  if (input.with_totp) {
    secrets.totp_secret = generateTotpSecret();
    totpSealed = await sealSecret(env, secrets.totp_secret);
  }
  if (input.with_backup_codes) {
    secrets.backup_codes = generateBackupCodes();
    backupSealed = await sealSecret(env, JSON.stringify(secrets.backup_codes));
  }

  const insert = env.DB.prepare(
    `INSERT INTO accounts
       (alias, provider_slug, persona_id, email,
        password_ct, password_iv, totp_secret_ct, totp_secret_iv,
        backup_codes_ct, backup_codes_iv,
        state, health, warmup_day, daily_quota, max_concurrency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.alias,
      input.provider_slug,
      personaId,
      input.email,
      input.with_password ? passwordSealed.ct : null,
      input.with_password ? passwordSealed.iv : null,
      input.with_totp ? totpSealed.ct : null,
      input.with_totp ? totpSealed.iv : null,
      input.with_backup_codes ? backupSealed.ct : null,
      input.with_backup_codes ? backupSealed.iv : null,
      input.state ?? 'created',
      input.health ?? 'unknown',
      input.warmup_day ?? 1,
      input.daily_quota ?? 0,
      input.max_concurrency ?? 1,
    );

  let result: D1Result;
  try {
    result = await insert.run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('UNIQUE constraint failed: accounts.alias')) {
      throw new AppError('CONFLICT', { field: 'alias' });
    }
    if (message.includes('UNIQUE constraint failed: accounts.provider_slug, accounts.persona_id')) {
      throw new AppError('CONFLICT', { field: 'persona_id', reason: 'persona_dipakai_provider_sama' });
    }
    throw error;
  }

  const id = Number(result.meta.last_row_id ?? 0);
  const row = await getAccount(env.DB, id);
  if (!row) throw new AppError('INTERNAL', 'account');
  return { account: toPublicAccount(row), secrets };
}

export async function setAccountPersona(
  db: D1Database,
  id: number,
  personaId: number | null,
): Promise<PublicAccount | null> {
  const current = await getAccount(db, id);
  if (!current) return null;
  if (personaId !== null) await assertPersonaExists(db, personaId);
  await assertPersonaFree(db, current.provider_slug, personaId, id);
  await db.prepare('UPDATE accounts SET persona_id = ? WHERE id = ?').bind(personaId, id).run();
  const row = await getAccount(db, id);
  return row ? toPublicAccount(row) : null;
}

/** `POST /api/accounts/:id/reveal` — secret dikembalikan sekali per panggilan. */
export async function revealAccountSecrets(
  env: Env,
  id: number,
  which: 'password' | 'totp' | 'backup_codes',
): Promise<{ password?: string; totp_secret?: string; backup_codes?: string[] }> {
  const row = await getAccount(env.DB, id);
  if (!row) throw new AppError('NOT_FOUND');
  if (which === 'password') {
    if (!row.password_ct || !row.password_iv) throw new AppError('NOT_FOUND', { field: 'password' });
    return { password: await unsealSecret(env, { ct: row.password_ct, iv: row.password_iv }) };
  }
  if (which === 'totp') {
    if (!row.totp_secret_ct || !row.totp_secret_iv) throw new AppError('NOT_FOUND', { field: 'totp' });
    return { totp_secret: await unsealSecret(env, { ct: row.totp_secret_ct, iv: row.totp_secret_iv }) };
  }
  if (!row.backup_codes_ct || !row.backup_codes_iv) throw new AppError('NOT_FOUND', { field: 'backup_codes' });
  const raw = await unsealSecret(env, { ct: row.backup_codes_ct, iv: row.backup_codes_iv });
  return { backup_codes: JSON.parse(raw) as string[] };
}

/** Verifikasi kode TOTP akun. Dipakai tes Fase 2 dan onboarding Fase 5. */
export async function verifyAccountTotp(env: Env, id: number, code: string, now?: number): Promise<boolean> {
  const row = await getAccount(env.DB, id);
  if (!row?.totp_secret_ct || !row.totp_secret_iv) throw new AppError('NOT_FOUND', { field: 'totp' });
  const secret = await unsealSecret(env, { ct: row.totp_secret_ct, iv: row.totp_secret_iv });
  const seconds = now ?? Math.floor(Date.now() / 1000);
  return totpVerify(secret, code, seconds);
}
