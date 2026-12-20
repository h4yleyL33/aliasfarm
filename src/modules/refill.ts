/**
 * Fase 32 — auto-refill akun Abliterated.cc.
 *
 * Saat akun Abliterated yang aktif saldonya menipis (< min_balance) atau
 * jumlah akun sehat < target, Worker otomatis:
 *   1. memilih nama orang biasa yang unik di domain sehat,
 *   2. mendaftar lewat API akun Abliterated (signup + trial_claim),
 *   3. menunggu email konfirmasi (ditangkap Worker ke tabel `otps`),
 *   4. trial_confirm + polling `me` sampai trial granted,
 *   5. menambahkan akun baru ke `accounts` (state active, max_concurrency 2).
 *
 * State satu proses yang sedang berjalan disimpan di settings
 * `refill_abliterated_pending` agar aman antar-invokasi cron 15 menit.
 */
import type { Env } from '../env.js';
import { recordEvent } from '../lib/events.js';
import { getSettingBool, getSettingInt, setSetting } from '../lib/settings.js';

const PROVIDER = 'abliterated';
const PENDING_KEY = 'refill_abliterated_pending';
const API_ACCOUNT = 'https://abliterated.cc/api/account';
const API_BASE = 'https://api.abliterated.cc';

const FIRST_NAMES = [
  'dimas', 'reza', 'bima', 'ahmad', 'fajar', 'rizky', 'yoga', 'andi', 'dwi', 'arif',
  'putri', 'nabila', 'sari', 'dewi', 'intan', 'maya', 'ratna', 'fitri', 'annisa', 'wahyu',
  'agus', 'bayu', 'galih', 'hendra', 'ilham', 'joko', 'krisna', 'lutfi', 'naufal', 'okta',
  'prasetyo', 'rafi', 'satria', 'taufik', 'wahid', 'yusuf', 'zahra', 'aisyah', 'bella', 'citra',
];
const LAST_NAMES = [
  'saputra', 'pratama', 'wijaya', 'anggara', 'santoso', 'maharani', 'lestari', 'permata',
  'wulandari', 'prakoso', 'hidayat', 'ramadhan', 'kusuma', 'firmansyah', 'setiawan',
  'haryanto', 'nugroho', 'purnama', 'rahayu', 'safitri', 'utami', 'yulianto', 'wibowo',
];

interface PendingRefill {
  email: string;
  password: string;
  key: string;
  cookie: string;
  stage: 'await_email' | 'await_grant';
  created_at: number;
  last_resend_at?: number;
}

