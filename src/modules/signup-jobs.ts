/**
 * Fase 34: antrean pendaftaran akun TokenRouter otomatis dari dashboard.
 *
 * Worker hanya membuat job (alias baru + password tersegel) dan menyimpan
 * hasilnya. Signup TokenRouter butuh browser asli (Turnstile), jadi agen lokal
 * `scripts/signup-agent.mjs` mengklaim job lewat API admin, menjalankan alur
 * signup + OTP + pembuatan API key, lalu melapor kembali. Saat sukses Worker
 * membuat baris `accounts` yang langsung eligible (`warm`, `health=ok`,
 * `warmup_day=8`, `daily_quota=1000000`, `max_concurrency=1`).
 */
import type { Env } from '../env.js';
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { generatePassword } from '../lib/crypto.js';
import { sealSecret, unsealSecret } from '../lib/vault.js';
import { createAlias } from './aliases.js';
import { createAccount } from './accounts.js';

export const SIGNUP_PROVIDER = 'tokenrouter';
export const SIGNUP_BATCH_MAX = 10;
export const SIGNUP_JOBS_LIST_DEFAULT = 20;
export const SIGNUP_JOBS_LIST_MAX = 100;
export const SIGNUP_STAGES = [
  'menunggu',
  'memulai',
  'kirim_kode',
  'tunggu_otp',
  'verifikasi',
  'buat_api_key',
  'selesai',
  'gagal',
] as const;
export type SignupStage = (typeof SIGNUP_STAGES)[number];

export const SIGNUP_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
export type SignupStatus = (typeof SIGNUP_STATUSES)[number];

