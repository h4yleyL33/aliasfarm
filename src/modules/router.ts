/**
 * M13 (Fase 8) — router inti: POST /v1/chat/completions.
 *
 * Alur: validasi body -> alias model_map (404 MODEL_NOT_FOUND) -> pulihkan
 * inflight basi -> query kandidat PRD §20 (pool 60, maks 10 percobaan upstream)
 * -> sticky x-session-id (hash, 10 menit, hanya bila akun masih eligible)
 * -> loop percobaan:
 *   401 -> refresh sekali per akun, retry akun sama; masih/gagal -> failover
 *   429 -> cooldown_until +3 menit, failover
 *   timeout / network / 5xx -> fail_count++, failover
 *   4xx lain -> kembalikan langsung ke client, tanpa failover
 *   2xx -> used_today++, used_total++, last_used=now, header x-router-*
 * Setiap percobaan menulis satu baris `requests` (attempt 1..5).
 * `inflight` naik/turun di try/finally, termasuk timeout & stream.
 */
import type { Context } from 'hono';
import { AppError } from '../lib/errors.js';
import { readJsonObject, type Json } from '../lib/validate.js';
import type { ModelMapRow } from './model-map.js';
import { recordEvent } from '../lib/events.js';
import {
  cacheKey,
  cacheModeFromHeader,
  getLiveCache,
  putCache,
  touchCacheHit,
} from './cache.js';
import {
  claimCircuitPermit,
  circuitRetryAfterSeconds,
  readLastCircuitFailure,
  recordCircuitFailure,
  recordCircuitSuccess,
  releaseHalfOpenProbe,
  type CircuitFailure,
  type CircuitPermit,
  type CircuitState,
} from './circuits.js';
import { consumeClientKeyToken, keyAllowsModel } from './client-keys.js';
import {
  applyGatewayGuard,
  authenticateGateway,
  gatewaySettingsFromRows,
  gatewaySettingsStatement,
  requireGatewayScope,
} from '../http/gateway-auth.js';
import type { AppEnv } from '../http/admin.js';
import { enqueueWebhookEvent } from './webhooks.js';

const MAX_ATTEMPTS = 10;
const STICKY_MINUTES = 10;
const RETRY_AFTER_MIN = 30;

type Bindings = AppEnv['Bindings'];

interface CandidateRow {
  id: number;
  alias: string;
  provider_slug: string;
  access_token: string | null;
  refresh_token: string | null;
  state: string;
  health: string;
  used_today: number;
  daily_quota: number | null;
  max_concurrency: number;
  inflight: number;
  cooldown_until: string | null;
  last_used: string | null;
  score: number;
}

interface AdapterRow {
  provider_slug: string;
  base_url: string | null;
  auth_style: string;
  auth_name: string | null;
  extra_headers: string | null;
  extra_body: string | null;
  stream_style: string | null;
  timeout_ms: number;
  enabled: number;
}

interface ProviderRow {
  slug: string;
  refresh_url: string | null;
  daily_cap: number | null;
}

interface RouterHeaders {
  provider: string;
  attempts: number;
  account: string;
}

type AttemptOutcome =
  | { kind: 'result'; status: number; body: BodyInit | null; contentType: string; headers: RouterHeaders }
  | {
      kind: 'failover';
      category: 'throttled' | 'server' | 'client';
      failure?: CircuitFailure;
    };

const EMPTY_EXTRA_HEADERS: Record<string, string> = {};
const EMPTY_EXTRA_BODY: Record<string, unknown> = {};
const extraHeadersCache = new Map<string, Record<string, string>>();
const extraBodyCache = new Map<string, Record<string, unknown>>();

/** Fase 40: hasil parse extra_headers di-cache per string mentah adapter. */
function parseExtraHeaders(raw: string | null): Record<string, string> {
  if (!raw) return EMPTY_EXTRA_HEADERS;
  const cached = extraHeadersCache.get(raw);
  if (cached) return cached;
  let out: Record<string, string> = EMPTY_EXTRA_HEADERS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') record[key] = value;
      }
      if (Object.keys(record).length > 0) out = record;
    }
  } catch {
    out = EMPTY_EXTRA_HEADERS;
  }
  extraHeadersCache.set(raw, out);
  return out;
}

function parseExtraBody(raw: string | null): Record<string, unknown> {
  if (!raw) return EMPTY_EXTRA_BODY;
  const cached = extraBodyCache.get(raw);
  if (cached) return cached;
  let out: Record<string, unknown> = EMPTY_EXTRA_BODY;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      out = parsed as Record<string, unknown>;
    }
  } catch {
    out = EMPTY_EXTRA_BODY;
  }
  extraBodyCache.set(raw, out);
  return out;
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === 'string') parts.push(text);
      }
    }
    return parts.join('');
  }
  return '';
}

function buildChatBody(adapter: AdapterRow, upstreamModel: string, payload: Json): string {
  const extra = parseExtraBody(adapter.extra_body);
  const body: Record<string, unknown> = { ...payload, ...extra };
  // extra_body dengan nilai null berarti hapus field dari payload klien
  // (mis. {"tools":null,"tool_choice":null} untuk upstream yang menolak tools).
  for (const [key, value] of Object.entries(extra)) {
    if (value === null) delete body[key];
  }
  body.model = upstreamModel;
  return JSON.stringify(body);
}

function buildResponsesBody(adapter: AdapterRow, upstreamModel: string, payload: Json): string {
  const extra = parseExtraBody(adapter.extra_body);
  const messages = Array.isArray(payload.messages) ? (payload.messages as Record<string, unknown>[]) : [];
  const system: string[] = [];
  const input: { role: string; content: string }[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const rawRole = typeof message.role === 'string' ? message.role : 'user';
    const content = flattenContent(message.content);
    if (rawRole === 'system' || rawRole === 'developer') system.push(content);
    else input.push({ role: rawRole === 'assistant' ? 'assistant' : 'user', content });
  }
  // Kiro /v1/responses menolak `instructions` ("systemPrompt field is not
  // enabled for this user") serta `temperature`/`top_p`/`max_output_tokens`.
  // System prompt digabung ke pesan user pertama; parameter sampling diabaikan.
  if (system.length > 0) {
    const sysText = system.join('\n\n');
    const firstUser = input.findIndex((m) => m.role === 'user');
    if (firstUser >= 0) input[firstUser].content = `${sysText}\n\n${input[firstUser].content}`;
    else input.unshift({ role: 'user', content: sysText });
  }
  const body: Record<string, unknown> = { ...extra };
  body.model = upstreamModel;
  body.stream = true;
  body.input = input.length > 0 ? input : '';
  return JSON.stringify(body);
}