export interface AbliteratedRefillResult {
  enabled: boolean;
  action: string;
  stage?: string;
  email?: string;
  account_id?: number;
  healthy?: number;
  target?: number;
  balance_usd?: number;
  detail?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function randomInt(max: number): number {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return bytes[0] % max;
}

function mergeCookieHeader(headers: Headers, previous: string): string {
  const jar = new Map<string, string>();
  for (const part of previous.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  const maybeBag = headers as Headers & { getSetCookie?: () => string[] };
  const rawList =
    typeof maybeBag.getSetCookie === 'function'
      ? maybeBag.getSetCookie()
      : (headers.get('set-cookie') ? [headers.get('set-cookie') as string] : []);
  for (const raw of rawList) {
    const first = raw.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

async function accountCall(
  body: Record<string, unknown>,
  cookie: string,
): Promise<{ status: number; json: Record<string, unknown>; cookie: string }> {
  const res = await fetch(API_ACCOUNT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-requested-with': 'site',
      origin: 'https://abliterated.cc',
      referer: 'https://abliterated.cc/get-api-key/',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json: asRecord(parsed), cookie: mergeCookieHeader(res.headers, cookie) };
}

async function getBalance(key: string): Promise<number | null> {
  try {
    const res = await fetch(`${API_BASE}/v1/me`, { headers: { authorization: `Bearer ${key}` } });
    if (!res.ok) return null;
    const json = asRecord(await res.json());
    const balance = json.balance_usd;
    return typeof balance === 'number' && Number.isFinite(balance) ? balance : null;
  } catch {
    return null;
  }
}

async function loadPending(db: D1Database): Promise<PendingRefill | null> {
  const raw = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(PENDING_KEY)
    .first<{ value: string }>();
  if (!raw?.value) return null;
  try {
    const parsed = JSON.parse(raw.value) as PendingRefill;
    if (!parsed || typeof parsed.email !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function savePending(db: D1Database, pending: PendingRefill | null): Promise<void> {
  if (!pending) {
    await db.prepare('DELETE FROM settings WHERE key = ?').bind(PENDING_KEY).run();
    return;
  }
  await setSetting(db, PENDING_KEY, JSON.stringify(pending));
}

async function pickDomain(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT domain FROM domains WHERE health = 'ok' ORDER BY CASE role WHEN 'primary' THEN 0 ELSE 1 END, domain ASC LIMIT 1",
  ).first<{ domain: string }>();
  if (row?.domain) return row.domain;
  try {
    const parsed = JSON.parse(env.MAIL_DOMAINS) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') return parsed[0];
  } catch {
    // abaikan
  }
  return null;
}

async function generateEmail(db: D1Database, domain: string): Promise<string | null> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const first = FIRST_NAMES[randomInt(FIRST_NAMES.length)];
    const last = LAST_NAMES[randomInt(LAST_NAMES.length)];
    const email = `${first}.${last}@${domain}`;
    const exists = await db
      .prepare('SELECT 1 AS x FROM aliases WHERE alias = ? UNION SELECT 1 FROM accounts WHERE alias = ? OR email = ? LIMIT 1')
      .bind(email, email, email)
      .first<{ x: number }>();
    if (!exists) return email;
  }
  return null;
}

async function activateAccount(
  db: D1Database,
  email: string,
  key: string,
  balance: number | null,
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO accounts
         (alias, provider_slug, email, access_token, state, health, warmup_day,
          daily_quota, max_concurrency, credit_balance)
       VALUES (?, ?, ?, ?, 'active', 'ok', 8, 1000000, 2, 0)`,
    )
    .bind(email, PROVIDER, email, key)
    .run();
  await db.prepare("UPDATE aliases SET provider_slug = ? WHERE alias = ?").bind(PROVIDER, email).run();
  const id = Number(result.meta.last_row_id ?? 0);
  await recordEvent(db, 'refill.abliterated.created', email, {
    account_id: id,
    balance_usd: balance,
  });
  return id;
}

async function confirmFromMailbox(db: D1Database, pending: PendingRefill): Promise<PendingRefill> {
  const rows = await db
    .prepare(
      "SELECT raw FROM otps WHERE alias = ? AND raw LIKE '%get-api-key/?trial=%' ORDER BY rowid DESC LIMIT 5",
    )
    .bind(pending.email)
    .all<{ raw: string }>();
  let token: string | null = null;
  for (const row of rows.results ?? []) {
    const match = /get-api-key\/?\?trial=([a-zA-Z0-9]+)/.exec(row.raw ?? '');
    if (match?.[1]) {
      token = match[1];
      break;
    }
  }
  if (!token) {
    const now = Date.now();
    if (!pending.last_resend_at || now - pending.last_resend_at > 5 * 60 * 1000) {
      // Tandai percobaan walau gagal agar rate limit tidak dipanggil berulang.
      pending.last_resend_at = now;
      const resend = await accountCall({ do: 'trial_resend' }, pending.cookie);
      if (resend.json.ok) {
        pending.cookie = resend.cookie;
        await recordEvent(db, 'refill.abliterated.resend', pending.email, { status: resend.status });
      } else {
        await recordEvent(db, 'refill.abliterated.resend_failed', pending.email, {
          status: resend.status,
          error: typeof resend.json.error === 'string' ? resend.json.error : null,
        });
      }
    }
    return pending;
  }
  const confirmed = await accountCall({ do: 'trial_confirm', t: token }, pending.cookie);
  pending.cookie = confirmed.cookie;
  if (confirmed.json.ok) {
    pending.stage = 'await_grant';
    await recordEvent(db, 'refill.abliterated.confirmed', pending.email, { status: confirmed.status });
  } else {
    await recordEvent(db, 'refill.abliterated.confirm_failed', pending.email, {
      status: confirmed.status,
      error: typeof confirmed.json.error === 'string' ? confirmed.json.error : null,
    });
  }
  return pending;
}

async function checkGranted(
  db: D1Database,
  pending: PendingRefill,
): Promise<{ pending: PendingRefill | null; accountId?: number; balance: number | null }> {
  const me = await accountCall({ do: 'me' }, pending.cookie);
  pending.cookie = me.cookie;
  const balance = typeof me.json.balance_usd === 'number' ? me.json.balance_usd : null;
  const state = typeof me.json.trial_state === 'string' ? me.json.trial_state : '';
  if (me.json.ok && (state === 'granted' || (balance !== null && balance > 0))) {
    const accountId = await activateAccount(db, pending.email, pending.key, balance);
    await savePending(db, null);
    return { pending: null, accountId, balance };
  }
  return { pending, balance };
}

async function startSignup(env: Env, domain: string): Promise<AbliteratedRefillResult> {
  const db = env.DB;
  const email = await generateEmail(db, domain);
  if (!email) return { enabled: true, action: 'error', detail: 'no_unique_email' };
  const password = `Ab!${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}9z`;
  await db
    .prepare("INSERT INTO aliases (alias, domain, provider_slug, status) VALUES (?, ?, NULL, 'active')")
    .bind(email, domain)
    .run();
  const signup = await accountCall({ do: 'signup', email, password }, '');
  const key = typeof signup.json.key === 'string' ? signup.json.key : '';
  if (!signup.json.ok || !key) {
    await db.prepare('DELETE FROM aliases WHERE alias = ?').bind(email).run();
    await recordEvent(db, 'refill.abliterated.signup_failed', email, {
      status: signup.status,
      error: typeof signup.json.error === 'string' ? signup.json.error : null,
    });
    return { enabled: true, action: 'signup_failed', email, detail: String(signup.json.error ?? signup.status) };
  }
  let cookie = signup.cookie;
  let state = typeof signup.json.trial_state === 'string' ? signup.json.trial_state : 'claim';
  let balance = typeof signup.json.balance_usd === 'number' ? signup.json.balance_usd : null;
  if (state === 'claim') {
    const claim = await accountCall({ do: 'trial_claim' }, cookie);
    cookie = claim.cookie;
    state = typeof claim.json.trial_state === 'string' ? claim.json.trial_state : state;
    if (typeof claim.json.balance_usd === 'number') balance = claim.json.balance_usd;
  }
  if (state === 'denied') {
    await db.prepare('DELETE FROM aliases WHERE alias = ?').bind(email).run();
    await recordEvent(db, 'refill.abliterated.denied', email, { status: signup.status });
    return { enabled: true, action: 'trial_denied', email };
  }
  const pending: PendingRefill = {
    email,
    password,
    key,
    cookie,
    stage: state === 'queued' ? 'await_grant' : 'await_email',
    created_at: Date.now(),
  };
  if (state === 'granted' || (balance !== null && balance > 0)) {
    pending.stage = 'await_grant';
    await savePending(db, pending);
    const granted = await checkGranted(db, pending);
    return {
      enabled: true,
      action: granted.accountId ? 'created' : 'awaiting_grant',
      email,
      account_id: granted.accountId,
      balance_usd: granted.balance ?? balance ?? undefined,
    };
  }
  await savePending(db, pending);
  await recordEvent(db, 'refill.abliterated.signup', email, { trial_state: state });
  return { enabled: true, action: 'awaiting_email', stage: pending.stage, email };
}

export async function runAbliteratedRefill(
  env: Env,
  options: { force?: boolean } = {},
): Promise<AbliteratedRefillResult> {
  const db = env.DB;
  const enabled = await getSettingBool(db, 'refill_abliterated_enabled', false);
  if (!enabled && !options.force) return { enabled: false, action: 'disabled' };
  const provider = await db.prepare('SELECT 1 AS x FROM providers WHERE slug = ?').bind(PROVIDER).first<{ x: number }>();
  if (!provider) return { enabled, action: 'provider_missing' };

  let pending = await loadPending(db);
  if (pending) {
    if (pending.stage === 'await_email') {
      pending = await confirmFromMailbox(db, pending);
      if (pending.stage === 'await_email') {
        await savePending(db, pending);
        return { enabled, action: 'awaiting_email', stage: pending.stage, email: pending.email };
      }
    }
    const granted = await checkGranted(db, pending);
    await savePending(db, granted.pending);
    return {
      enabled,
      action: granted.accountId ? 'created' : 'awaiting_grant',
      stage: granted.pending?.stage,
      email: pending.email,
      account_id: granted.accountId,
      balance_usd: granted.balance ?? undefined,
    };
  }

  const target = Math.max(1, await getSettingInt(db, 'refill_abliterated_target', 2));
  const minBalanceRaw = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('refill_abliterated_min_balance')
    .first<{ value: string }>();
  const parsedMin = minBalanceRaw?.value ? Number(minBalanceRaw.value) : Number.NaN;
  const minBalance = Number.isFinite(parsedMin) ? parsedMin : 0.05;
  const accounts = await db
    .prepare(
      `SELECT id, access_token FROM accounts
        WHERE provider_slug = ? AND state IN ('warm', 'active', 'onboarded')
          AND COALESCE(access_token, refresh_token) IS NOT NULL
        ORDER BY id ASC`,
    )
    .bind(PROVIDER)
    .all<{ id: number; access_token: string | null }>();
  let healthy = 0;
  for (const row of accounts.results ?? []) {
    const balance = row.access_token ? await getBalance(row.access_token) : null;
    if (balance !== null && balance >= minBalance) {
      healthy += 1;
      await db.prepare('UPDATE accounts SET credit_balance = ? WHERE id = ?').bind(Math.round(balance * 100), row.id).run();
    }
  }
  if (healthy >= target) return { enabled, action: 'enough', healthy, target };
  const domain = await pickDomain(env);
  if (!domain) return { enabled, action: 'no_domain', healthy, target };
  const started = await startSignup(env, domain);
  return { ...started, healthy, target };
}
