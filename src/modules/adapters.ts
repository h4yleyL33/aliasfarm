/**
 * M12 (Fase 6) — adapters: konfigurasi HTTP ke upstream per provider.
 *
 * Aturan validasi (SPEC Fase 6):
 * - base_url wajib https; http hanya boleh untuk loopback (localhost, 127.0.0.1, ::1)
 * - auth_style enum bearer|header|query|none
 * - auth_name wajib bila auth_style header/query
 * - extra_headers harus JSON objek valid berisi string, maksimal 20 pasangan
 * - timeout_ms 1000..300000
 * - enabled=1 hanya boleh bila last_test_status 2xx (selain itu 409 NEED_TEST)
 * - POST /test selalu boleh, termasuk saat adapter disabled
 */
import { AppError } from '../lib/errors.js';
import { assertProviderExists } from './providers.js';

export const AUTH_STYLES = ['bearer', 'header', 'query', 'none'] as const;
export type AuthStyle = (typeof AUTH_STYLES)[number];

export const MAX_EXTRA_HEADERS = 20;

export interface AdapterDbRow {
  provider_slug: string;
  base_url: string | null;
  auth_style: string;
  auth_name: string | null;
  extra_headers: string | null;
  extra_body: string | null;
  stream_style: string | null;
  timeout_ms: number;
  enabled: number;
  notes: string | null;
  last_test_at: string | null;
  last_test_status: number | null;
}

export interface PublicAdapter {
  provider_slug: string;
  base_url: string | null;
  auth_style: string;
  auth_name: string | null;
  extra_headers: Record<string, string> | null;
  extra_body: Record<string, unknown> | null;
  stream_style: string | null;
  timeout_ms: number;
  enabled: boolean;
  notes: string | null;
  last_test_at: string | null;
  last_test_status: number | null;
}

export interface CreateAdapterInput {
  provider_slug: string;
  base_url: string;
  auth_style: AuthStyle;
  auth_name: string | null;
  extra_headers: string | null;
  extra_body: string | null;
  stream_style: string | null;
  timeout_ms: number;
  enabled: boolean;
  notes: string | null;
}

export interface AdapterPatch {
  base_url?: string;
  auth_style?: AuthStyle;
  auth_name?: string | null;
  extra_headers?: string | null;
  extra_body?: string | null;
  stream_style?: string | null;
  timeout_ms?: number;
  enabled?: boolean;
  notes?: string | null;
}

const COLUMNS = `provider_slug, base_url, auth_style, auth_name, extra_headers,
  extra_body, stream_style, timeout_ms, enabled, notes, last_test_at, last_test_status`;

const PATCHABLE = [
  'base_url',
  'auth_style',
  'auth_name',
  'extra_headers',
  'extra_body',
  'stream_style',
  'timeout_ms',
  'enabled',
  'notes',
] as const;

/** Loopback diperbolehkan pakai http untuk kebutuhan smoke/mock lokal. */
export function isAllowedBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** Validasi string JSON extra_headers: objek berisi string, maks 20 pasangan. */
export function parseExtraHeaders(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION', { field: 'extra_headers' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION', { field: 'extra_headers' });
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_EXTRA_HEADERS) {
    throw new AppError('VALIDATION', { field: 'extra_headers' });
  }
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.length === 0 || typeof value !== 'string') {
      throw new AppError('VALIDATION', { field: 'extra_headers' });
    }
    out[key] = value;
  }
  return out;
}

function decodeExtraHeaders(raw: string | null): Record<string, string> | null {
  if (raw === null) return null;
  try {
    return parseExtraHeaders(raw);
  } catch {
    return null;
  }
}

export function encodeExtraHeaders(value: Record<string, string> | null): string | null {
  if (value === null) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_EXTRA_HEADERS) {
    throw new AppError('VALIDATION', { field: 'extra_headers' });
  }
  for (const [key, val] of entries) {
    if (key.length === 0 || typeof val !== 'string') {
      throw new AppError('VALIDATION', { field: 'extra_headers' });
    }
  }
  return JSON.stringify(value);
}

/** Validasi string JSON extra_body: objek JSON, maks 40 key, maks 4000 byte. */
export function parseExtraBody(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION', { field: 'extra_body' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION', { field: 'extra_body' });
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > 40 || raw.length > 4000) {
    throw new AppError('VALIDATION', { field: 'extra_body' });
  }
  return parsed as Record<string, unknown>;
}