function parseResponsesSse(raw: string): {
  id: string | null;
  created: number | null;
  model: string | null;
  content: string;
} {
  let id: string | null = null;
  let created: number | null = null;
  let model: string | null = null;
  let content = '';
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    const dataStr = dataLines.join('\n');
    if (dataStr === '[DONE]') continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (evt.type === 'response.created') {
      const resp = evt.response as Record<string, unknown> | undefined;
      if (resp) {
        if (typeof resp.id === 'string') id = resp.id;
        if (typeof resp.created_at === 'number') created = resp.created_at;
        if (typeof resp.model === 'string') model = resp.model;
      }
    } else if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      content += evt.delta;
    } else if (evt.type === 'response.completed' && content.length === 0) {
      const resp = evt.response as Record<string, unknown> | undefined;
      if (resp && Array.isArray(resp.output)) {
        for (const item of resp.output) {
          const it = item as Record<string, unknown>;
          if (it.type !== 'message' || !Array.isArray(it.content)) continue;
          for (const part of it.content) {
            const p = part as Record<string, unknown>;
            if (typeof p.text === 'string' && (p.type === 'output_text' || p.type === 'text')) {
              content += p.text;
            }
          }
        }
      }
    }
  }
  return { id, created, model, content };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

interface RouteConfigRow {
  alias: string;
  provider_slug: string;
  upstream_model: string | null;
  tier: string;
  cache_ttl: number;
  mapping_enabled: number;
  adapter_slug: string | null;
  base_url: string | null;
  auth_style: string | null;
  auth_name: string | null;
  extra_headers: string | null;
  extra_body: string | null;
  stream_style: string | null;
  timeout_ms: number | null;
  adapter_enabled: number | null;
  provider_exists: string | null;
  refresh_url: string | null;
  daily_cap: number | null;
  circuit_state: CircuitState | null;
}

/**
 * Fase 39: model_map + adapter + provider + circuit dalam satu query JOIN.
 * Fase 40: query ini ikut satu `db.batch` bersama pemulihan inflight,
 * pemilihan kandidat, klaim inflight, dan sticky (1 roundtrip D1).
 */
const ROUTE_CONFIG_SQL = `SELECT m.alias, m.provider_slug, m.upstream_model, m.tier, m.cache_ttl,
        m.enabled AS mapping_enabled,
        a.provider_slug AS adapter_slug, a.base_url, a.auth_style, a.auth_name,
        a.extra_headers, a.extra_body, a.stream_style, a.timeout_ms,
        a.enabled AS adapter_enabled,
        p.slug AS provider_exists, p.refresh_url, p.daily_cap,
        c.state AS circuit_state
   FROM model_map m
   LEFT JOIN adapters a ON a.provider_slug = m.provider_slug
   LEFT JOIN providers p ON p.slug = m.provider_slug
   LEFT JOIN circuits c ON c.provider_slug = m.provider_slug
  WHERE m.alias = ?`;

/** Syarat eligible kandidat (dipakai SELECT kandidat dan klaim atomik). */
const ELIGIBLE_WHERE = `a.provider_slug = (SELECT provider_slug FROM model_map WHERE alias = ?)
       AND a.state IN ('warm','active')
       AND a.health = 'ok'
       AND a.used_today < a.daily_quota
       AND (a.cooldown_until IS NULL OR a.cooldown_until < datetime('now'))
       AND a.inflight < a.max_concurrency
       AND COALESCE(a.access_token, a.refresh_token) IS NOT NULL`;

function adapterFromRoute(row: RouteConfigRow | null): AdapterRow | null {
  if (!row || row.adapter_slug === null) return null;
  return {
    provider_slug: row.adapter_slug,
    base_url: row.base_url,
    auth_style: row.auth_style ?? 'bearer',
    auth_name: row.auth_name,
    extra_headers: row.extra_headers,
    extra_body: row.extra_body,
    stream_style: row.stream_style,
    timeout_ms: row.timeout_ms ?? 120000,
    enabled: row.adapter_enabled ?? 0,
  };
}

function providerFromRoute(row: RouteConfigRow | null): ProviderRow | null {
  if (!row || row.provider_exists === null) return null;
  return {
    slug: row.provider_exists,
    refresh_url: row.refresh_url,
    daily_cap: row.daily_cap,
  };
}

function buildRequest(
  adapter: AdapterRow,
  token: string | null,
): { headers: Record<string, string>; url: string } {
  const responsesWire = adapter.stream_style === 'responses';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  Object.assign(headers, parseExtraHeaders(adapter.extra_headers));
  if (responsesWire && !Object.keys(headers).some((key) => key.toLowerCase() === 'accept')) {
    headers.accept = 'text/event-stream';
  }
  const query = new URLSearchParams();
  if (token) {
    if (adapter.auth_style === 'bearer') headers.authorization = `Bearer ${token}`;
    else if (adapter.auth_style === 'header' && adapter.auth_name) headers[adapter.auth_name] = token;
    else if (adapter.auth_style === 'query' && adapter.auth_name) query.set(adapter.auth_name, token);
  }
  const path = responsesWire ? '/v1/responses' : '/v1/chat/completions';
  const url = new URL(`${(adapter.base_url ?? '').replace(/\/+$/, '')}${path}`);
  for (const [k, v] of query) url.searchParams.set(k, v);
  return { headers, url: url.toString() };
}

