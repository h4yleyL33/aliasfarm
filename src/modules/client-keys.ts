/**
 * M14 (Fase 11) — client key & pagar.
 *
 * - Kunci klien dibangkitkan sekali: `af_` + base32(32 byte acak).
 * - `scopes` = subset tak kosong dari `chat|models`.
 * - `model_allow` = daftar alias model_map atau `["*"]` (wildcard).
 * - `daily_cap` 1..100000; token bucket disimpan di kolom `tokens` + `refilled_at`:
 *   token awal = min(daily_cap, 5), refill daily_cap/86400 per detik.
 * - Token habis → 429 BUDGET dengan `Retry-After` detik sampai token berikutnya.
 * - GET tidak pernah mengembalikan nilai kunci penuh; hanya `key_masked` (6 akhir).
 * - Semua perbandingan token lewat `timingSafeEqual` tanpa `break`.
 */
import { AppError } from '../lib/errors.js';
import { base32Encode } from '../lib/crypto.js';
import { timingSafeEqual } from '../lib/secure.js';

export const CLIENT_SCOPES = ['chat', 'models'] as const;
export type ClientScope = (typeof CLIENT_SCOPES)[number];

export interface ClientKeyRow {
  key: string;
  label: string;
  scopes: string;
  model_allow: string;
  daily_cap: number;
  used_today: number;
  revoked: number;
  tokens: number;
  refilled_at: string | null;
}

export interface PublicClientKey {
  label: string;
  key_masked: string;
  scopes: string[];
  model_allow: string[];
  daily_cap: number;
  used_today: number;
  revoked: boolean;
  tokens: number;
  refilled_at: string | null;
}

const CLIENT_KEY_COLUMNS =
  'key, label, scopes, model_allow, daily_cap, used_today, revoked, tokens, refilled_at';

export function generateClientKey(): string {
  return `af_${base32Encode(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** Bentuk tersamar: hanya 6 karakter terakhir yang terlihat. */
export function maskClientKey(key: string): string {
  return `af_...${key.slice(-6)}`;
}

export function parseScopes(row: Pick<ClientKeyRow, 'scopes'>): string[] {
  try {
    const parsed = JSON.parse(row.scopes) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function parseModelAllow(row: Pick<ClientKeyRow, 'model_allow'>): string[] {
  try {
    const parsed = JSON.parse(row.model_allow) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function keyHasScope(row: Pick<ClientKeyRow, 'scopes'>, scope: ClientScope): boolean {
  return parseScopes(row).includes(scope);
}

/** `["*"]` = semua alias; selain itu harus terdaftar persis. */
export function keyAllowsModel(row: Pick<ClientKeyRow, 'model_allow'>, alias: string): boolean {
  const allow = parseModelAllow(row);
  return allow.includes('*') || allow.includes(alias);
}

export function toPublicClientKey(row: ClientKeyRow): PublicClientKey {
  return {
    label: row.label,
    key_masked: maskClientKey(row.key),
    scopes: parseScopes(row),
    model_allow: parseModelAllow(row),
    daily_cap: row.daily_cap,
    used_today: row.used_today,
    revoked: row.revoked === 1,
    tokens: row.tokens,
    refilled_at: row.refilled_at,
  };
}

// ---------- validasi input ----------

function invalid(field: string): never {
  throw new AppError('VALIDATION', { field });
}

/** Array scopes: minimal satu, hanya `chat`/`models`, dedupe urutan input. */
export function normalizeScopes(input: unknown): ClientScope[] {
  if (!Array.isArray(input) || input.length === 0) invalid('scopes');
  const out: ClientScope[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || !(CLIENT_SCOPES as readonly string[]).includes(item)) {
      invalid('scopes');
    }
    if (!out.includes(item as ClientScope)) out.push(item as ClientScope);
  }
  if (out.length === 0) invalid('scopes');
  return out;
}

/**
 * Array alias atau `["*"]`. Setiap alias non-wildcard harus ada di model_map;
 * alias tak dikenal → 422 VALIDATION field `model_allow`.
 */
export async function normalizeModelAllow(db: D1Database, input: unknown): Promise<string[]> {
  if (!Array.isArray(input)) invalid('model_allow');
  const raw: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') invalid('model_allow');
    const trimmed = item.trim();
    if (!trimmed) invalid('model_allow');
    if (!raw.includes(trimmed)) raw.push(trimmed);
  }
  if (raw.includes('*') && raw.length > 1) invalid('model_allow');
  for (const alias of raw) {
    if (alias === '*') continue;
    const row = await db.prepare('SELECT alias FROM model_map WHERE alias = ?').bind(alias).first<{ alias: string }>();
    if (!row) invalid('model_allow');
  }
  return raw;
}

// ---------- CRUD ----------

export interface CreateClientKeyInput {
  label: string;
  scopes: ClientScope[];
  model_allow: string[];
  daily_cap: number;
}

export interface CreatedClientKey extends PublicClientKey {
  key: string;
}

export async function createClientKey(
  db: D1Database,
  input: CreateClientKeyInput,
): Promise<CreatedClientKey> {
  const key = generateClientKey();
  const tokens = Math.min(input.daily_cap, 5);
  await db
    .prepare(
      `INSERT INTO client_keys
         (key, label, scopes, model_allow, daily_cap, used_today, revoked, tokens, refilled_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, datetime('now'))`,
    )
    .bind(
      key,
      input.label,
      JSON.stringify(input.scopes),
      JSON.stringify(input.model_allow),
      input.daily_cap,
      tokens,
    )
    .run();
  const row = await db
    .prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys WHERE key = ?`)
    .bind(key)
    .first<ClientKeyRow>();
  if (!row) throw new AppError('INTERNAL', 'client_keys');
  return { key, ...toPublicClientKey(row) };
}

