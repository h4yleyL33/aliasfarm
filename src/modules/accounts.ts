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
import { recordEvent } from '../lib/events.js';
import { sealSecret, unsealSecret } from '../lib/vault.js';
import type { Env } from '../env.js';
import { generateBackupCodes, generatePassword, generateTotpSecret, totpVerify } from '../lib/crypto.js';
import { assertPersonaExists } from './personas.js';
import { assertProviderExists } from './providers.js';
import { enqueueRescue } from './rescue.js';
import { enqueueWebhookEvent } from './webhooks.js';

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
export type AccountState = (typeof ACCOUNT_STATES)[number];
export const ACCOUNT_HEALTH = ['ok', 'unknown', 'cooling', 'dead'] as const;

/** Tabel transisi legal M8 (Fase 5). Tidak ada transisi lain yang diizinkan. */
export const ACCOUNT_TRANSITIONS: Record<AccountState, readonly AccountState[]> = {
  created: ['verified'],
  verified: ['onboarded'],
  onboarded: ['warm'],
  warm: ['active'],
  active: ['cooling'],
  cooling: ['active', 'dormant'],
  dormant: ['active', 'purged'],
  purged: [],
};

export interface AccountDbRow {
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
  key_version: number;
  state: string;
  health: string;
  fail_count: number;
  warmup_day: number;
  daily_quota: number | null;
  max_concurrency: number;
  used_today: number;
  used_total: number;
  cooldown_until: string | null;
  credit_balance: number;
  created_at: string;
  inflight?: number;
  last_used?: string | null;
  provider_score?: number;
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
  daily_quota: number | null;
  max_concurrency: number;
  used_today: number;
  used_total: number;
  cooldown_until: string | null;
  credit_balance: number;
  created_at: string;
  has_password: boolean;
  has_totp: boolean;
  has_backup_codes: boolean;
}

export interface EligibleAccount extends PublicAccount {
  effective_quota: number;
  effective_concurrency: number;
}