async function fetchUpstream(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function refreshToken(
  provider: ProviderRow,
  baseUrl: string,
  refreshTok: string | null,
  timeoutMs: number,
): Promise<{
  ok: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  expiresIn: number | null;
  status: number | null;
}> {
  if (!provider.refresh_url) return { ok: false, accessToken: null, refreshToken: null, expiresIn: null, status: null };
  const url = /^https?:\/\//i.test(provider.refresh_url)
    ? provider.refresh_url
    : `${baseUrl.replace(/\/+$/, '')}/${provider.refresh_url.replace(/^\/+/, '')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Sebagian provider (mis. Kiro) memakai camelCase; kirim keduanya agar
      // tetap kompatibel dengan refresh token flow snake_case yang lama.
      body: JSON.stringify({ refresh_token: refreshTok, refreshToken: refreshTok }),
      signal: controller.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, accessToken: null, refreshToken: null, expiresIn: null, status: res.status };
    }
    let token: string | null = null;
    let nextRefresh: string | null = null;
    let expiresIn: number | null = null;
    try {
      const data = (await res.json()) as Record<string, unknown>;
      if (typeof data.access_token === 'string') token = data.access_token;
      else if (typeof data.accessToken === 'string') token = data.accessToken;
      if (typeof data.refresh_token === 'string') nextRefresh = data.refresh_token;
      else if (typeof data.refreshToken === 'string') nextRefresh = data.refreshToken;
      if (typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)) expiresIn = Math.trunc(data.expires_in);
      else if (typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn)) expiresIn = Math.trunc(data.expiresIn);
    } catch {
      // respons tanpa JSON tetap dianggap sukses
    }
    return { ok: true, accessToken: token, refreshToken: nextRefresh, expiresIn, status: res.status };
  } catch {
    return { ok: false, accessToken: null, refreshToken: null, expiresIn: null, status: null };
  } finally {
    clearTimeout(timer);
  }
}

function last4(id: number): string {
  return String(id).slice(-4);
}

function errorClass(error: unknown): string {
  return error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'network';
}

function sanitizeUpstreamCode(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value)).slice(0, 64);
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeUpstreamMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned.length > 0 ? cleaned : null;
}

/** Ambil kode/pesan error upstream dari body 5xx tanpa menyimpan body mentah. */
function upstreamFailure(status: number, raw: string): CircuitFailure {
  let upstreamCode: string | null = null;
  let upstreamMessage: string | null = null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const nested =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    upstreamCode =
      sanitizeUpstreamCode(nested.code) ??
      sanitizeUpstreamCode(nested.type) ??
      sanitizeUpstreamCode(nested.reason);
    upstreamMessage = sanitizeUpstreamMessage(nested.message) ?? sanitizeUpstreamMessage(parsed.message);
  } catch {
    // body bukan JSON: tetap laporkan status HTTP-nya.
  }
  return {
    err: `http_${status}`,
    status,
    upstream_code: upstreamCode,
    upstream_message: upstreamMessage,
  };
}

function failureSuffix(failure: CircuitFailure | null | undefined): string {
  if (!failure) return '';
  const parts: string[] = [];
  if (failure.err) parts.push(failure.err);
  if (failure.upstream_code && failure.upstream_code !== failure.err) parts.push(failure.upstream_code);
  return parts.length > 0 ? ` (last error: ${parts.join(' ')})` : '';
}

async function circuitOpenError(
  db: D1Database,
  slug: string,
): Promise<{ retryAfter: number; message: string; detail: Record<string, unknown> }> {
  const retryAfter = await circuitRetryAfterSeconds(db, slug);
  const row = await db
    .prepare('SELECT state, fails, opened_at, probe_at FROM circuits WHERE provider_slug = ?')
    .bind(slug)
    .first<{ state: string; fails: number; opened_at: string | null; probe_at: string | null }>();
  const failure = await readLastCircuitFailure(db, slug);
  const state = row?.state ?? 'open';
  const message =
    state === 'half_open'
      ? `provider circuit is half-open; a probe request is in progress${failureSuffix(failure)}`
      : `provider circuit is open after upstream failures${failureSuffix(failure)}`;
  return {
    retryAfter,
    message,
    detail: {
      provider_slug: slug,
      reason: 'circuit_open',
      circuit_state: state,
      fails: row ? Number(row.fails) : null,
      opened_at: row?.opened_at ?? null,
      retry_after: retryAfter,
      last_error: failure?.err ?? null,
      last_upstream_status: failure?.status ?? null,
      last_upstream_code: failure?.upstream_code ?? null,
      last_upstream_message: failure?.upstream_message ?? null,
    },
  };
}

async function throwCircuitOpen(c: Context<AppEnv>, db: D1Database, slug: string): Promise<never> {
  const info = await circuitOpenError(db, slug);
  c.header('Retry-After', String(info.retryAfter));
  throw new AppError('NO_ACCOUNT', info.detail, undefined, info.message);
}

interface RequestLogRow {
  alias: string;
  provider_slug: string;
  account_id: number;
  attempt: number;
  status: number | null;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  err: string | null;
}

function logRequestStatement(env: Bindings, row: RequestLogRow): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO requests
       (client, model_alias, provider_slug, account_id, attempt, status, latency_ms,
        prompt_tokens, completion_tokens, cached, err)
     VALUES ('router', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).bind(
    row.alias,
    row.provider_slug,
    row.account_id,
    row.attempt,
    row.status,
    row.latency_ms,
    row.prompt_tokens,
    row.completion_tokens,
    row.err,
  );
}

async function logRequest(env: Bindings, row: RequestLogRow): Promise<void> {
  await logRequestStatement(env, row).run();
}

function releaseInflightStatement(env: Bindings, accountId: number): D1PreparedStatement {
  return env.DB.prepare(
    'UPDATE accounts SET inflight = CASE WHEN inflight > 0 THEN inflight - 1 ELSE 0 END WHERE id = ?',
  ).bind(accountId);
}

async function releaseInflight(env: Bindings, accountId: number): Promise<void> {
  await releaseInflightStatement(env, accountId).run();
}

/**
 * Fase 40: satu UPDATE akun untuk penalti + pelepasan inflight.
 * Mode: `fail` (fail_count++), `cooldown_3m` (429), `cooldown_1d` (402/403 IP).
 */
function penaltyStatement(
  env: Bindings,
  accountId: number,
  mode: 'fail' | 'cooldown_3m' | 'cooldown_1d',
): D1PreparedStatement {
  const failSql = mode === 'fail' ? 'fail_count = fail_count + 1, ' : '';
  const cooldownSql =
    mode === 'cooldown_3m'
      ? "cooldown_until = datetime('now', '+3 minutes'), "
      : mode === 'cooldown_1d'
        ? "cooldown_until = datetime('now', '+1 day'), "
        : '';
  return env.DB.prepare(
    `UPDATE accounts
        SET ${failSql}${cooldownSql}inflight = CASE WHEN inflight > 0 THEN inflight - 1 ELSE 0 END
      WHERE id = ?`,
  ).bind(accountId);
}

/**
 * Fase 39: statement sukses (akun + sticky) untuk di-batch bersama log/release.
 * Fase 40: `release=true` menggabungkan pelepasan inflight ke UPDATE akun yang
 * sama (hemat 1 statement pada jalur non-stream).
 */
function successStatements(
  env: Bindings,
  accountId: number,
  sessionHash: string | null,
  providerSlug: string,
  release = false,
): D1PreparedStatement[] {
  const inflightSql = release
    ? ', inflight = CASE WHEN inflight > 0 THEN inflight - 1 ELSE 0 END'
    : '';
  const statements = [
    env.DB.prepare(
      `UPDATE accounts
          SET used_today = used_today + 1, used_total = used_total + 1,
              last_used = datetime('now')${inflightSql}
        WHERE id = ?`,
    ).bind(accountId),
  ];
  if (sessionHash) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO sticky (session_hash, account_id, provider_slug, expires_at)
         VALUES (?, ?, ?, datetime('now', '+${STICKY_MINUTES} minutes'))
         ON CONFLICT(session_hash) DO UPDATE SET
           account_id = excluded.account_id,
           provider_slug = excluded.provider_slug,
           expires_at = excluded.expires_at`,
      ).bind(sessionHash, accountId, providerSlug),
    );
  }
  return statements;
}