interface SignupJobRow {
  id: number;
  provider_slug: string;
  alias: string;
  password_ct: string;
  password_iv: string;
  key_version: number;
  status: SignupStatus;
  stage: string;
  error: string | null;
  account_id: number | null;
  attempts: number;
  user_id: string | null;
  token_id: string | null;
  verify_status: number | null;
  claimed_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicSignupJob {
  id: number;
  provider_slug: string;
  alias: string;
  status: SignupStatus;
  stage: string;
  error: string | null;
  account_id: number | null;
  attempts: number;
  user_id: string | null;
  token_id: string | null;
  verify_status: number | null;
  claimed_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ClaimedSignupJob {
  id: number;
  provider_slug: string;
  alias: string;
  password: string;
  attempts: number;
}

export interface CompleteSignupInput {
  ok: boolean;
  key?: string;
  error?: string;
  user_id?: string | null;
  token_id?: string | null;
  verify_status?: number | null;
}

const PUBLIC_COLUMNS = `id, provider_slug, alias, status, stage, error, account_id,
  attempts, user_id, token_id, verify_status, claimed_at, finished_at,
  created_at, updated_at`;

function toPublicJob(row: SignupJobRow): PublicSignupJob {
  return {
    id: row.id,
    provider_slug: row.provider_slug,
    alias: row.alias,
    status: row.status,
    stage: row.stage,
    error: row.error,
    account_id: row.account_id,
    attempts: row.attempts,
    user_id: row.user_id,
    token_id: row.token_id,
    verify_status: row.verify_status,
    claimed_at: row.claimed_at,
    finished_at: row.finished_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getJobRow(db: D1Database, id: number): Promise<SignupJobRow | null> {
  return (
    (await db
      .prepare(`SELECT ${PUBLIC_COLUMNS}, password_ct, password_iv, key_version FROM signup_jobs WHERE id = ?`)
      .bind(id)
      .first<SignupJobRow>()) ?? null
  );
}

async function getPublicJob(db: D1Database, id: number): Promise<PublicSignupJob> {
  const row = await db
    .prepare(`SELECT ${PUBLIC_COLUMNS} FROM signup_jobs WHERE id = ?`)
    .bind(id)
    .first<SignupJobRow>();
  if (!row) throw new AppError('NOT_FOUND');
  return toPublicJob(row);
}

export async function listSignupJobs(db: D1Database, limit = SIGNUP_JOBS_LIST_DEFAULT): Promise<PublicSignupJob[]> {
  const capped = Math.min(Math.max(limit, 1), SIGNUP_JOBS_LIST_MAX);
  const { results } = await db
    .prepare(`SELECT ${PUBLIC_COLUMNS} FROM signup_jobs ORDER BY id DESC LIMIT ?`)
    .bind(capped)
    .all<SignupJobRow>();
  return (results ?? []).map(toPublicJob);
}

/**
 * Buat `count` job baru: setiap job mendapat alias sehat unik dari pool domain
 * dan password acak yang disegel di vault. Alias + job ditulis berurutan; bila
 * pembuatan salah satu gagal, job yang sudah dibuat tetap mengantre.
 */
export async function createSignupJobs(env: Env, count: number): Promise<PublicSignupJob[]> {
  if (!Number.isInteger(count) || count < 1 || count > SIGNUP_BATCH_MAX) {
    throw new AppError('VALIDATION', { field: 'count' });
  }
  const created: PublicSignupJob[] = [];
  for (let i = 0; i < count; i += 1) {
    const alias = await createAlias(env.DB, { provider: SIGNUP_PROVIDER, human: true });
    const password = generatePassword();
    const sealed = await sealSecret(env, password);
    const result = await env.DB.prepare(
      `INSERT INTO signup_jobs
         (provider_slug, alias, password_ct, password_iv, key_version, status, stage)
       VALUES (?, ?, ?, ?, ?, 'queued', 'menunggu')`,
    )
      .bind(SIGNUP_PROVIDER, alias.alias, sealed.sealed.ct, sealed.sealed.iv, sealed.keyVersion)
      .run();
    const id = Number(result.meta.last_row_id ?? 0);
    await recordEvent(env.DB, 'signup.queued', alias.alias, { job_id: id, provider: SIGNUP_PROVIDER });
    created.push(await getPublicJob(env.DB, id));
  }
  return created;
}

/**
 * Klaim satu job untuk agen lokal. Job `queued` diprioritaskan; job `running`
 * yang macet > 10 menit (agen mati di tengah jalan) boleh diklaim ulang.
 */
export async function claimSignupJob(env: Env): Promise<ClaimedSignupJob | null> {
  for (let tries = 0; tries < 5; tries += 1) {
    const candidate = await env.DB.prepare(
      `SELECT id FROM signup_jobs
        WHERE provider_slug = ?
          AND (status = 'queued'
               OR (status = 'running' AND claimed_at < datetime('now', '-10 minutes')))
        ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, id ASC
        LIMIT 1`,
    )
      .bind(SIGNUP_PROVIDER)
      .first<{ id: number }>();
    if (!candidate) return null;

    const updated = await env.DB.prepare(
      `UPDATE signup_jobs
          SET status = 'running', stage = 'memulai', error = NULL,
              claimed_at = datetime('now'), updated_at = datetime('now'),
              attempts = attempts + 1
        WHERE id = ?
          AND (status = 'queued'
               OR (status = 'running' AND claimed_at < datetime('now', '-10 minutes')))`,
    )
      .bind(candidate.id)
      .run();
    if (Number(updated.meta.changes ?? 0) === 0) continue;

    const row = await getJobRow(env.DB, candidate.id);
    if (!row) return null;
    const password = await unsealSecret(env, { ct: row.password_ct, iv: row.password_iv }, row.key_version);
    await recordEvent(env.DB, 'signup.claimed', row.alias, {
      job_id: row.id,
      attempt: row.attempts,
    });
    return {
      id: row.id,
      provider_slug: row.provider_slug,
      alias: row.alias,
      password,
      attempts: row.attempts,
    };
  }
  return null;
}

export async function updateSignupJobProgress(
  env: Env,
  id: number,
  stage: string,
): Promise<PublicSignupJob> {
  if (!(SIGNUP_STAGES as readonly string[]).includes(stage)) {
    throw new AppError('VALIDATION', { field: 'stage' });
  }
  const row = await getJobRow(env.DB, id);
  if (!row) throw new AppError('NOT_FOUND');
  if (row.status === 'running') {
    await env.DB.prepare(
      `UPDATE signup_jobs
          SET stage = ?, updated_at = datetime('now')
        WHERE id = ? AND status = 'running'`,
    )
      .bind(stage, id)
      .run();
  }
  return getPublicJob(env.DB, id);
}

function normalizeErrorText(value: string | undefined): string {
  const text = (value ?? '').trim();
  return (text.length > 0 ? text : 'signup gagal').slice(0, 500);
}

/**
 * Laporan akhir agen. Sukses: buat akun baru di pool (idempoten untuk job yang
 * sudah `done`). Gagal: simpan pesan error agar bisa di-retry dari dashboard.
 */
export async function completeSignupJob(
  env: Env,
  id: number,
  input: CompleteSignupInput,
): Promise<PublicSignupJob> {
  const job = await getJobRow(env.DB, id);
  if (!job) throw new AppError('NOT_FOUND');
  if (job.status === 'done') return toPublicJob(job);

  if (!input.ok) {
    const error = normalizeErrorText(input.error);
    await env.DB.prepare(
      `UPDATE signup_jobs
          SET status = 'failed', stage = 'gagal', error = ?,
              finished_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? AND status <> 'done'`,
    )
      .bind(error, id)
      .run();
    await recordEvent(env.DB, 'signup.failed', job.alias, { job_id: id, error });
    return getPublicJob(env.DB, id);
  }

  const key = (input.key ?? '').trim();
  if (!key.startsWith('sk-') || key.length < 10 || key.length > 300) {
    throw new AppError('VALIDATION', { field: 'key' });
  }

  const password = await unsealSecret(env, { ct: job.password_ct, iv: job.password_iv }, job.key_version);
  const existing = await env.DB.prepare('SELECT id FROM accounts WHERE alias = ?')
    .bind(job.alias)
    .first<{ id: number }>();

  let accountId: number;
  if (existing) {
    accountId = existing.id;
    await env.DB.prepare(
      `UPDATE accounts
          SET provider_slug = ?, access_token = ?,
              token_expires_at = datetime('now', '+30 days'),
              state = 'warm', health = 'ok', warmup_day = 8,
              daily_quota = 1000000, max_concurrency = 1,
              cooldown_until = NULL, fail_count = 0
        WHERE id = ?`,
    )
      .bind(SIGNUP_PROVIDER, key, accountId)
      .run();
  } else {
    const { account } = await createAccount(env, {
      alias: job.alias,
      provider_slug: SIGNUP_PROVIDER,
      email: job.alias,
      state: 'warm',
      health: 'ok',
      warmup_day: 8,
      daily_quota: 1000000,
      max_concurrency: 1,
      password_plain: password,
    });
    accountId = account.id;
    await env.DB.prepare(
      `UPDATE accounts
          SET access_token = ?, token_expires_at = datetime('now', '+30 days')
        WHERE id = ?`,
    )
      .bind(key, accountId)
      .run();
  }

  await env.DB.prepare(
    `UPDATE signup_jobs
        SET status = 'done', stage = 'selesai', error = NULL, account_id = ?,
            user_id = ?, token_id = ?, verify_status = ?,
            finished_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?`,
  )
    .bind(accountId, input.user_id ?? null, input.token_id ?? null, input.verify_status ?? null, id)
    .run();
  await recordEvent(env.DB, 'signup.completed', job.alias, {
    job_id: id,
    account_id: accountId,
    verify_status: input.verify_status ?? null,
  });
  return getPublicJob(env.DB, id);
}

export async function retrySignupJob(env: Env, id: number): Promise<PublicSignupJob> {
  const job = await getJobRow(env.DB, id);
  if (!job) throw new AppError('NOT_FOUND');
  if (job.status !== 'failed') throw new AppError('CONFLICT', { field: 'status' });
  await env.DB.prepare(
    `UPDATE signup_jobs
        SET status = 'queued', stage = 'menunggu', error = NULL,
            claimed_at = NULL, finished_at = NULL, updated_at = datetime('now')
      WHERE id = ? AND status = 'failed'`,
  )
    .bind(id)
    .run();
  await recordEvent(env.DB, 'signup.retried', job.alias, { job_id: id });
  return getPublicJob(env.DB, id);
}