const SAFE_COLUMN_LIST = [
  'id',
  'alias',
  'provider_slug',
  'persona_id',
  'email',
  'password_ct',
  'password_iv',
  'totp_secret_ct',
  'totp_secret_iv',
  'backup_codes_ct',
  'backup_codes_iv',
  'key_version',
  'state',
  'health',
  'fail_count',
  'warmup_day',
  'daily_quota',
  'max_concurrency',
  'used_today',
  'used_total',
  'cooldown_until',
  'credit_balance',
  'created_at',
];
const SAFE_COLUMNS = SAFE_COLUMN_LIST.join(', ');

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
    credit_balance: row.credit_balance ?? 0,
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
  daily_quota?: number | null;
  max_concurrency?: number;
  /** Password yang sudah ditentukan pemanggil internal (mis. antrean signup); tetap disegel. */
  password_plain?: string;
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
  let keyVersion = 1;

  if (input.password_plain !== undefined) {
    if (typeof input.password_plain !== 'string' || input.password_plain.length < 8) {
      throw new AppError('VALIDATION', { field: 'password' });
    }
    const sealed = await sealSecret(env, input.password_plain);
    passwordSealed = sealed.sealed;
    keyVersion = sealed.keyVersion;
  } else if (input.with_password) {
    secrets.password = generatePassword();
    const sealed = await sealSecret(env, secrets.password);
    passwordSealed = sealed.sealed;
    keyVersion = sealed.keyVersion;
  }
  if (input.with_totp) {
    secrets.totp_secret = generateTotpSecret();
    const sealed = await sealSecret(env, secrets.totp_secret);
    totpSealed = sealed.sealed;
    keyVersion = sealed.keyVersion;
  }
  if (input.with_backup_codes) {
    secrets.backup_codes = generateBackupCodes();
    const sealed = await sealSecret(env, JSON.stringify(secrets.backup_codes));
    backupSealed = sealed.sealed;
    keyVersion = sealed.keyVersion;
  }

  const insert = env.DB.prepare(
    `INSERT INTO accounts
       (alias, provider_slug, persona_id, email,
        password_ct, password_iv, totp_secret_ct, totp_secret_iv,
        backup_codes_ct, backup_codes_iv, key_version,
        state, health, warmup_day, daily_quota, max_concurrency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.alias,
      input.provider_slug,
      personaId,
      input.email,
      input.with_password || input.password_plain !== undefined ? passwordSealed.ct : null,
      input.with_password || input.password_plain !== undefined ? passwordSealed.iv : null,
      input.with_totp ? totpSealed.ct : null,
      input.with_totp ? totpSealed.iv : null,
      input.with_backup_codes ? backupSealed.ct : null,
      input.with_backup_codes ? backupSealed.iv : null,
      keyVersion,
      input.state ?? 'created',
      input.health ?? 'unknown',
      input.warmup_day ?? 1,
      input.daily_quota === undefined ? 0 : input.daily_quota,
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
    return { password: await unsealSecret(env, { ct: row.password_ct, iv: row.password_iv }, row.key_version) };
  }
  if (which === 'totp') {
    if (!row.totp_secret_ct || !row.totp_secret_iv) throw new AppError('NOT_FOUND', { field: 'totp' });
    return { totp_secret: await unsealSecret(env, { ct: row.totp_secret_ct, iv: row.totp_secret_iv }, row.key_version) };
  }
  if (!row.backup_codes_ct || !row.backup_codes_iv) throw new AppError('NOT_FOUND', { field: 'backup_codes' });
  const raw = await unsealSecret(env, { ct: row.backup_codes_ct, iv: row.backup_codes_iv }, row.key_version);
  return { backup_codes: JSON.parse(raw) as string[] };
}

/** Verifikasi kode TOTP akun. Dipakai tes Fase 2 dan onboarding Fase 5. */
export async function verifyAccountTotp(env: Env, id: number, code: string, now?: number): Promise<boolean> {
  const row = await getAccount(env.DB, id);
  if (!row?.totp_secret_ct || !row.totp_secret_iv) throw new AppError('NOT_FOUND', { field: 'totp' });
  const secret = await unsealSecret(env, { ct: row.totp_secret_ct, iv: row.totp_secret_iv }, row.key_version);
  const seconds = now ?? Math.floor(Date.now() / 1000);
  return totpVerify(secret, code, seconds);
}

// ---------- M8: lifecycle & warmup (Fase 5) ----------

export const WARMUP_FACTORS = [0.2, 0.4, 0.6, 0.8, 1, 1, 1] as const;

/** `round(daily_quota * faktor[warmup_day-1])`; `daily_quota` NULL/0 → 0. */
export function effectiveQuota(dailyQuota: number | null, warmupDay: number): number {
  if (dailyQuota === null || dailyQuota <= 0) return 0;
  const index = Math.min(Math.max(warmupDay, 1), WARMUP_FACTORS.length) - 1;
  return Math.round(dailyQuota * WARMUP_FACTORS[index]);
}

/** Saat warmup (< hari ke-3) hanya boleh satu permintaan paralel. */
export function effectiveConcurrency(maxConcurrency: number, warmupDay: number): number {
  return warmupDay < 3 ? 1 : maxConcurrency;
}

function isLegalTransition(from: AccountState, to: AccountState): boolean {
  return (ACCOUNT_TRANSITIONS[from] ?? []).includes(to);
}

export interface TransitionResult {
  account: PublicAccount;
  from: AccountState;
  to: AccountState;
}

/**
 * SATU-SATUNYA pintu perubahan `accounts.state` (dan `purged_at` saat
 * `dormant→purged`). Semua trigger otomatis maupun rute manual lewat sini.
 */
export async function transitionAccount(
  db: D1Database,
  id: number,
  to: string,
  reason?: string | null,
): Promise<TransitionResult | null> {
  const current = await getAccount(db, id);
  if (!current) return null;
  const from = current.state as AccountState;
  const target = to as AccountState;
  if (from === target) throw new AppError('SAME_STATE', { from, to: target });
  if (!ACCOUNT_STATES.includes(target) || !isLegalTransition(from, target)) {
    throw new AppError('ILLEGAL_TRANSITION', { from, to: target });
  }
  if (target === 'purged') {
    await db
      .prepare("UPDATE accounts SET state = ?, purged_at = datetime('now') WHERE id = ? AND state = ?")
      .bind(target, id, from)
      .run();
  } else if (target === 'dormant') {
    // Fase 13 (M11): dormant_at dicatat agar purge dormant > 90 hari punya acuan.
    await db
      .prepare("UPDATE accounts SET state = ?, dormant_at = datetime('now') WHERE id = ? AND state = ?")
      .bind(target, id, from)
      .run();
  } else {
    await db.prepare('UPDATE accounts SET state = ? WHERE id = ? AND state = ?').bind(target, id, from).run();
  }
  await recordEvent(db, 'state.changed', current.alias, {
    account_id: id,
    from,
    to: target,
    reason: reason ?? null,
  });
  if (target === 'cooling' || target === 'dormant') {
    await enqueueRescue(db, id, target);
    // Fase 21 (M20): event webhook untuk transisi cooling/dormant.
    await enqueueWebhookEvent(
      db,
      target === 'cooling' ? 'account.cooling' : 'account.dormant',
      current.alias,
      { account_id: id, alias: current.alias, provider_slug: current.provider_slug, reason: reason ?? null },
    );
  }
  const row = await getAccount(db, id);
  if (!row) throw new AppError('INTERNAL', 'account');
  return { account: toPublicAccount(row), from, to: target };
}

/** `verified→onboarded` otomatis bila password tersegel dan kredensial lengkap. */
async function tryAutoOnboard(db: D1Database, accountId: number): Promise<void> {
  const row = await db
    .prepare(
      `SELECT id, state, password_ct, password_iv, totp_secret_ct, totp_secret_iv,
              backup_codes_ct, backup_codes_iv, access_token, refresh_token
         FROM accounts WHERE id = ?`,
    )
    .bind(accountId)
    .first<{
      id: number;
      state: string;
      password_ct: string | null;
      password_iv: string | null;
      totp_secret_ct: string | null;
      totp_secret_iv: string | null;
      backup_codes_ct: string | null;
      backup_codes_iv: string | null;
      access_token: string | null;
      refresh_token: string | null;
    }>();
  if (!row || row.state !== 'verified') return;
  const hasPassword = Boolean(row.password_ct && row.password_iv);
  const hasCredential =
    (row.totp_secret_ct !== null && row.totp_secret_iv !== null) ||
    (row.backup_codes_ct !== null && row.backup_codes_iv !== null) ||
    Boolean(row.access_token || row.refresh_token);
  if (hasPassword && hasCredential) {
    await transitionAccount(db, accountId, 'onboarded', 'kredensial_lengkap');
  }
}

/** Trigger M4: OTP pertama untuk alias akun berstatus `created` → `verified`. */
export async function noteOtpReceived(db: D1Database, alias: string): Promise<void> {
  const key = alias.trim().toLowerCase();
  if (!key) return;
  const row = await db
    .prepare(
      `SELECT id, state FROM accounts
        WHERE lower(alias) = ? OR lower(email) = ?
        ORDER BY id ASC LIMIT 1`,
    )
    .bind(key, key)
    .first<{ id: number; state: string }>();
  if (!row) return;
  if (row.state === 'created') {
    await transitionAccount(db, row.id, 'verified', 'otp_pertama');
  }
  await tryAutoOnboard(db, row.id);
}

export interface AccountWarmupPatch {
  warmup_day?: number;
  daily_quota?: number | null;
  max_concurrency?: number;
}

/** `PATCH /api/accounts/:id` — field non-lintas-state (persona, warmup, kuota, konkurensi). */
export async function updateAccount(
  db: D1Database,
  id: number,
  patch: AccountWarmupPatch,
): Promise<PublicAccount | null> {
  const current = await getAccount(db, id);
  if (!current) return null;
  const sets: string[] = [];
  const binds: Array<number | null> = [];
  if (patch.warmup_day !== undefined) {
    sets.push('warmup_day = ?');
    binds.push(patch.warmup_day);
  }
  if (patch.daily_quota !== undefined) {
    sets.push('daily_quota = ?');
    binds.push(patch.daily_quota);
  }
  if (patch.max_concurrency !== undefined) {
    sets.push('max_concurrency = ?');
    binds.push(patch.max_concurrency);
  }
  if (sets.length === 0) return toPublicAccount(current);
  await db
    .prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds, id)
    .run();
  const row = await getAccount(db, id);
  return row ? toPublicAccount(row) : null;
}

/** `POST /api/dev/reset-quota` — nol-kan `used_today` semua akun (untuk tes). */
export async function resetUsedToday(db: D1Database): Promise<number> {
  const result = await db.prepare('UPDATE accounts SET used_today = 0').run();
  return Number(result.meta.changes ?? 0);
}

const ELIGIBLE_COLUMNS = SAFE_COLUMN_LIST.map((column) => `a.${column}`).join(', ');

/**
 * `GET /api/accounts/eligible?provider=` — query kandidat PRD §20 + syarat
 * warmup Fase 5: `used_today < effective_quota` dan state warm/active.
 * Filter kuota efektif dihitung di kode karena bergantung warmup_day.
 */
export async function listEligibleAccounts(
  db: D1Database,
  providerSlug?: string | null,
): Promise<EligibleAccount[]> {
  const where: string[] = [
    "a.state IN ('warm', 'active')",
    "a.health = 'ok'",
    "a.daily_quota IS NOT NULL",
    "a.used_today < a.daily_quota",
    "(a.cooldown_until IS NULL OR a.cooldown_until < datetime('now'))",
    'a.inflight < a.max_concurrency',
    'COALESCE(a.access_token, a.refresh_token) IS NOT NULL',
  ];
  const binds: Array<string | number> = [];
  if (providerSlug) {
    where.push('a.provider_slug = ?');
    binds.push(providerSlug);
  }
  const { results } = await db
    .prepare(
      `SELECT ${ELIGIBLE_COLUMNS}, p.score AS provider_score, a.last_used AS last_used
         FROM accounts a
         JOIN providers p ON p.slug = a.provider_slug
        WHERE ${where.join(' AND ')}
        ORDER BY p.score DESC, a.used_today ASC, COALESCE(a.last_used, '') ASC`,
    )
    .bind(...binds)
    .all<AccountDbRow>();
  const rows = results ?? [];
  const out: EligibleAccount[] = [];
  for (const row of rows) {
    const quota = effectiveQuota(row.daily_quota, row.warmup_day);
    if (quota <= 0 || row.used_today >= quota) continue;
    out.push({
      ...toPublicAccount(row),
      effective_quota: quota,
      effective_concurrency: effectiveConcurrency(row.max_concurrency, row.warmup_day),
    });
  }
  return out;
}

/**
 * Cron pelacak warmup (Fase 5):
 * - `onboarded` → `warm` dan set `warmup_day = 1`;
 * - `warm` dengan `warmup_day > 7` → `active`.
 */
export async function runWarmupCron(db: D1Database): Promise<{ warmed: number; activated: number }> {
  const onboarded = await db
    .prepare("SELECT id FROM accounts WHERE state = 'onboarded' ORDER BY id ASC")
    .all<{ id: number }>();
  let warmed = 0;
  for (const row of onboarded.results ?? []) {
    await db.prepare('UPDATE accounts SET warmup_day = 1 WHERE id = ?').bind(row.id).run();
    await transitionAccount(db, row.id, 'warm', 'cron_onboarded_ke_warm');
    warmed += 1;
  }
  const overripe = await db
    .prepare("SELECT id FROM accounts WHERE state = 'warm' AND warmup_day > 7 ORDER BY id ASC")
    .all<{ id: number }>();
  let activated = 0;
  for (const row of overripe.results ?? []) {
    await transitionAccount(db, row.id, 'active', 'cron_warmup_selesai');
    activated += 1;
  }
  return { warmed, activated };
}