function decodeExtraBody(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    return parseExtraBody(raw);
  } catch {
    return null;
  }
}

export function encodeExtraBody(value: Record<string, unknown>): string {
  const raw = JSON.stringify(value);
  parseExtraBody(raw);
  return raw;
}

export function toPublicAdapter(row: AdapterDbRow): PublicAdapter {
  return {
    provider_slug: row.provider_slug,
    base_url: row.base_url,
    auth_style: row.auth_style,
    auth_name: row.auth_name,
    extra_headers: decodeExtraHeaders(row.extra_headers),
    extra_body: decodeExtraBody(row.extra_body),
    stream_style: row.stream_style,
    timeout_ms: row.timeout_ms,
    enabled: row.enabled === 1,
    notes: row.notes,
    last_test_at: row.last_test_at,
    last_test_status: row.last_test_status,
  };
}

export async function listAdapters(db: D1Database): Promise<AdapterDbRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM adapters ORDER BY provider_slug ASC`)
    .all<AdapterDbRow>();
  return results ?? [];
}

export async function getAdapter(db: D1Database, slug: string): Promise<AdapterDbRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM adapters WHERE provider_slug = ?`)
    .bind(slug)
    .first<AdapterDbRow>();
  return row ?? null;
}

function isUniqueSlug(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed: adapters.provider_slug');
}