async function retryAfterSeconds(env: Bindings, providerSlug: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT MIN(CAST(strftime('%s', cooldown_until) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER)) AS secs
       FROM accounts
      WHERE provider_slug = ? AND cooldown_until IS NOT NULL AND cooldown_until > datetime('now')`,
  )
    .bind(providerSlug)
    .first<{ secs: number | null }>();
  const secs = row?.secs;
  if (secs === null || secs === undefined || !Number.isFinite(secs)) return RETRY_AFTER_MIN;
  return Math.max(RETRY_AFTER_MIN, secs);
}

function toInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * Satu percobaan pada satu akun. `inflight` sudah diklaim pemanggil dan
 * dilepas di sini untuk jalur non-stream; jalur stream melepas lewat stream.
 */
async function attemptAccount(args: {
  env: Bindings;
  candidate: CandidateRow;
  adapter: AdapterRow;
  provider: ProviderRow;
  alias: string;
  upstreamModel: string;
  bodyText: string;
  stream: boolean;
  attempt: number;
  sessionHash: string | null;
  circuitPermit: CircuitPermit;
}): Promise<AttemptOutcome> {
  const { env, candidate, adapter, provider, alias, upstreamModel, bodyText, stream, attempt, sessionHash, circuitPermit } = args;
  const headersOut: RouterHeaders = {
    provider: candidate.provider_slug,
    attempts: attempt,
    account: last4(candidate.id),
  };
  const started = Date.now();
  const baseUrl = adapter.base_url ?? '';
  const responsesWire = adapter.stream_style === 'responses';

  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await releaseInflight(env, candidate.id);
  };
  /** Fase 40: UPDATE akun (penalti/cooldown + lepas inflight) + log dalam 1 batch. */
  const finishFailure = async (
    accountStatement: D1PreparedStatement,
    row: { status: number | null; err: string | null },
  ): Promise<void> => {
    released = true;
    await env.DB.batch([
      accountStatement,
      logRequestStatement(env, {
        alias,
        provider_slug: candidate.provider_slug,
        account_id: candidate.id,
        attempt,
        status: row.status,
        latency_ms: Date.now() - started,
        prompt_tokens: null,
        completion_tokens: null,
        err: row.err,
      }),
    ]);
  };

  try {
    let token = candidate.access_token ?? candidate.refresh_token;
    let req = buildRequest(adapter, token);
    let upstream: Response;
    try {
      upstream = await fetchUpstream(req.url, req.headers, bodyText, adapter.timeout_ms);
    } catch (error) {
      const err = errorClass(error);
      const failure: CircuitFailure = {
        err,
        status: null,
        upstream_code: null,
        upstream_message: null,
      };
      await recordCircuitFailure(env.DB, candidate.provider_slug, failure);
      await finishFailure(penaltyStatement(env, candidate.id, 'fail'), { status: null, err });
      return { kind: 'failover', category: 'server', failure };
    }

    if (upstream.status === 401 || (responsesWire && upstream.status === 403)) {
      // Refresh sekali per akun lalu retry akun yang sama sekali.
      const refreshed = await refreshToken(
        provider,
        baseUrl,
        candidate.refresh_token ?? candidate.access_token,
        adapter.timeout_ms,
      );
      if (!refreshed.ok) {
        const failStatus = upstream.status;
        await upstream.text().catch(() => '');
        await finishFailure(penaltyStatement(env, candidate.id, 'fail'), {
          status: failStatus,
          err: 'refresh_failed',
        });
        // Kegagalan refresh 5xx/timeout ikut dihitung kegagalan server.
        if (refreshed.status !== null && refreshed.status >= 500) {
          return {
            kind: 'failover',
            category: 'server',
            failure: {
              err: 'refresh_failed',
              status: refreshed.status,
              upstream_code: null,
              upstream_message: null,
            },
          };
        }
        return { kind: 'failover', category: 'client' };
      }
      if (refreshed.accessToken) token = refreshed.accessToken;
      if (refreshed.accessToken || refreshed.refreshToken || refreshed.expiresIn !== null) {
        const sets: string[] = [];
        const values: (string | number | null)[] = [];
        if (refreshed.accessToken) {
          sets.push('access_token = ?');
          values.push(refreshed.accessToken);
        }
        if (refreshed.refreshToken) {
          sets.push('refresh_token = ?');
          values.push(refreshed.refreshToken);
        }
        if (refreshed.expiresIn !== null) {
          sets.push("token_expires_at = datetime('now', ?)");
          values.push(`+${refreshed.expiresIn} seconds`);
        }
        await env.DB.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`)
          .bind(...values, candidate.id)
          .run();
      }
      await upstream.text().catch(() => '');
      req = buildRequest(adapter, token);
      try {
        upstream = await fetchUpstream(req.url, req.headers, bodyText, adapter.timeout_ms);
      } catch (error) {
        const err = errorClass(error);
        const failure: CircuitFailure = {
          err,
          status: null,
          upstream_code: null,
          upstream_message: null,
        };
        await recordCircuitFailure(env.DB, candidate.provider_slug, failure);
        await finishFailure(penaltyStatement(env, candidate.id, 'fail'), { status: null, err });
        return { kind: 'failover', category: 'server', failure };
      }
    }

    const status = upstream.status;

    if (status === 401) {
      await upstream.text().catch(() => '');
      await finishFailure(penaltyStatement(env, candidate.id, 'fail'), {
        status,
        err: 'unauthorized',
      });
      return { kind: 'failover', category: 'client' };
    }

    if (status === 402) {
      // Saldo habis (mis. trial Abliterated.cc): istirahatkan akun ini dan
      // failover ke akun se-provider berikutnya; cron refill menambah akun baru.
      await upstream.text().catch(() => '');
      await finishFailure(penaltyStatement(env, candidate.id, 'cooldown_1d'), {
        status,
        err: 'insufficient_balance',
      });
      await recordEvent(env.DB, 'account.exhausted', candidate.alias, {
        provider_slug: candidate.provider_slug,
        account_id: candidate.id,
        status,
      });
      return { kind: 'failover', category: 'throttled' };
    }

    if (status === 429) {
      await upstream.text().catch(() => '');
      await finishFailure(penaltyStatement(env, candidate.id, 'cooldown_3m'), {
        status,
        err: 'rate_limited',
      });
      return { kind: 'failover', category: 'throttled' };
    }

    if (status >= 500) {
      const raw = await upstream.text().catch(() => '');
      const failure = upstreamFailure(status, raw);
      await recordCircuitFailure(env.DB, candidate.provider_slug, failure);
      await finishFailure(penaltyStatement(env, candidate.id, 'fail'), {
        status,
        err: failure.err,
      });
      return { kind: 'failover', category: 'server', failure };
    }

    if (status === 403) {
      const raw = await upstream.text().catch(() => '');
      // Provider seperti TokenRouter membalas 403 bila IP egress Worker tidak
      // ada di allowlist API key. Itu masalah akun, bukan request klien:
      // istirahatkan akun ini lalu failover ke akun se-provider berikutnya.
      if (/ip access denied|allowlist/i.test(raw)) {
        const failure = upstreamFailure(status, raw);
        await finishFailure(penaltyStatement(env, candidate.id, 'cooldown_1d'), {
          status,
          err: 'ip_denied',
        });
        await recordEvent(env.DB, 'account.ip_denied', candidate.alias, {
          provider_slug: candidate.provider_slug,
          account_id: candidate.id,
          status,
          upstream_code: failure.upstream_code,
          upstream_message: failure.upstream_message,
        });
        return { kind: 'failover', category: 'throttled' };
      }
      await finishFailure(releaseInflightStatement(env, candidate.id), {
        status,
        err: `http_${status}`,
      });
      return {
        kind: 'result',
        status,
        body: raw,
        contentType: upstream.headers.get('content-type') ?? 'application/json',
        headers: headersOut,
      };
    }

    if (status >= 400) {
      const raw = await upstream.text();
      await finishFailure(releaseInflightStatement(env, candidate.id), {
        status,
        err: `http_${status}`,
      });
      return {
        kind: 'result',
        status,
        body: raw,
        contentType: upstream.headers.get('content-type') ?? 'application/json',
        headers: headersOut,
      };
    }

    // 2xx
    if (responsesWire && stream) {
      const reader = upstream.body?.getReader() ?? null;
      let first: ReadableStreamReadResult<Uint8Array> | null = null;
      if (reader) {
        try {
          first = await reader.read();
        } catch (error) {
          const err = errorClass(error);
          const failure: CircuitFailure = {
            err,
            status: null,
            upstream_code: null,
            upstream_message: null,
          };
          await recordCircuitFailure(env.DB, candidate.provider_slug, failure);
          await finishFailure(penaltyStatement(env, candidate.id, 'fail'), { status, err });
          return { kind: 'failover', category: 'server', failure };
        }
      }
      if (circuitPermit !== 'closed') await recordCircuitSuccess(env.DB, candidate.provider_slug);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const decRef = env;
      const candRef = candidate;
      const readerRef = reader;
      let finished = false;
      const finish = async (err: string | null): Promise<void> => {
        if (finished) return;
        finished = true;
        released = true;
        // Fase 40: update akun + lepas inflight + log dalam satu batch di akhir stream.
        await decRef.DB.batch([
          ...successStatements(decRef, candRef.id, sessionHash, candRef.provider_slug, true),
          logRequestStatement(decRef, {
            alias,
            provider_slug: candRef.provider_slug,
            account_id: candRef.id,
            attempt,
            status,
            latency_ms: Date.now() - started,
            prompt_tokens: null,
            completion_tokens: null,
            err,
          }),
        ]);
      };
      let firstPending = first;
      let buffer = '';
      let finalized = false;
      const fallbackId = `chatcmpl-${Date.now().toString(36)}`;
      let responseId: string | null = null;
      let responseModel = upstreamModel;
      let responseCreated = Math.floor(Date.now() / 1000);
      const chatChunk = (delta: Record<string, unknown>, finishReason: string | null): Uint8Array =>
        encoder.encode(
          `data: ${JSON.stringify({
            id: responseId ?? fallbackId,
            object: 'chat.completion.chunk',
            created: responseCreated,
            model: responseModel,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      const out = new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (true) {
            const sep = buffer.indexOf('\n\n');
            if (sep !== -1) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              const dataLines = block
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              const dataStr = dataLines.join('\n');
              if (dataStr === '[DONE]') continue;
              let evt: Record<string, unknown>;
              try {
                evt = JSON.parse(dataStr) as Record<string, unknown>;
              } catch {
                continue;
              }
              if (evt.type === 'response.created') {
                const resp = evt.response as Record<string, unknown> | undefined;
                if (resp) {
                  if (typeof resp.id === 'string') responseId = resp.id;
                  if (typeof resp.created_at === 'number') responseCreated = resp.created_at;
                  if (typeof resp.model === 'string') responseModel = resp.model;
                }
                continue;
              }
              if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string' && evt.delta.length > 0) {
                controller.enqueue(chatChunk({ content: evt.delta }, null));
                return;
              }
              if (evt.type === 'response.completed') {
                controller.enqueue(chatChunk({}, 'stop'));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                finalized = true;
                await finish(null);
                controller.close();
                return;
              }
              continue;
            }
            let chunk: ReadableStreamReadResult<Uint8Array> | null = null;
            if (firstPending) {
              chunk = firstPending;
              firstPending = null;
            } else if (readerRef) {
              try {
                chunk = await readerRef.read();
              } catch (error) {
                const payloadErr = JSON.stringify({
                  error: { message: 'upstream stream error', attempts: attempt },
                });
                controller.enqueue(encoder.encode(`data: ${payloadErr}\n\n`));
                await finish(errorClass(error));
                controller.close();
                return;
              }
            }
            if (!chunk) {
              if (!finalized) {
                controller.enqueue(chatChunk({}, 'stop'));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                finalized = true;
              }
              await finish(null);
              controller.close();
              return;
            }
            if (chunk.done) {
              if (!finalized) {
                controller.enqueue(chatChunk({}, 'stop'));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                finalized = true;
              }
              await finish(null);
              controller.close();
              return;
            }
            if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r/g, '');
          }
        },
        async cancel() {
          if (readerRef) await readerRef.cancel().catch(() => undefined);
          await finish(null);
        },
      });
      return {
        kind: 'result',
        status,
        body: out,
        contentType: 'text/event-stream',
        headers: headersOut,
      };
    }

    if (responsesWire) {
      const raw = await upstream.text();
      const parsed = parseResponsesSse(raw);
      const body = JSON.stringify({
        id: parsed.id ?? `chatcmpl-${Date.now().toString(36)}`,
        object: 'chat.completion',
        created: parsed.created ?? Math.floor(Date.now() / 1000),
        model: parsed.model ?? upstreamModel,
        choices: [{ index: 0, message: { role: 'assistant', content: parsed.content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
      await env.DB.batch([
        ...successStatements(env, candidate.id, sessionHash, candidate.provider_slug, true),
        logRequestStatement(env, {
          alias,
          provider_slug: candidate.provider_slug,
          account_id: candidate.id,
          attempt,
          status,
          latency_ms: Date.now() - started,
          prompt_tokens: null,
          completion_tokens: null,
          err: null,
        }),
      ]);
      released = true;
      if (circuitPermit !== 'closed') await recordCircuitSuccess(env.DB, candidate.provider_slug);
      return {
        kind: 'result',
        status,
        body,
        contentType: 'application/json',
        headers: headersOut,
      };
    }

    if (stream) {
      const reader = upstream.body?.getReader() ?? null;
      let first: ReadableStreamReadResult<Uint8Array> | null = null;
      if (reader) {
        try {
          first = await reader.read();
        } catch (error) {
          // Belum ada byte terkirim -> failover masih boleh.
          const err = errorClass(error);
          const failure: CircuitFailure = {
            err,
            status: null,
            upstream_code: null,
            upstream_message: null,
          };
          await recordCircuitFailure(env.DB, candidate.provider_slug, failure);
          await finishFailure(penaltyStatement(env, candidate.id, 'fail'), { status, err });
          return { kind: 'failover', category: 'server', failure };
        }
      }
      if (circuitPermit !== 'closed') await recordCircuitSuccess(env.DB, candidate.provider_slug);
      const encoder = new TextEncoder();
      const decRef = env;
      const candRef = candidate;
      const firstChunk = first;
      const readerRef = reader;
      let finished = false;
      const finish = async (err: string | null): Promise<void> => {
        if (finished) return;
        finished = true;
        released = true;
        // Fase 40: update akun + lepas inflight + log dalam satu batch di akhir stream.
        await decRef.DB.batch([
          ...successStatements(decRef, candRef.id, sessionHash, candRef.provider_slug, true),
          logRequestStatement(decRef, {
            alias,
            provider_slug: candRef.provider_slug,
            account_id: candRef.id,
            attempt,
            status,
            latency_ms: Date.now() - started,
            prompt_tokens: null,
            completion_tokens: null,
            err,
          }),
        ]);
      };
      let firstPending = firstChunk;
      const out = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (firstPending) {
            const chunk = firstPending;
            firstPending = null;
            if (chunk.done) {
              await finish(null);
              controller.close();
              return;
            }
            if (chunk.value) controller.enqueue(chunk.value);
            return;
          }
          if (!readerRef) {
            await finish(null);
            controller.close();
            return;
          }
          try {
            const { done, value } = await readerRef.read();
            if (done) {
              await finish(null);
              controller.close();
              return;
            }
            if (value) controller.enqueue(value);
          } catch (error) {
            // Byte sudah terkirim: tutup dengan SSE error event berisi attempts.
            const payloadErr = JSON.stringify({
              error: { message: 'upstream stream error', attempts: attempt },
            });
            controller.enqueue(encoder.encode(`data: ${payloadErr}\n\n`));
            await finish(errorClass(error));
            controller.close();
          }
        },
        async cancel() {
          if (readerRef) await readerRef.cancel().catch(() => undefined);
          await finish(null);
        },
      });
      return {
        kind: 'result',
        status,
        body: out,
        contentType: upstream.headers.get('content-type') ?? 'text/event-stream',
        headers: headersOut,
      };
    }

    const raw = await upstream.text();
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    try {
      const data = JSON.parse(raw) as Record<string, unknown>;
      const usage = data.usage as Record<string, unknown> | undefined;
      if (usage) {
        promptTokens = toInt(usage.prompt_tokens);
        completionTokens = toInt(usage.completion_tokens);
      }
    } catch {
      // non-JSON diteruskan apa adanya
    }
    await env.DB.batch([
      ...successStatements(env, candidate.id, sessionHash, candidate.provider_slug, true),
      logRequestStatement(env, {
        alias,
        provider_slug: candidate.provider_slug,
        account_id: candidate.id,
        attempt,
        status,
        latency_ms: Date.now() - started,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        err: null,
      }),
    ]);
    released = true;
    if (circuitPermit !== 'closed') await recordCircuitSuccess(env.DB, candidate.provider_slug);
    return {
      kind: 'result',
      status,
      body: raw,
      contentType: upstream.headers.get('content-type') ?? 'application/json',
      headers: headersOut,
    };
  } finally {
    // Jaring aman: jalur error tak terduga tetap melepas inflight.
    if (!args.stream) await release();
  }
}

export async function handleChatCompletions(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  const payload = readJsonObject(c.get('bodyBytes'));

  const rawModel = payload.model;
  if (typeof rawModel !== 'string' || rawModel.trim().length === 0) {
    throw new AppError('VALIDATION', { field: 'model' });
  }
  const alias = rawModel.trim();
  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AppError('VALIDATION', { field: 'messages' });
  }
  // Sticky: x-session-id di-hash, berlaku 10 menit, hanya dipakai bila akun
  // yang di-pin masih ada di daftar kandidat eligible.
  const sessionId = c.req.header('x-session-id');
  const sessionHash = sessionId ? await sha256Hex(sessionId) : null;

  // Fase 40: seluruh pekerjaan DB pra-upstream dalam SATU db.batch:
  // settings gateway (auth + kill switch) -> pulihkan inflight basi ->
  // konfigurasi rute -> klaim atomik kandidat teratas (UPDATE ... RETURNING).
  const preStatements: D1PreparedStatement[] = [
    gatewaySettingsStatement(env.DB),
    env.DB.prepare(
      `UPDATE accounts
          SET inflight = 0
        WHERE provider_slug = (SELECT provider_slug FROM model_map WHERE alias = ?)
          AND inflight > 0
          AND COALESCE(last_used, created_at) < datetime('now', '-10 minutes')`,
    ).bind(alias),
    env.DB.prepare(ROUTE_CONFIG_SQL).bind(alias),
  ];
  // Fase 40: klaim kandidat teratas langsung lewat UPDATE ... RETURNING kolom
  // akun yang dibutuhkan. Daftar 60 kandidat baru di-SELECT bila akun pertama
  // gagal (failover), sehingga jalur sukses tidak lagi mentransfer 60 baris.
  const claimOrder = sessionHash
    ? `CASE WHEN a.id = (SELECT account_id FROM sticky
                          WHERE session_hash = ?
                            AND provider_slug = a.provider_slug
                            AND expires_at > datetime('now')) THEN 0 ELSE 1 END, `
    : '';
  const claimStatement = env.DB.prepare(
    `UPDATE accounts
        SET inflight = inflight + 1
      WHERE id = (
        SELECT a.id
          FROM accounts a
          JOIN providers p ON p.slug = a.provider_slug
         WHERE ${ELIGIBLE_WHERE}
         ORDER BY ${claimOrder}p.score DESC, a.used_today ASC, COALESCE(a.last_used, '') ASC
         LIMIT 1
      )
        AND inflight < max_concurrency
      RETURNING id, alias, provider_slug, access_token, refresh_token, state, health,
                used_today, daily_quota, max_concurrency, inflight, cooldown_until, last_used`,
  );
  preStatements.push(sessionHash ? claimStatement.bind(sessionHash, alias) : claimStatement.bind(alias));
  const preResults = await env.DB.batch(preStatements);
  const settings = gatewaySettingsFromRows(
    (preResults[0]?.results ?? []) as { key: string; value: string }[],
  );
  const routeConfig = (preResults[2]?.results?.[0] ?? null) as RouteConfigRow | null;
  const claimedRow = (preResults[3]?.results?.[0] ?? null) as Omit<CandidateRow, 'score'> | null;
  let claimedCandidate: CandidateRow | null = claimedRow ? { ...claimedRow, score: 0 } : null;
  let claimedId: number | null = claimedCandidate?.id ?? null;

  // Klaim di batch sudah menaikkan inflight; lepaskan bila request berhenti
  // sebelum sampai upstream (auth/guard gagal, model ditolak, budget habis, dll).
  const releaseClaimed = async (): Promise<void> => {
    if (claimedId === null) return;
    const id = claimedId;
    claimedId = null;
    claimedCandidate = null;
    await releaseInflight(env, id);
  };

  // Auth gateway + kill switch: settings sudah ikut batch pra-upstream.
  let clientKey;
  try {
    const auth = await authenticateGateway(c, settings);
    applyGatewayGuard(c, auth, settings);
    requireGatewayScope(auth, 'chat');
    clientKey = auth.kind === 'client' ? auth.row : null;
    if (clientKey && !keyAllowsModel(clientKey, alias)) {
      throw new AppError('FORBIDDEN', { model: alias, reason: 'model_not_allowed' });
    }
  } catch (err) {
    await releaseClaimed();
    throw err;
  }

  const mapping: ModelMapRow | null = routeConfig
    ? {
        alias: routeConfig.alias,
        provider_slug: routeConfig.provider_slug,
        upstream_model: routeConfig.upstream_model,
        tier: routeConfig.tier,
        cache_ttl: routeConfig.cache_ttl,
        enabled: routeConfig.mapping_enabled,
      }
    : null;
  if (!mapping || mapping.enabled !== 1) {
    await releaseClaimed();
    throw new AppError('MODEL_NOT_FOUND', { model: alias });
  }
  if (typeof mapping.upstream_model !== 'string' || mapping.upstream_model.trim().length === 0) {
    // Alias enabled tanpa upstream_model tidak bisa diteruskan: tolak sebagai
    // 404 MODEL_NOT_FOUND (tidak pernah mengirim alias sebagai model upstream).
    await releaseClaimed();
    throw new AppError('MODEL_NOT_FOUND', { model: alias, reason: 'upstream_model_null' });
  }
  const upstreamModel = mapping.upstream_model;
  const stream = payload.stream === true;
  const providerSlug = mapping.provider_slug;

  // Token bucket client key (M14): dikonsumsi setelah request lolos validasi
  // model & pesan, sebelum upstream. Habis -> 429 BUDGET + Retry-After detik.
  if (clientKey) {
    const bucket = await consumeClientKeyToken(env.DB, clientKey);
    if (!bucket.ok) {
      await releaseClaimed();
      c.header('Retry-After', String(bucket.retryAfter));
      // Fase 21 (M20): event webhook budget.warn.
      await enqueueWebhookEvent(env.DB, 'budget.warn', clientKey.label, {
        label: clientKey.label,
        reason: 'token_empty',
        retry_after: bucket.retryAfter,
        daily_cap: clientKey.daily_cap,
      });
      throw new AppError('BUDGET', { reason: 'token_empty', retry_after: bucket.retryAfter });
    }
  }

  const adapter = adapterFromRoute(routeConfig);
  const provider = providerFromRoute(routeConfig);
  if (!adapter || adapter.enabled !== 1 || !adapter.base_url || !provider) {
    await releaseClaimed();
    c.header('Retry-After', String(RETRY_AFTER_MIN));
    throw new AppError('NO_ACCOUNT', { provider_slug: providerSlug, reason: 'adapter_belum_siap' });
  }

  // Batas harian provider (M14): used today = jumlah used_today akun provider.
  // Bila cap tercapai, provider keluar dari kandidat -> 503 NO_ACCOUNT provider_cap.
  if (provider.daily_cap !== null) {
    const usedRow = await env.DB.prepare(
      'SELECT COALESCE(SUM(used_today), 0) AS used FROM accounts WHERE provider_slug = ?',
    )
      .bind(providerSlug)
      .first<{ used: number }>();
    if ((usedRow?.used ?? 0) >= provider.daily_cap) {
      await releaseClaimed();
      c.header('Retry-After', String(await retryAfterSeconds(env, providerSlug)));
      throw new AppError('NO_ACCOUNT', { provider_slug: providerSlug, reason: 'provider_cap' });
    }
  }

  // Cache (M15): hanya bila cache_ttl > 0, x-cache on/refresh, dan non-stream.
  const cacheMode = cacheModeFromHeader(c.req.header('x-cache'));
  const cacheEnabled = mapping.cache_ttl > 0 && cacheMode !== 'off' && !stream;
  const keyForCache = cacheEnabled ? await cacheKey(alias, messages, payload.temperature) : null;
  if (cacheEnabled && cacheMode === 'on' && keyForCache) {
    const hit = await getLiveCache(env.DB, keyForCache);
    if (hit) {
      await releaseClaimed();
      await touchCacheHit(env.DB, keyForCache);
      await recordEvent(env.DB, 'cache.hit', alias, {
        key: keyForCache,
        provider_slug: providerSlug,
        hits: hit.hits + 1,
      });
      return new Response(hit.body, {
        status: hit.status,
        headers: {
          'content-type': 'application/json',
          'x-cache': 'hit',
          'x-router-provider': providerSlug,
        },
      });
    }
  }

  // Circuit breaker (M14): provider open tidak boleh masuk kandidat.
  // Fase 39: state circuit sudah ikut di JOIN query rute -> tidak perlu query lagi
  // selama state closed (hanya open/half_open yang menyentuh DB).
  const permit = await claimCircuitPermit(env.DB, providerSlug, routeConfig?.circuit_state ?? null);
  if (permit === null) {
    await releaseClaimed();
    await throwCircuitOpen(c, env.DB, providerSlug);
  }

  // Pool kandidat luas (bukan hanya 5) baru dibaca bila diperlukan: klaim
  // batch kosong atau akun pertama gagal (failover). Sticky diurutkan di JS.
  const loadCandidates = async (): Promise<CandidateRow[]> => {
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `SELECT a.id, a.alias, a.provider_slug, a.access_token, a.refresh_token, a.state, a.health,
                a.used_today, a.daily_quota, a.max_concurrency, a.inflight, a.cooldown_until,
                a.last_used, p.score AS score
           FROM accounts a
           JOIN providers p ON p.slug = a.provider_slug
          WHERE ${ELIGIBLE_WHERE}
          ORDER BY p.score DESC, a.used_today ASC, COALESCE(a.last_used, '') ASC
          LIMIT 60`,
      ).bind(alias),
    ];
    if (sessionHash) {
      statements.push(
        env.DB.prepare(
          `SELECT account_id FROM sticky
            WHERE session_hash = ?
              AND provider_slug = (SELECT provider_slug FROM model_map WHERE alias = ?)
              AND expires_at > datetime('now')`,
        ).bind(sessionHash, alias),
      );
    }
    const results = await env.DB.batch(statements);
    let rows = (results[0]?.results ?? []) as unknown as CandidateRow[];
    if (sessionHash) {
      const pinnedRow = (results[1]?.results?.[0] ?? null) as { account_id: number } | null;
      if (pinnedRow) {
        const found = rows.find((row) => row.id === pinnedRow.account_id);
        if (found) rows = [found, ...rows.filter((row) => row.id !== found.id)];
      }
    }
    return rows;
  };
  let candidates: CandidateRow[] = [];
  let candidatesLoaded = false;
  if (!claimedCandidate) {
    candidates = await loadCandidates();
    candidatesLoaded = true;
    if (candidates.length === 0) {
      c.header('Retry-After', String(await retryAfterSeconds(env, providerSlug)));
      throw new AppError('NO_ACCOUNT', { provider_slug: providerSlug });
    }
  }

  // Body upstream identik untuk semua percobaan akun: bangun & stringify sekali.
  const bodyText =
    adapter.stream_style === 'responses'
      ? buildResponsesBody(adapter, upstreamModel, payload)
      : buildChatBody(adapter, upstreamModel, payload);

  // Pool kandidat luas (bukan hanya 5) supaya request paralel bisa mengklaim
  // akun berbeda saat banyak akun sibuk (inflight_full) tanpa saling menjegal.
  let attempt = 0;
  // Kategori kegagalan request ini: 5xx/timeout -> ALL_FAILED (502),
  // hanya 429 -> NO_ACCOUNT reason=all_throttled (503).
  let sawServer = false;
  let sawThrottle = false;
  let lastFailure: CircuitFailure | null = null;
  const triedIds = new Set<number>();
  let nextClaimed: CandidateRow | null = claimedCandidate;
  let cursor = 0;
  for (;;) {
    if (attempt >= MAX_ATTEMPTS) break;
    let candidate: CandidateRow | null = null;
    if (nextClaimed) {
      candidate = nextClaimed;
      nextClaimed = null;
      triedIds.add(candidate.id);
    } else {
      if (!candidatesLoaded) {
        candidates = await loadCandidates();
        candidatesLoaded = true;
      }
      while (cursor < candidates.length) {
        const row = candidates[cursor];
        cursor += 1;
        if (!triedIds.has(row.id)) {
          candidate = row;
          triedIds.add(row.id);
          break;
        }
      }
    }
    if (!candidate) break;
    let claimedOk = false;
    if (claimedId !== null && candidate.id === claimedId) {
      // Klaim kandidat teratas sudah dilakukan atomik di batch pra-upstream.
      claimedId = null;
      claimedOk = true;
    } else {
      const claimed = await env.DB.prepare(
        'UPDATE accounts SET inflight = inflight + 1 WHERE id = ? AND inflight < max_concurrency',
      )
        .bind(candidate.id)
        .run();
      claimedOk = Number(claimed.meta.changes ?? 0) > 0;
    }
    if (!claimedOk) {
      await logRequest(env, {
        alias,
        provider_slug: candidate.provider_slug,
        account_id: candidate.id,
        attempt: attempt + 1,
        status: null,
        latency_ms: 0,
        prompt_tokens: null,
        completion_tokens: null,
        err: 'inflight_full',
      });
      continue;
    }
    attempt += 1;
    const outcome = await attemptAccount({
      env,
      candidate,
      adapter,
      provider,
      alias,
      upstreamModel,
      bodyText,
      stream,
      attempt,
      sessionHash,
      circuitPermit: permit,
    });
    if (outcome.kind === 'result') {
      if (permit === 'half_open' && outcome.status >= 400) {
        // 4xx tidak dihitung circuit: lepaskan kunci probe agar bisa dicoba lagi.
        await releaseHalfOpenProbe(env.DB, providerSlug);
      }
      if (
        cacheEnabled &&
        keyForCache &&
        outcome.status >= 200 &&
        outcome.status < 300 &&
        typeof outcome.body === 'string'
      ) {
        await putCache(env.DB, {
          key: keyForCache,
          provider_slug: providerSlug,
          body: outcome.body,
          status: outcome.status,
          ttl: mapping.cache_ttl,
        });
      }
      const response = new Response(outcome.body, {
        status: outcome.status,
        headers: {
          'content-type': outcome.contentType,
          'x-router-provider': outcome.headers.provider,
          'x-router-attempts': String(outcome.headers.attempts),
          'x-router-account': outcome.headers.account,
        },
      });
      return response;
    }
    if (outcome.category === 'server') {
      sawServer = true;
      if (outcome.failure) lastFailure = outcome.failure;
    }
    if (outcome.category === 'throttled') sawThrottle = true;
    // Probe half_open yang gagal karena status tak terhitung circuit (401/429)
    // harus melepas kunci probe-nya agar bisa dicoba lagi.
    if (permit === 'half_open') {
      await releaseHalfOpenProbe(env.DB, providerSlug);
    }
    // Circuit terbuka oleh kegagalan barusan: provider keluar dari kandidat,
    // hentikan percobaan ke akun lain. Hanya kegagalan server (5xx/timeout)
    // yang bisa mengubah circuit; 429/403/401 tidak perlu query state lagi.
    if (outcome.category === 'server') {
      const after = await env.DB.prepare('SELECT state FROM circuits WHERE provider_slug = ?')
        .bind(providerSlug)
        .first<{ state: string }>();
      if (after && after.state === 'open') break;
    }
  }

  // Jaring aman: klaim batch yang tidak sempat dipakai tetap dilepas.
  await releaseClaimed();
  if (permit === 'half_open') {
    // Tidak ada outcome yang menutup/membuka circuit (mis. semua inflight_full).
    await releaseHalfOpenProbe(env.DB, providerSlug);
  }

  // Circuit mungkin dibuka oleh kegagalan di atas: laporkan NO_ACCOUNT
  // beserta status/kode error upstream terakhir agar penyebabnya jelas.
  const circuit = await env.DB.prepare('SELECT state FROM circuits WHERE provider_slug = ?')
    .bind(providerSlug)
    .first<{ state: string }>();
  if (circuit && circuit.state === 'open') {
    await throwCircuitOpen(c, env.DB, providerSlug);
  }
  // Percobaan habis. Bila ada kegagalan 5xx/timeout -> ALL_FAILED (502).
  if (sawServer) {
    const failure = lastFailure ?? (await readLastCircuitFailure(env.DB, providerSlug));
    throw new AppError(
      'ALL_FAILED',
      {
        provider_slug: providerSlug,
        attempts: attempt,
        last_error: failure?.err ?? null,
        last_upstream_status: failure?.status ?? null,
        last_upstream_code: failure?.upstream_code ?? null,
        last_upstream_message: failure?.upstream_message ?? null,
      },
      undefined,
      `all upstream attempts failed${failureSuffix(failure)}`,
    );
  }
  // Hanya 429 (throttle) -> NO_ACCOUNT all_throttled (503) + Retry-After.
  if (sawThrottle) {
    c.header('Retry-After', String(await retryAfterSeconds(env, providerSlug)));
    throw new AppError('NO_ACCOUNT', { provider_slug: providerSlug, reason: 'all_throttled' });
  }
  // Kegagalan lain (401/inflight): laporkan sisa akun yang eligible.
  const remaining = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM accounts
      WHERE provider_slug = ?
        AND state IN ('warm','active') AND health = 'ok'
        AND used_today < daily_quota
        AND (cooldown_until IS NULL OR cooldown_until < datetime('now'))
        AND inflight < max_concurrency
        AND COALESCE(access_token, refresh_token) IS NOT NULL`,
  )
    .bind(providerSlug)
    .first<{ n: number }>();
  if (!remaining || remaining.n === 0) {
    c.header('Retry-After', String(await retryAfterSeconds(env, providerSlug)));
    throw new AppError('NO_ACCOUNT', { provider_slug: providerSlug });
  }
  throw new AppError('ALL_FAILED', { attempts: attempt });
}