export async function listClientKeys(db: D1Database): Promise<PublicClientKey[]> {
  const { results } = await db
    .prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys ORDER BY label ASC, key ASC`)
    .all<ClientKeyRow>();
  return (results ?? []).map(toPublicClientKey);
}

/**
 * Cari kunci berdasarkan token (waktu-konstan). Kunci yang sudah revoked
 * diperlakukan tidak ada → 401 di gateway. Tidak ada `break` pada loop.
 */
export async function findClientKeyByToken(
  db: D1Database,
  token: string,
): Promise<ClientKeyRow | null> {
  if (!token) return null;
  const { results } = await db.prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys`).all<ClientKeyRow>();
  const rows = results ?? [];
  let matched: ClientKeyRow | null = null;
  for (const row of rows) {
    if (await timingSafeEqual(token, row.key)) matched = row;
  }
  if (!matched) return null;
  if (matched.revoked === 1) return null;
  return matched;
}

/** Hapus lunak: `revoked=1`, berlaku instan. Menerima nilai penuh atau tersamar. */
export async function revokeClientKey(db: D1Database, keyParam: string): Promise<PublicClientKey | null> {
  const param = keyParam.trim();
  if (!param) return null;
  const byKey = await db
    .prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys WHERE key = ?`)
    .bind(param)
    .first<ClientKeyRow>();
  let row: ClientKeyRow | null = byKey ?? null;
  if (!row) {
    const { results } = await db.prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys`).all<ClientKeyRow>();
    for (const candidate of results ?? []) {
      if (maskClientKey(candidate.key) === param) row = candidate;
    }
  }
  if (!row) return null;
  await db.prepare('UPDATE client_keys SET revoked = 1 WHERE key = ?').bind(row.key).run();
  const updated = await db
    .prepare(`SELECT ${CLIENT_KEY_COLUMNS} FROM client_keys WHERE key = ?`)
    .bind(row.key)
    .first<ClientKeyRow>();
  return updated ? toPublicClientKey(updated) : null;
}

// ---------- token bucket ----------

function formatUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function parseUtc(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) ? ms : null;
}

export interface BucketResult {
  ok: boolean;
  tokens: number;
  retryAfter: number;
}

/**
 * Coba ambil satu token untuk request. Refill dihitung dari selisih waktu
 * `refilled_at`; keadaan tokens/refilled_at selalu dipersist.
 *
 * - sukses: tokens -= 1, used_today += 1, refilled_at = sekarang.
 * - gagal: 429 BUDGET di pemanggil; `retryAfter` = detik sampai token >= 1.
 */
export async function consumeClientKeyToken(
  db: D1Database,
  row: ClientKeyRow,
  nowMs = Date.now(),
): Promise<BucketResult> {
  const cap = row.daily_cap;
  const rate = cap / 86400;
  const lastRefill = parseUtc(row.refilled_at);
  const elapsed = lastRefill === null ? 0 : Math.max(0, (nowMs - lastRefill) / 1000);
  const raw = Math.min(cap, Math.max(0, row.tokens) + elapsed * rate);
  // Kolom `tokens` selalu bilangan bulat (floor). Sisa pecahan tidak disimpan
  // sebagai angka desimal, melainkan digeser ke `refilled_at` (waktu mulai
  // token yang sedang berjalan), sehingga tidak ada drift lama.
  const whole = Math.floor(raw);
  const keepFraction = (remaining: number): string => {
    const frac = remaining - Math.floor(remaining);
    const adjustedMs = nowMs - (frac / rate) * 1000;
    return formatUtc(adjustedMs);
  };
  if (whole < 1) {
    await db
      .prepare('UPDATE client_keys SET tokens = ?, refilled_at = ? WHERE key = ?')
      .bind(0, keepFraction(raw), row.key)
      .run();
    const retryAfter = Math.max(1, Math.ceil((1 - raw) / rate));
    return { ok: false, tokens: 0, retryAfter };
  }
  const nextRaw = raw - 1;
  const next = Math.floor(nextRaw);
  await db
    .prepare(
      'UPDATE client_keys SET tokens = ?, refilled_at = ?, used_today = used_today + 1 WHERE key = ?',
    )
    .bind(next, keepFraction(nextRaw), row.key)
    .run();
  return { ok: true, tokens: next, retryAfter: 0 };
}

/** Cron 00:00 UTC — kembalikan tokens ke min(daily_cap, 5), nol-kan used_today. */
export async function resetClientKeyTokens(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE client_keys
          SET tokens = MIN(daily_cap, 5),
              refilled_at = datetime('now'),
              used_today = 0`,
    )
    .run();
  return Number(result.meta.changes ?? 0);
}