export async function createAdapter(
  db: D1Database,
  input: CreateAdapterInput,
): Promise<PublicAdapter> {
  await assertProviderExists(db, input.provider_slug);
  if (input.enabled) {
    // Adapter baru belum punya hasil tes: tidak mungkin last_test_status 2xx.
    throw new AppError('NEED_TEST');
  }
  try {
    await db
      .prepare(
        `INSERT INTO adapters
           (provider_slug, base_url, auth_style, auth_name, extra_headers, extra_body,
            stream_style, timeout_ms, enabled, notes, last_test_at, last_test_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .bind(
        input.provider_slug,
        input.base_url,
        input.auth_style,
        input.auth_name,
        input.extra_headers,
        input.extra_body,
        input.stream_style,
        input.timeout_ms,
        input.enabled ? 1 : 0,
        input.notes,
      )
      .run();
  } catch (error) {
    if (isUniqueSlug(error)) throw new AppError('CONFLICT', { field: 'provider_slug' });
    throw error;
  }
  const row = await getAdapter(db, input.provider_slug);
  if (!row) throw new AppError('INTERNAL', 'adapter');
  return toPublicAdapter(row);
}

export async function updateAdapter(
  db: D1Database,
  slug: string,
  patch: AdapterPatch,
): Promise<PublicAdapter | null> {
  const existing = await getAdapter(db, slug);
  if (!existing) return null;

  // Validasi kombinasi akhir auth_style + auth_name setelah PATCH.
  const nextStyle = (patch.auth_style ?? existing.auth_style) as AuthStyle;
  const nextName = 'auth_name' in patch ? (patch.auth_name ?? null) : existing.auth_name;
  if ((nextStyle === 'header' || nextStyle === 'query') && (!nextName || nextName.length === 0)) {
    throw new AppError('VALIDATION', { field: 'auth_name' });
  }

  // Perubahan kredensial/endpoint membatalkan hasil tes lama: last_test_status
  // dikosongkan sehingga adapter wajib dites ulang sebelum enabled=1.
  const credentialFields = ['base_url', 'auth_style', 'auth_name', 'extra_headers', 'extra_body'] as const;
  let credentialsChanged = false;
  for (const field of credentialFields) {
    if (!(field in patch)) continue;
    const incoming = (patch[field] ?? null) as string | null;
    if ((existing[field] ?? null) !== incoming) credentialsChanged = true;
  }

  if (patch.enabled === true) {
    const status = credentialsChanged ? null : existing.last_test_status;
    const ok = typeof status === 'number' && status >= 200 && status < 300;
    if (!ok) throw new AppError('NEED_TEST', { last_test_status: status });
  }

  const assignments: string[] = [];
  const values: (string | number | null)[] = [];
  for (const field of PATCHABLE) {
    if (!(field in patch)) continue;
    const value = patch[field];
    assignments.push(`${field} = ?`);
    if (typeof value === 'boolean') values.push(value ? 1 : 0);
    else values.push(value ?? null);
  }
  if (credentialsChanged) assignments.push('last_test_status = NULL');
  if (assignments.length > 0) {
    await db
      .prepare(`UPDATE adapters SET ${assignments.join(', ')} WHERE provider_slug = ?`)
      .bind(...values, slug)
      .run();
  }
  const row = await getAdapter(db, slug);
  return row ? toPublicAdapter(row) : null;
}

export async function deleteAdapter(db: D1Database, slug: string): Promise<void> {
  await db.prepare('DELETE FROM adapters WHERE provider_slug = ?').bind(slug).run();
}

export interface AdapterTestResult {
  status: number | null;
  ms: number;
  snippet: string;
  error?: string;
}

function truncateBytes(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  return new TextDecoder().decode(bytes.slice(0, maxBytes));
}

/**
 * Kirim satu request minimal (max_tokens=1, "ping") ke upstream.
 * Selalu mengembalikan hasil (termasuk bila upstream gagal), lalu mencatat
 * last_test_at + last_test_status di baris adapter.
 */
export async function testAdapter(
  db: D1Database,
  slug: string,
): Promise<{ adapter: PublicAdapter; result: AdapterTestResult } | null> {
  const row = await getAdapter(db, slug);
  if (!row) return null;
  if (!row.base_url) throw new AppError('VALIDATION', { field: 'base_url' });

  const base = row.base_url.replace(/\/+$/, '');
  const responsesWire = row.stream_style === 'responses';
  const query = new URLSearchParams();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const extra = decodeExtraHeaders(row.extra_headers);
  if (extra) Object.assign(headers, extra);
  const extraBody = decodeExtraBody(row.extra_body) ?? {};
  // Model untuk tes diambil dari model_map enabled pertama; fallback ke
  // extra_body.model (responses) lalu ke provider_slug. Sebelumnya untuk
  // wire OpenAI (non-responses) tes mengirim provider_slug sebagai model
  // sehingga selalu 400 model_not_found di upstream nyata.
  const map = await db
    .prepare('SELECT upstream_model FROM model_map WHERE provider_slug = ? AND enabled = 1 ORDER BY alias ASC LIMIT 1')
    .bind(row.provider_slug)
    .first<{ upstream_model: string | null }>();
  const model =
    (typeof map?.upstream_model === 'string' && map.upstream_model.length > 0 ? map.upstream_model : null) ??
    (typeof extraBody.model === 'string' && extraBody.model.length > 0 ? extraBody.model : null) ??
    (responsesWire ? 'auto' : row.provider_slug);
  // Token akun juga dipakai untuk wire OpenAI (bearer/header/query), bukan
  // hanya responses — tanpa ini adapter ber-auth selalu dites tanpa kredensial.
  const account = await db
    .prepare(
      `SELECT COALESCE(access_token, refresh_token) AS token
         FROM accounts
        WHERE provider_slug = ? AND COALESCE(access_token, refresh_token) IS NOT NULL
        ORDER BY id ASC LIMIT 1`,
    )
    .bind(row.provider_slug)
    .first<{ token: string | null }>();
  const token = account?.token ?? null;
  if (token) {
    if (row.auth_style === 'bearer') headers.authorization = `Bearer ${token}`;
    else if (row.auth_style === 'header' && row.auth_name) headers[row.auth_name] = token;
    else if (row.auth_style === 'query' && row.auth_name) query.set(row.auth_name, token);
  }

  let url = `${base}/v1/chat/completions`;
  let requestBody: Record<string, unknown> = {
    ...extraBody,
    model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
  };

  if (responsesWire) {
    url = `${base}/v1/responses`;
    headers.accept = 'text/event-stream';
    requestBody = { ...extraBody, model, input: 'ping', stream: true };
  }
  if (query.size > 0) {
    const parsed = new URL(url);
    for (const [k, v] of query) parsed.searchParams.set(k, v);
    url = parsed.toString();
  }

  const started = Date.now();
  let status: number | null = null;
  let snippet = '';
  let error: string | undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), row.timeout_ms);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    status = res.status;
    snippet = truncateBytes((await res.text()).slice(0, 400), 200);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    snippet = truncateBytes(error, 200);
  } finally {
    clearTimeout(timer);
  }
  const ms = Date.now() - started;

  const now = new Date().toISOString();
  await db
    .prepare('UPDATE adapters SET last_test_at = ?, last_test_status = ? WHERE provider_slug = ?')
    .bind(now, status, slug)
    .run();

  const updated = await getAdapter(db, slug);
  const result: AdapterTestResult = { status, ms, snippet };
  if (error) result.error = error;
  return updated ? { adapter: toPublicAdapter(updated), result } : null;
}
