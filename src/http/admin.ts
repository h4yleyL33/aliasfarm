import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../env.js';
import { bearerToken, timingSafeEqual } from '../lib/secure.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  verifySessionToken,
} from '../lib/session.js';
import { AppError, errorEnvelope } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { TokenBucketLimiter, clientIpFromHeaders } from '../lib/ratelimit.js';
import {
  optionalBool,
  optionalEnum,
  optionalInt,
  optionalIntOrNull,
  optionalString,
  readJsonObject,
  requireEnum,
  requireInt,
  requireIntParam,
  requireString,
  type Json,
} from '../lib/validate.js';
import { isValidDomain, normalizeDomain, parseMailDomains } from '../lib/mail.js';
import {
  ACCOUNT_HEALTH,
  ACCOUNT_STATES,
  createAccount,
  getAccount,
  listAccounts,
  listEligibleAccounts,
  resetUsedToday,
  revealAccountSecrets,
  setAccountPersona,
  toPublicAccount,
  transitionAccount,
  updateAccount,
  verifyAccountTotp,
  type AccountWarmupPatch,
} from '../modules/accounts.js';
import {
  createPersona,
  deletePersona,
  getPersona,
  listPersonas,
  personaUsage,
  updatePersona,
  type PersonaPatch,
} from '../modules/personas.js';
import {
  PROVIDER_STATUSES,
  TRIAL_KINDS,
  createProvider,
  deleteProvider,
  getProvider,
  listProviders,
  providerUsage,
  toPublicProvider,
  updateProvider,
  type ProviderPatch,
} from '../modules/providers.js';
import {
  DOMAIN_ROLES,
  checkDomain,
  createDomain,
  deleteDomain,
  domainSummary,
  getDomain,
  listDomains,
  previewDomain,
  toPublicDomain,
  updateDomain,
} from '../modules/domains.js';
import { backfillRecovery, createAlias } from '../modules/aliases.js';
import { getLatestOtp } from '../modules/mail.js';
import {
  PRIORITY_FIELDS,
  createParser,
  listParsers,
  toPublicParser,
  updateParser,
  type ParserPatch,
  type PriorityField,
} from '../modules/parsers.js';
import {
  AUTH_STYLES,
  createAdapter,
  deleteAdapter,
  encodeExtraBody,
  encodeExtraHeaders,
  getAdapter,
  isAllowedBaseUrl,
  listAdapters,
  parseExtraBody,
  parseExtraHeaders,
  testAdapter,
  toPublicAdapter,
  updateAdapter,
  type AdapterPatch,
  type AuthStyle,
  type CreateAdapterInput,
} from '../modules/adapters.js';
import {
  MODEL_TIERS,
  createModelMap,
  listModelMap,
  toPublicModelMap,
  updateModelMap,
  type ModelTier,
} from '../modules/model-map.js';
import { getOverview, setFlags, type FlagsPatch } from '../modules/dashboard.js';
import { purgeApply, purgeDryRun } from '../modules/purge.js';
import {
  buildExport,
  decryptBackupBytes,
  importExport,
  runBackup,
  type BackupKind,
} from '../modules/backup.js';
import {
  ALERTS_DEFAULT_LIMIT,
  ALERTS_MAX_LIMIT,
  ALERT_SEVERITIES,
  getAlert,
  listAlerts,
  recordAlert,
  silenceAlert,
  type AlertSeverity,
} from '../modules/alerts.js';
import { closeIncident, createIncident, listIncidents } from '../modules/incidents.js';
import {
  DEFAULT_COOLDOWN_MINUTES,
  MAX_COOLDOWN_MINUTES,
  MIN_COOLDOWN_MINUTES,
  assignAssets,
  createCard,
  createPhone,
  deleteCard,
  deletePhone,
  getCard,
  getPhone,
  listCards,
  listPhones,
  suggestCards,
  suggestPhones,
  toPublicCard,
  toPublicPhone,
  updateCard,
  updatePhone,
  type CardInput,
  type PhoneInput,
} from '../modules/assets.js';
import { addCredit, burnReport, creditHistory, lowCreditReport } from '../modules/credits.js';
import { runAbliteratedRefill } from '../modules/refill.js';
import {
  SIGNUP_BATCH_MAX,
  SIGNUP_JOBS_LIST_DEFAULT,
  SIGNUP_JOBS_LIST_MAX,
  claimSignupJob,
  completeSignupJob,
  createSignupJobs,
  listSignupJobs,
  retrySignupJob,
  updateSignupJobProgress,
} from '../modules/signup-jobs.js';
import { listRescue, patchRescue } from '../modules/rescue.js';
import {
  WEBHOOK_EVENTS,
  createWebhook,
  deleteWebhook,
  isAllowedWebhookUrl,
  listDlq,
  listWebhooks,
  patchWebhook,
  replayDlq,
  type WebhookCreateInput,
} from '../modules/webhooks.js';
import {
  COHORT_CSV_HEADER,
  COST_CSV_HEADER,
  COST_DEFAULT_DAYS,
  cohortCsv,
  cohortReport,
  costCsv,
  costReport,
} from '../modules/reports.js';
import { probeAccountNow } from '../modules/probes.js';
import { listCircuits, resetCircuit } from '../modules/circuits.js';
import { clearCache } from '../modules/cache.js';
import { rotateStatus, rotateVaultKey } from '../modules/vault-rotate.js';
import { rotateRouterKey, routerKeyStatus } from '../modules/router-key.js';
import {
  createClientKey,
  listClientKeys,
  normalizeModelAllow,
  normalizeScopes,
  revokeClientKey,
  type ClientKeyRow,
} from '../modules/client-keys.js';

export type AppEnv = {
  Bindings: Env;
  Variables: { bodyBytes: Uint8Array; clientKey?: ClientKeyRow | null };
};

/**
 * Admin API â€” RUTE MESIN. Semua rute di sini wajib `API_KEY` lewat header
 * `x-api-key: <API_KEY>` atau `Authorization: Bearer <API_KEY>` (keduanya
 * dibandingkan waktu-konstan). Cookie sesi dashboard TIDAK diterima di rute
 * mesin; cookie hanya sah di rute dashboard (app `dashboard` di bawah).
 * Semua kegagalan input menjadi VALIDATION dengan `detail.field`.
 */
export const admin = new Hono<AppEnv>();

/**
 * Fase 24: rate limit rute admin (token bucket per IP, in-memory per isolate).
 * Dijalankan SEBELUM auth supaya burst request tanpa kredensial pun dibatasi.
 * Habis -> 429 BUDGET (envelope sama) + header Retry-After.
 */
const ADMIN_RATE_LIMIT_CAPACITY = 120;
const ADMIN_RATE_LIMIT_REFILL_PER_SECOND = 20;
const adminRateLimiter = new TokenBucketLimiter(
  ADMIN_RATE_LIMIT_CAPACITY,
  ADMIN_RATE_LIMIT_REFILL_PER_SECOND,
);

admin.use('*', async (c, next) => {
  const decision = adminRateLimiter.consume(clientIpFromHeaders(c.req.raw.headers));
  c.header('X-RateLimit-Limit', String(decision.limit));
  c.header('X-RateLimit-Remaining', String(decision.remaining));
  if (!decision.allowed) {
    c.header('Retry-After', String(decision.retryAfterSeconds));
    const error = new AppError('BUDGET', {
      reason: 'admin_rate_limit',
      retry_after: decision.retryAfterSeconds,
    });
    return c.json(errorEnvelope(error), 429 as ContentfulStatusCode);
  }
  await next();
});

/**
 * Auth rute mesin: `x-api-key` atau Bearer, keduanya wajib cocok dengan
 * `API_KEY`. Cookie sesi ditolak (401) supaya automasi dan operator manusia
 * tidak tercampur.
 */
admin.use('*', async (c, next) => {
  const headerKey = c.req.header('x-api-key');
  const token =
    headerKey !== undefined && headerKey.length > 0
      ? headerKey
      : bearerToken(c.req.header('authorization'));
  if (!token || !(await timingSafeEqual(token, c.env.API_KEY))) {
    throw new AppError('UNAUTHORIZED');
  }
  await next();
});

/**
 * Dashboard API â€” RUTE DASHBOARD. Hanya cookie sesi `af_session` yang valid
 * (hasil `POST /api/login`); header `x-api-key`/Bearer tidak diterima. Mutasi
 * (non-GET/HEAD/OPTIONS) wajib `x-csrf` yang cocok dengan cookie `af_csrf`
 * (403 FORBIDDEN bila tidak). Middleware ini juga dipakai rute `/api/logout`
 * dan `/api/stream` di router.ts.
 */
export const dashboardAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!(await verifySessionToken(c.env.API_KEY, token))) {
    throw new AppError('UNAUTHORIZED');
  }
  const method = c.req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const cookieCsrf = getCookie(c, CSRF_COOKIE);
    const headerCsrf = c.req.header('x-csrf');
    if (!cookieCsrf || !headerCsrf || !(await timingSafeEqual(cookieCsrf, headerCsrf))) {
      throw new AppError('FORBIDDEN', { reason: 'csrf' });
    }
  }
  await next();
};

export const dashboard = new Hono<AppEnv>();

dashboard.use('*', dashboardAuth);

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const URL_RE = /^https?:\/\/[^\s]+$/i;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function ensureUrl(field: string, value: string | null | undefined): void {
  if (value === null || value === undefined) return;
  if (!URL_RE.test(value)) throw new AppError('VALIDATION', { field });
}

const UTC_DESIGNATOR_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Fase 24: timestamp yang dikirim operator dengan zona waktu dinormalisasi ke
 * UTC (`YYYY-MM-DD HH:MM:SS`). String tanpa zona dianggap sudah UTC dan
 * dipertahankan apa adanya (kompatibel fixture lama).
 */
function normalizeUtcDatetime(field: string, value: string | null | undefined): string | null | undefined {
  if (value === null || value === undefined) return value;
  if (value.length === 0 || !DATETIME_RE.test(value)) {
    throw new AppError('VALIDATION', { field });
  }
  if (!UTC_DESIGNATOR_RE.test(value)) return value;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new AppError('VALIDATION', { field });
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

// ---------- Handler bersama: rute mesin & dashboard (Fase 12 closure) ----------
// Satu sumber kebenaran untuk operasi yang dipakai kedua app, supaya validasi
// dan bentuk respons tidak pernah berbeda antara rute mesin dan dashboard.

async function accountsListHandler(c: Context<AppEnv>): Promise<Response> {
  const rows = await listAccounts(c.env.DB);
  const accounts = rows.map(toPublicAccount);
  return c.json({ accounts, count: accounts.length });
}

async function accountRevealHandler(c: Context<AppEnv>): Promise<Response> {
  const id = requireIntParam(c.req.param('id'));
  const field = (c.req.query('field') ?? 'password').toLowerCase();
  if (field !== 'password' && field !== 'totp' && field !== 'backup_codes') {
    throw new AppError('VALIDATION', { field: 'field' });
  }
  const secrets = await revealAccountSecrets(c.env, id, field);
  return c.json({ id, ...secrets });
}

async function modelMapListHandler(c: Context<AppEnv>): Promise<Response> {
  const rows = await listModelMap(c.env.DB);
  const models = rows.map(toPublicModelMap);
  return c.json({ models, count: models.length });
}

async function modelMapCreateHandler(c: Context<AppEnv>): Promise<Response> {
  const body = readJsonObject(c.get('bodyBytes'));
  const alias = requireString(body, 'alias', { min: 3, max: 120 });
  const providerSlug = requireString(body, 'provider_slug', { min: 1, max: 40 }).toLowerCase();
  if (!SLUG_RE.test(providerSlug)) throw new AppError('VALIDATION', { field: 'provider_slug' });
  const upstreamModel = requireString(body, 'upstream_model', { min: 1, max: 200 });
  const tier = optionalEnum(body, 'tier', MODEL_TIERS) ?? 'standard';
  const cacheTtl = optionalInt(body, 'cache_ttl', { min: 0, max: 86400 }) ?? 0;
  const model = await createModelMap(c.env.DB, {
    alias,
    provider_slug: providerSlug,
    upstream_model: upstreamModel,
    tier: tier as ModelTier,
    cache_ttl: cacheTtl,
  });
  return c.json({ model }, 201 as ContentfulStatusCode);
}

async function modelMapPatchHandler(c: Context<AppEnv>): Promise<Response> {
  const provider = (c.req.param('provider') ?? '').toLowerCase();
  const model = c.req.param('model') ?? '';
  if (!SLUG_RE.test(provider) || model.length === 0 || model.length > 80) {
    throw new AppError('VALIDATION', { field: 'alias' });
  }
  const body = readJsonObject(c.get('bodyBytes'));
  const enabled = optionalBool(body, 'enabled');
  const upstreamRaw = optionalString(body, 'upstream_model', { min: 1, max: 200 });
  if (upstreamRaw === null) throw new AppError('VALIDATION', { field: 'upstream_model' });
  const upstreamModel = upstreamRaw;
  const tier = optionalEnum(body, 'tier', MODEL_TIERS);
  const cacheTtl = optionalInt(body, 'cache_ttl', { min: 0, max: 86400 });
  if (enabled === undefined && upstreamModel === undefined && tier === undefined && cacheTtl === undefined) {
    throw new AppError('VALIDATION', { field: 'body' });
  }
  const updated = await updateModelMap(c.env.DB, `${provider}/${model}`, {
    enabled,
    upstream_model: upstreamModel,
    tier: tier as ModelTier | undefined,
    cache_ttl: cacheTtl,
  });
  return c.json({ model: updated });
}

async function adaptersListHandler(c: Context<AppEnv>): Promise<Response> {
  const rows = await listAdapters(c.env.DB);
  const adapters = rows.map(toPublicAdapter);
  return c.json({ adapters, count: adapters.length });
}

async function adaptersCreateHandler(c: Context<AppEnv>): Promise<Response> {
  const body = readJsonObject(c.get('bodyBytes'));
  const providerSlug = requireString(body, 'provider_slug', { min: 1, max: 40 }).toLowerCase();
  if (!SLUG_RE.test(providerSlug)) throw new AppError('VALIDATION', { field: 'provider_slug' });
  const fields = readAdapterFields(body, true);
  const style = fields.auth_style as AuthStyle;
  const authName = fields.auth_name ?? null;
  if ((style === 'header' || style === 'query') && (authName === null || authName.length === 0)) {
    throw new AppError('VALIDATION', { field: 'auth_name' });
  }
  try {
    const adapter = await createAdapter(c.env.DB, {
      provider_slug: providerSlug,
      base_url: fields.base_url as string,
      auth_style: style,
      auth_name: authName,
      extra_headers: fields.extra_headers ?? null,
      extra_body: fields.extra_body ?? null,
      stream_style: fields.stream_style ?? null,
      timeout_ms: fields.timeout_ms as number,
      enabled: fields.enabled ?? false,
      notes: fields.notes ?? null,
    });
    return c.json({ adapter }, 201 as ContentfulStatusCode);
  } catch (error) {
    if (error instanceof AppError && error.code === 'NEED_TEST') {
      throw new AppError('NEED_TEST', { field: 'enabled' });
    }
    throw error;
  }
}

async function adaptersPatchHandler(c: Context<AppEnv>): Promise<Response> {
  const slug = (c.req.param('slug') ?? '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const existing = await getAdapter(c.env.DB, slug);
  if (!existing) throw new AppError('NOT_FOUND');
  const body = readJsonObject(c.get('bodyBytes'));
  const patch = readAdapterFields(body, false);
  const adapter = await updateAdapter(c.env.DB, slug, patch);
  if (!adapter) throw new AppError('NOT_FOUND');
  return c.json({ adapter });
}

async function adaptersTestHandler(c: Context<AppEnv>): Promise<Response> {
  const slug = (c.req.param('slug') ?? '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const tested = await testAdapter(c.env.DB, slug);
  if (!tested) throw new AppError('NOT_FOUND');
  return c.json({
    adapter: {
      provider_slug: tested.adapter.provider_slug,
      last_test_at: tested.adapter.last_test_at,
      last_test_status: tested.adapter.last_test_status,
    },
    ...tested.result,
  });
}

// ---------- M1: personas ----------

function readPersonaPatch(body: Json, forCreate: boolean): PersonaPatch {
  const patch: PersonaPatch = {};
  if (forCreate) {
    patch.label = requireString(body, 'label', { min: 1, max: 80 });
    patch.full_name = requireString(body, 'full_name', { min: 1, max: 160 });
  } else {
    if ('label' in body) patch.label = requireString(body, 'label', { min: 1, max: 80 });
    if ('full_name' in body) patch.full_name = requireString(body, 'full_name', { min: 1, max: 160 });
  }
  if ('dob' in body) {
    const dob = optionalString(body, 'dob', { max: 10 });
    if (dob !== null && dob !== undefined && !DATE_RE.test(dob)) {
      throw new AppError('VALIDATION', { field: 'dob' });
    }
    patch.dob = dob ?? null;
  }
  if ('timezone' in body) patch.timezone = optionalString(body, 'timezone', { max: 60 }) ?? null;
  if ('locale' in body) patch.locale = optionalString(body, 'locale', { max: 40 }) ?? null;
  if ('ua' in body) patch.ua = optionalString(body, 'ua', { max: 400 }) ?? null;
  if ('notes' in body) patch.notes = optionalString(body, 'notes', { max: 1000 }) ?? null;
  return patch;
}

admin.get('/personas', async (c) => {
  const personas = await listPersonas(c.env.DB);
  return c.json({ personas, count: personas.length });
});

admin.post('/personas', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const patch = readPersonaPatch(body, true);
  const persona = await createPersona(c.env.DB, {
    ...patch,
    label: patch.label as string,
    full_name: patch.full_name as string,
  });
  return c.json({ persona }, 201 as ContentfulStatusCode);
});

admin.get('/personas/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const persona = await getPersona(c.env.DB, id);
  if (!persona) throw new AppError('NOT_FOUND');
  const usage = await personaUsage(c.env.DB, id);
  return c.json({ persona, usage });
});

admin.patch('/personas/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const existing = await getPersona(c.env.DB, id);
  if (!existing) throw new AppError('NOT_FOUND');
  const patch = readPersonaPatch(readJsonObject(c.get('bodyBytes')), false);
  const persona = await updatePersona(c.env.DB, id, patch);
  if (!persona) throw new AppError('NOT_FOUND');
  return c.json({ persona });
});

admin.delete('/personas/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const existing = await getPersona(c.env.DB, id);
  if (!existing) throw new AppError('NOT_FOUND');
  await deletePersona(c.env.DB, id);
  return c.json({ deleted: true, id });
});

// ---------- M5/M8: accounts ----------

admin.get('/accounts', (c) => accountsListHandler(c));

// Harus sebelum `/accounts/:id` supaya "eligible" tidak dianggap id.
admin.get('/accounts/eligible', async (c) => {
  const rawProvider = c.req.query('provider');
  let provider: string | undefined;
  if (rawProvider !== undefined && rawProvider.trim() !== '') {
    provider = rawProvider.trim().toLowerCase();
    if (!SLUG_RE.test(provider)) throw new AppError('VALIDATION', { field: 'provider' });
  }
  const accounts = await listEligibleAccounts(c.env.DB, provider);
  return c.json(accounts);
});

admin.get('/accounts/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const row = await getAccount(c.env.DB, id);
  if (!row) throw new AppError('NOT_FOUND');
  return c.json({ account: toPublicAccount(row) });
});

admin.post('/accounts', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const alias = requireString(body, 'alias', { min: 3, max: 254 });
  if (!/^[^@\s]+@[^@\s]+$/.test(alias)) throw new AppError('VALIDATION', { field: 'alias' });
  const providerSlug = requireString(body, 'provider_slug', { min: 1, max: 40 }).toLowerCase();
  if (!SLUG_RE.test(providerSlug)) {
    throw new AppError('VALIDATION', { field: 'provider_slug' });
  }
  const email = requireString(body, 'email', { min: 3, max: 254 });

  const state = optionalEnum(body, 'state', ACCOUNT_STATES) ?? 'created';
  const health = optionalEnum(body, 'health', ACCOUNT_HEALTH) ?? 'unknown';

  // password & TOTP selalu dibuat Worker; klien tidak boleh mengirim rahasia.
  if ('password' in body || 'totp_secret' in body) {
    throw new AppError('VALIDATION', { field: 'secrets' });
  }

  const { account, secrets } = await createAccount(c.env, {
    alias,
    provider_slug: providerSlug,
    email,
    persona_id: optionalInt(body, 'persona_id', { min: 1 }) ?? null,
    state,
    health,
    with_password: true,
    with_totp: true,
    with_backup_codes: true,
  });

  // Rahasia hanya muncul di respons pembuatan ini, sekali. Setelah itu hanya
  // lewat `POST /api/accounts/:id/reveal`.
  return c.json({ account, secrets }, 201 as ContentfulStatusCode);
});

/** Fase 5: PATCH boleh mengubah persona_id, warmup_day, daily_quota, max_concurrency. */
admin.patch('/accounts/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const hasPersona = 'persona_id' in body;
  const patch: AccountWarmupPatch = {};

  let personaId: number | null = null;
  if (hasPersona) {
    const raw = body.persona_id;
    if (raw === null) personaId = null;
    else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) personaId = raw;
    else throw new AppError('VALIDATION', { field: 'persona_id' });
  }
  if ('warmup_day' in body) {
    const value = optionalInt(body, 'warmup_day', { min: 1, max: 31 });
    if (value === undefined) throw new AppError('VALIDATION', { field: 'warmup_day' });
    patch.warmup_day = value;
  }
  if ('daily_quota' in body) {
    const value = optionalIntOrNull(body, 'daily_quota', { min: 0, max: 1_000_000 });
    patch.daily_quota = value ?? null;
  }
  if ('max_concurrency' in body) {
    const value = optionalInt(body, 'max_concurrency', { min: 1, max: 10_000 });
    if (value === undefined) throw new AppError('VALIDATION', { field: 'max_concurrency' });
    patch.max_concurrency = value;
  }

  if (!hasPersona && Object.keys(patch).length === 0) {
    throw new AppError('VALIDATION', { field: 'body' });
  }

  const existing = await getAccount(c.env.DB, id);
  if (!existing) throw new AppError('NOT_FOUND');

  if (hasPersona) {
    const updated = await setAccountPersona(c.env.DB, id, personaId ?? null);
    if (!updated) throw new AppError('NOT_FOUND');
  }
  const account = await updateAccount(c.env.DB, id, patch);
  if (!account) throw new AppError('NOT_FOUND');
  return c.json({ account });
});

/** Fase 7 (M9): jalankan satu probe sekarang untuk akun ini. */
admin.post('/accounts/:id/probe', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const result = await probeAccountNow(c.env, id);
  return c.json(result);
});

/** Fase 5: satu-satunya rute manual transisi state (termasuk cooling/dormant). */
admin.post('/accounts/:id/transition', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const to = requireString(body, 'to', { min: 1, max: 20 });
  if (!(ACCOUNT_STATES as readonly string[]).includes(to)) {
    throw new AppError('VALIDATION', { field: 'to' });
  }
  const reason = optionalString(body, 'reason', { max: 200 }) ?? null;
  const result = await transitionAccount(c.env.DB, id, to, reason);
  if (!result) throw new AppError('NOT_FOUND');
  return c.json({ account: result.account, from: result.from, to: result.to });
});

admin.post('/accounts/:id/reveal', (c) => accountRevealHandler(c));

admin.post('/accounts/:id/verify-totp', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const code = requireString(body, 'code', { min: 6, max: 8 });
  if (!/^\d{6,8}$/.test(code)) throw new AppError('VALIDATION', { field: 'code' });
  const at = optionalInt(body, 'at', { min: 0 });
  const now = at ?? Math.floor(Date.now() / 1000);
  const valid = await verifyAccountTotp(c.env, id, code, now);
  return c.json({ id, at: now, valid });
});

// ---------- dev helpers (Fase 5) ----------

admin.post('/dev/reset-quota', async (c) => {
  const reset = await resetUsedToday(c.env.DB);
  return c.json({ reset });
});

// ---------- M12: providers ----------

function readProviderPatch(body: Json, forCreate: boolean): ProviderPatch {
  const patch: ProviderPatch = {};
  if (forCreate) patch.name = requireString(body, 'name', { min: 1, max: 80 });
  else if ('name' in body) patch.name = requireString(body, 'name', { min: 1, max: 80 });

  if ('signup_url' in body) {
    const value = optionalString(body, 'signup_url', { max: 500 }) ?? null;
    ensureUrl('signup_url', value);
    patch.signup_url = value;
  }
  if ('refresh_url' in body) {
    const value = optionalString(body, 'refresh_url', { max: 500 }) ?? null;
    ensureUrl('refresh_url', value);
    patch.refresh_url = value;
  }
  if ('health_url' in body) {
    const value = optionalString(body, 'health_url', { max: 500 }) ?? null;
    ensureUrl('health_url', value);
    patch.health_url = value;
  }
  if ('trial_kind' in body) patch.trial_kind = requireEnum(body, 'trial_kind', TRIAL_KINDS);
  if ('status' in body) patch.status = requireEnum(body, 'status', PROVIDER_STATUSES);

  const card = optionalBool(body, 'card_required');
  if (card !== undefined) patch.card_required = card;
  const phone = optionalBool(body, 'phone_required');
  if (phone !== undefined) patch.phone_required = phone;
  const totp = optionalBool(body, 'totp_required');
  if (totp !== undefined) patch.totp_required = totp;

  const credits = optionalIntOrNull(body, 'credits', { min: 0, max: 1_000_000_000 });
  if (credits !== undefined) patch.credits = credits;
  const windowDays = optionalIntOrNull(body, 'window_days', { min: 1, max: 3650 });
  if (windowDays !== undefined) patch.window_days = windowDays;
  const dailyCap = optionalIntOrNull(body, 'daily_cap', { min: 0, max: 1_000_000 });
  if (dailyCap !== undefined) patch.daily_cap = dailyCap;

  const score = optionalInt(body, 'score', { min: 0, max: 100 });
  if (score !== undefined) patch.score = score;
  const confidence = optionalInt(body, 'confidence', { min: 0, max: 100 });
  if (confidence !== undefined) patch.confidence = confidence;

  if ('reviewed_at' in body) {
    const value = optionalString(body, 'reviewed_at', { max: 40 }) ?? null;
    patch.reviewed_at = normalizeUtcDatetime('reviewed_at', value) ?? null;
  }
  if ('notes' in body) patch.notes = optionalString(body, 'notes', { max: 2000 }) ?? null;
  return patch;
}

admin.get('/providers', async (c) => {
  const rows = await listProviders(c.env.DB);
  const providers = rows.map(toPublicProvider);
  return c.json({ providers, count: providers.length });
});

function readProviderSlugParam(c: Context<AppEnv>): string {
  const slug = (c.req.param('slug') ?? '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  return slug;
}

admin.get('/providers/:slug', async (c) => {
  const slug = readProviderSlugParam(c);
  const row = await getProvider(c.env.DB, slug);
  if (!row) throw new AppError('NOT_FOUND');
  const usage = await providerUsage(c.env.DB, slug);
  return c.json({ provider: toPublicProvider(row), usage });
});

admin.post('/providers', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const slug = requireString(body, 'slug', { min: 1, max: 40 }).toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const patch = readProviderPatch(body, true);
  const provider = await createProvider(c.env.DB, {
    ...patch,
    slug,
    name: patch.name as string,
  });
  return c.json({ provider }, 201 as ContentfulStatusCode);
});

admin.patch('/providers/:slug', async (c) => {
  const slug = readProviderSlugParam(c);
  const existing = await getProvider(c.env.DB, slug);
  if (!existing) throw new AppError('NOT_FOUND');
  const patch = readProviderPatch(readJsonObject(c.get('bodyBytes')), false);
  const provider = await updateProvider(c.env.DB, slug, patch);
  if (!provider) throw new AppError('NOT_FOUND');
  return c.json({ provider });
});

admin.delete('/providers/:slug', async (c) => {
  const slug = readProviderSlugParam(c);
  const existing = await getProvider(c.env.DB, slug);
  if (!existing) throw new AppError('NOT_FOUND');
  await deleteProvider(c.env.DB, slug);
  return c.json({ deleted: true, slug });
});

// ---------- M3: domains ----------

admin.get('/domains', async (c) => {
  const served = parseMailDomains(c.env.MAIL_DOMAINS);
  const rows = await listDomains(c.env.DB);
  const domains = rows.map((row) => toPublicDomain(row, served.includes(row.domain)));
  const summary = await domainSummary(c.env.DB);
  return c.json({ domains, count: domains.length, summary });
});

admin.post('/domains', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const domain = normalizeDomain(requireString(body, 'domain', { min: 4, max: 253 }));
  if (!isValidDomain(domain)) throw new AppError('VALIDATION', { field: 'domain' });
  const role = optionalEnum(body, 'role', DOMAIN_ROLES) ?? 'primary';
  const row = await createDomain(c.env.DB, { domain, role });
  const served = parseMailDomains(c.env.MAIL_DOMAINS).includes(domain);
  return c.json({ domain: toPublicDomain(row, served) }, 201 as ContentfulStatusCode);
});

admin.patch('/domains/:id', async (c) => {
  const domain = normalizeDomain(c.req.param('id'));
  const existing = await getDomain(c.env.DB, domain);
  if (!existing) throw new AppError('NOT_FOUND');
  const body = readJsonObject(c.get('bodyBytes'));
  const patch: { role?: string; retired_at?: string | null } = {};
  const role = optionalEnum(body, 'role', DOMAIN_ROLES);
  if (role !== undefined) patch.role = role;
  if ('retired_at' in body) {
    const value = optionalString(body, 'retired_at', { max: 40 }) ?? null;
    patch.retired_at = normalizeUtcDatetime('retired_at', value) ?? null;
  }
  const row = await updateDomain(c.env.DB, domain, patch);
  if (!row) throw new AppError('NOT_FOUND');
  const served = parseMailDomains(c.env.MAIL_DOMAINS).includes(domain);
  return c.json({ domain: toPublicDomain(row, served) });
});

admin.post('/domains/check', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const domain = normalizeDomain(requireString(body, 'domain', { min: 4, max: 253 }));
  if (!isValidDomain(domain)) throw new AppError('VALIDATION', { field: 'domain' });
  const served = parseMailDomains(c.env.MAIL_DOMAINS).includes(domain);
  const result = await previewDomain(domain, served);
  return c.json(result);
});

admin.post('/domains/:id/check', async (c) => {
  const domain = normalizeDomain(c.req.param('id'));
  const served = parseMailDomains(c.env.MAIL_DOMAINS).includes(domain);
  const result = await checkDomain(c.env.DB, domain, served);
  return c.json(result);
});

admin.delete('/domains/:id', async (c) => {
  const domain = normalizeDomain(c.req.param('id'));
  const existing = await getDomain(c.env.DB, domain);
  if (!existing) throw new AppError('NOT_FOUND');
  await deleteDomain(c.env.DB, domain);
  return c.json({ deleted: true, domain });
});

// ---------- M3: aliases ----------

admin.post('/alias', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const created = await createAlias(c.env.DB, body);
  return c.json(created, 201 as ContentfulStatusCode);
});

admin.post('/alias/backfill-recovery', async (c) => {
  const result = await backfillRecovery(c.env.DB);
  return c.json(result);
});

/** Fase 13 (M11): purge & arsip â€” tanpa apply = dry-run, `?apply=1` = eksekusi. */
admin.post('/purge', async (c) => {
  if (c.req.query('apply') === '1') {
    const result = await purgeApply(c.env);
    return c.json(result);
  }
  const result = await purgeDryRun(c.env.DB);
  return c.json(result);
});

// ---------- M18: backup & DR (Fase 14) ----------

/**
 * Ekspor semua tabel: payload JSON dienkripsi AES-GCM (nonce 12 byte di
 * awal). `x-checksum` = SHA-256 byte ciphertext untuk /api/import.
 */
admin.get('/export', async (c) => {
  const exported = await buildExport(c.env);
  return c.body(exported.bytes, 200, {
    'content-type': 'application/octet-stream',
    'x-checksum': exported.checksum,
    'x-export-format': exported.payload.format,
    'x-export-encrypted': 'aes-256-gcm',
  });
});

/** Impor payload terenkripsi; wajib header `x-checksum` (SHA-256 ciphertext). Idempoten. */
admin.post('/import', async (c) => {
  const result = await importExport(c.env, c.get('bodyBytes'), c.req.header('x-checksum'));
  return c.json(result);
});

/**
 * Backup manual (operator/acceptance): `?kind=inc|full&at=<ISO>&prune=0|1`.
 * Dipakai juga untuk menyemai fixture retensi dengan `at` mundur + `prune=0`.
 */
admin.post('/backup', async (c) => {
  const kindRaw = c.req.query('kind') ?? 'full';
  if (kindRaw !== 'inc' && kindRaw !== 'full') throw new AppError('VALIDATION', { field: 'kind' });
  const atRaw = c.req.query('at');
  let at = new Date();
  if (atRaw !== undefined) {
    const parsed = new Date(atRaw);
    if (Number.isNaN(parsed.getTime())) throw new AppError('VALIDATION', { field: 'at' });
    at = parsed;
  }
  const prune = c.req.query('prune') !== '0';
  const result = await runBackup(c.env, kindRaw as BackupKind, at, { prune });
  return c.json(result);
});

// ---------- M16: alert & insiden (Fase 16) ----------

function parseQueryInt(raw: string | undefined, field: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new AppError('VALIDATION', { field });
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) throw new AppError('VALIDATION', { field });
  return value;
}

admin.get('/alerts', async (c) => {
  const since = c.req.query('since');
  const failedRaw = c.req.query('failed');
  const failed = failedRaw === '1' || failedRaw === 'true';
  const limit = parseQueryInt(c.req.query('limit'), 'limit', ALERTS_DEFAULT_LIMIT, 1, ALERTS_MAX_LIMIT);
  const alerts = await listAlerts(c.env.DB, {
    since: since && since.length > 0 ? since : undefined,
    failed,
    limit,
  });
  return c.json({ alerts, count: alerts.length, limit });
});

admin.post('/alerts', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const kind = requireString(body, 'kind', { min: 1, max: 80 });
  const severity = requireEnum(body, 'severity', ALERT_SEVERITIES) as AlertSeverity;
  const ref = optionalString(body, 'ref', { max: 200 }) ?? null;
  const dedupeKey = optionalString(body, 'dedupe_key', { max: 200 }) ?? null;
  const payload = 'body' in body ? body.body : undefined;
  const recorded = await recordAlert(c.env.DB, {
    kind,
    severity,
    ref,
    body: payload,
    dedupe_key: dedupeKey,
  });
  const alert = await getAlert(c.env.DB, recorded.id);
  return c.json({ alert, suppressed: recorded.suppressed, suppressed_count: recorded.suppressed_count }, 201 as ContentfulStatusCode);
});

admin.patch('/alerts/:id/silence', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const minutes = requireInt(body, 'minutes', { min: 1, max: 10080 });
  const alert = await silenceAlert(c.env.DB, id, minutes);
  return c.json({ alert });
});

admin.get('/incidents', async (c) => {
  const openOnly = c.req.query('open') === '1';
  const incidents = await listIncidents(c.env.DB, openOnly);
  return c.json({ incidents, count: incidents.length });
});

admin.post('/incidents', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const title = requireString(body, 'title', { min: 1, max: 200 });
  const severity = requireEnum(body, 'severity', ALERT_SEVERITIES) as AlertSeverity;
  const incident = await createIncident(c.env.DB, { title, severity });
  return c.json({ incident }, 201 as ContentfulStatusCode);
});

admin.patch('/incidents/:id/close', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const incident = await closeIncident(c.env.DB, id);
  return c.json({ incident });
});

// ---------- M4: OTP & parsers ----------

admin.get('/otp/:alias', async (c) => {
  const otp = await getLatestOtp(c.env.DB, c.req.param('alias'));
  return c.json(otp);
});

admin.get('/parsers', async (c) => {
  const rows = await listParsers(c.env.DB);
  const parsers = rows.map(toPublicParser);
  return c.json({ parsers, count: parsers.length });
});

admin.post('/parsers', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const providerSlug = requireString(body, 'provider_slug', { min: 1, max: 40 }).toLowerCase();
  if (!SLUG_RE.test(providerSlug)) throw new AppError('VALIDATION', { field: 'provider_slug' });
  if (!('regex' in body)) throw new AppError('VALIDATION', { field: 'regex' });
  const priority = optionalEnum(body, 'priority_field', PRIORITY_FIELDS) ?? 'any';
  const enabled = optionalBool(body, 'enabled');
  const row = await createParser(c.env.DB, {
    provider_slug: providerSlug,
    regex: body.regex,
    priority_field: priority as PriorityField,
    enabled,
  });
  return c.json({ parser: toPublicParser(row) }, 201 as ContentfulStatusCode);
});

admin.patch('/parsers/:slug', async (c) => {
  const slug = c.req.param('slug').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const body = readJsonObject(c.get('bodyBytes'));
  const patch: ParserPatch = {};
  if ('regex' in body) patch.regex = body.regex;
  if ('priority_field' in body) {
    patch.priority_field = requireEnum(body, 'priority_field', PRIORITY_FIELDS) as PriorityField;
  }
  if ('enabled' in body) {
    const enabled = optionalBool(body, 'enabled');
    if (enabled === undefined) throw new AppError('VALIDATION', { field: 'enabled' });
    patch.enabled = enabled;
  }
  const row = await updateParser(c.env.DB, slug, patch);
  if (!row) throw new AppError('NOT_FOUND');
  return c.json({ parser: toPublicParser(row) });
});

// ---------- M12 (Fase 6): adapters & model_map ----------

function readExtraHeaders(body: Json, forCreate: boolean): string | null | undefined {
  if (!(forCreate || 'extra_headers' in body)) return forCreate ? null : undefined;
  const value = body.extra_headers;
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const parsed = parseExtraHeaders(value);
    return JSON.stringify(parsed);
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return encodeExtraHeaders(value as Record<string, string>);
  }
  throw new AppError('VALIDATION', { field: 'extra_headers' });
}

function readExtraBody(body: Json, forCreate: boolean): string | null | undefined {
  if (!(forCreate || 'extra_body' in body)) return forCreate ? null : undefined;
  const value = body.extra_body;
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    parseExtraBody(value);
    return JSON.stringify(parseExtraBody(value));
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return encodeExtraBody(value as Record<string, unknown>);
  }
  throw new AppError('VALIDATION', { field: 'extra_body' });
}

function readAdapterFields(body: Json, forCreate: boolean): AdapterPatch {
  const out: AdapterPatch = {};
  if (forCreate || 'base_url' in body) {
    const baseUrl = requireString(body, 'base_url', { min: 1, max: 500 });
    if (!isAllowedBaseUrl(baseUrl)) throw new AppError('VALIDATION', { field: 'base_url' });
    out.base_url = baseUrl;
  }
  if (forCreate || 'auth_style' in body) {
    out.auth_style = requireEnum(body, 'auth_style', AUTH_STYLES) as AuthStyle;
  }
  if ('auth_name' in body) {
    out.auth_name = optionalString(body, 'auth_name', { max: 120 }) ?? null;
  } else if (forCreate) {
    out.auth_name = null;
  }
  const headers = readExtraHeaders(body, forCreate);
  if (headers !== undefined) out.extra_headers = headers;
  const extraBody = readExtraBody(body, forCreate);
  if (extraBody !== undefined) out.extra_body = extraBody;
  if ('stream_style' in body) {
    out.stream_style = optionalString(body, 'stream_style', { max: 40 }) ?? null;
  } else if (forCreate) {
    out.stream_style = null;
  }
  if (forCreate || 'timeout_ms' in body) {
    const raw = forCreate ? requireInt(body, 'timeout_ms', { min: 1000, max: 300000 }) : optionalInt(body, 'timeout_ms', { min: 1000, max: 300000 });
    if (raw === undefined) throw new AppError('VALIDATION', { field: 'timeout_ms' });
    out.timeout_ms = raw;
  }
  const enabled = optionalBool(body, 'enabled');
  if (enabled !== undefined) out.enabled = enabled;
  else if (forCreate) out.enabled = false;
  if ('notes' in body) {
    out.notes = optionalString(body, 'notes', { max: 2000 }) ?? null;
  } else if (forCreate) {
    out.notes = null;
  }
  return out;
}

admin.get('/adapters', (c) => adaptersListHandler(c));

admin.post('/adapters', (c) => adaptersCreateHandler(c));

admin.get('/adapters/:slug', async (c) => {
  const slug = c.req.param('slug').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const row = await getAdapter(c.env.DB, slug);
  if (!row) throw new AppError('NOT_FOUND');
  return c.json({ adapter: toPublicAdapter(row) });
});

admin.patch('/adapters/:slug', (c) => adaptersPatchHandler(c));

admin.delete('/adapters/:slug', async (c) => {
  const slug = c.req.param('slug').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  const existing = await getAdapter(c.env.DB, slug);
  if (!existing) throw new AppError('NOT_FOUND');
  await deleteAdapter(c.env.DB, slug);
  return c.json({ deleted: true, provider_slug: slug });
});

/** Kirim satu request minimal ke upstream; selalu 200 dengan hasil tes. */
admin.post('/adapters/:slug/test', (c) => adaptersTestHandler(c));

admin.post('/model_map', (c) => modelMapCreateHandler(c));

admin.get('/model_map', (c) => modelMapListHandler(c));

/** M15: editor model_map â€” ubah enabled / upstream_model / tier / cache_ttl. */
admin.patch('/model_map/:provider/:model', (c) => modelMapPatchHandler(c));

// ---------- M14/M15: circuit breaker & cache (Fase 9) ----------

admin.get('/circuits', async (c) => {
  const rows = await listCircuits(c.env.DB);
  const circuits = rows.map((row) => ({
    provider_slug: row.provider_slug,
    state: row.state,
    fails: row.fails,
    opened_at: row.opened_at,
  }));
  return c.json({ circuits, count: circuits.length });
});

admin.post('/circuits/:slug/reset', async (c) => {
  const slug = c.req.param('slug').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new AppError('VALIDATION', { field: 'slug' });
  await resetCircuit(c.env.DB, slug);
  const rows = await listCircuits(c.env.DB);
  const found = rows.find((row) => row.provider_slug === slug);
  return c.json({
    circuit: found
      ? { provider_slug: found.provider_slug, state: found.state, fails: found.fails, opened_at: found.opened_at }
      : { provider_slug: slug, state: 'closed', fails: 0, opened_at: null },
  });
});

admin.delete('/cache', async (c) => {
  const deleted = await clearCache(c.env.DB);
  return c.json({ deleted });
});

// ---------- M19: rotasi kunci & error handling (Fase 10) ----------

admin.post('/vault/rotate', async (c) => {
  const result = await rotateVaultKey(c.env, c.env.DB);
  return c.json(result);
});

admin.get('/vault/rotate', async (c) => {
  const result = await rotateStatus(c.env, c.env.DB);
  return c.json(result);
});

admin.post('/keys/rotate-router', async (c) => {
  const rotated = await rotateRouterKey(c.env, c.env.DB);
  return c.json(rotated);
});

admin.get('/keys/rotate-router', async (c) => {
  const status = await routerKeyStatus(c.env.DB);
  return c.json(status);
});

/** Jalur debug: lempar error mentah (bukan AppError) untuk menguji catch-all. */
admin.post('/internal/probe-500', async () => {
  const internal = new Error('ALIASFARM_INTERNAL_BOOM at src/http/admin.ts:1');
  internal.name = 'InternalSecretError';
  throw internal;
});

/**
 * Fase 13 (perbaikan): apply purge dengan ARCHIVE yang selalu gagal menulis.
 * Dipakai acceptance untuk membuktikan akun tetap ada, masuk `failed[]`, dan
 * tidak ada tombstone saat R2 gagal.
 */
admin.post('/internal/purge-apply-r2-fail', async (c) => {
  const failingArchive = {
    put: async () => {
      throw new Error('simulated R2 write failure');
    },
  } as unknown as R2Bucket;
  const result = await purgeApply(c.env, failingArchive);
  return c.json(result);
});

/** Fase 13: verifikasi objek R2 (khusus tes/support, Bearer API_KEY). */
admin.get('/internal/r2-check', async (c) => {
  const key = c.req.query('key');
  if (!key) throw new AppError('VALIDATION', { field: 'key' });
  const obj = await c.env.ARCHIVE.get(key);
  if (!obj) {
    return c.json({ exists: false, bytes: 0, sha256: null, metadata_sha256: null, row: null });
  }
  const buffer = await obj.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const sha256 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  let row: unknown = null;
  try {
    row = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    row = null;
  }
  return c.json({
    exists: true,
    bytes: obj.size,
    sha256,
    metadata_sha256: obj.customMetadata?.sha256 ?? null,
    row,
  });
});

/**
 * Fase 15 follow-up: tulis objek mentah ke BACKUP (fixture v1 backward compat
 * atau objek lain yang perlu diverifikasi). Body: {key, text}.
 */
admin.post('/internal/backup-put', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const key = requireString(body, 'key', { min: 1, max: 300 });
  const text = typeof body.text === 'string' ? body.text : '';
  if (key.endsWith('.manifest.json')) {
    await c.env.BACKUP.put(key, text, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  } else {
    await c.env.BACKUP.put(key, new TextEncoder().encode(text), {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  }
  return c.json({ key, bytes: new TextEncoder().encode(text).byteLength });
});

/** Fase 14: baca objek BACKUP (SQL/manifest) untuk verifikasi & drill. */
admin.get('/internal/backup-check', async (c) => {
  const key = c.req.query('key');
  if (!key) throw new AppError('VALIDATION', { field: 'key' });
  const obj = await c.env.BACKUP.get(key);
  if (!obj) {
    return c.json({ exists: false, bytes: 0, sha256: null, metadata_sha256: null, text: null, json: null });
  }
  const buffer = await obj.arrayBuffer();
  const rawBytes = new Uint8Array(buffer);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const sha256 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  let encrypted = false;
  let text: string | null = null;
  let json: unknown = null;
  if (key.endsWith('.manifest.json')) {
    text = new TextDecoder().decode(rawBytes);
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  } else {
    // Fase 15 follow-up: payload v1 (manifest tanpa `crypto`) dibaca apa adanya
    // tanpa dekripsi; payload v2 (manifest.crypto ada) didekripsi AES-GCM.
    let treatAsPlaintext = false;
    const manifestObj = await c.env.BACKUP.get(`${key}.manifest.json`);
    if (manifestObj) {
      try {
        const manifest = JSON.parse(await manifestObj.text()) as { crypto?: unknown; encrypted?: unknown };
        if (!manifest.crypto && manifest.encrypted !== true) treatAsPlaintext = true;
      } catch {
        // manifest rusak -> coba dekripsi lalu fallback plaintext
      }
    }
    if (treatAsPlaintext) {
      encrypted = false;
      text = new TextDecoder().decode(rawBytes);
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    } else {
      encrypted = true;
      try {
        const plain = await decryptBackupBytes(c.env, rawBytes);
        text = new TextDecoder().decode(plain);
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      } catch (error) {
        // Tanpa manifest (atau manifest rusak): heuristik v1 plaintext.
        if (!manifestObj) {
          encrypted = false;
          text = new TextDecoder().decode(rawBytes);
        } else {
          text = null;
          json = null;
          return c.json({
            exists: true,
            bytes: obj.size,
            sha256,
            metadata_sha256: obj.customMetadata?.sha256 ?? null,
            key,
            encrypted,
            text: null,
            json: null,
            decrypt_error: error instanceof AppError ? error.code : 'INTERNAL',
          });
        }
      }
    }
  }
  return c.json({
    exists: true,
    bytes: obj.size,
    sha256,
    metadata_sha256: obj.customMetadata?.sha256 ?? null,
    key,
    encrypted,
    text: c.req.query('text') === '0' ? null : text,
    json,
  });
});

/**
 * Fase 14: tandai drill restore selesai untuk satu backup
 * (`backups.drill_at = datetime('now')`). Dipanggil setelah restore ke DB
 * kosong terbukti cocok (jumlah baris per tabel + satu reveal).
 */
admin.post('/internal/backup-drill', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  if (key === '') throw new AppError('VALIDATION', { field: 'key' });
  const row = await c.env.DB.prepare('SELECT key, kind, size, sha256, created_at, drill_at FROM backups WHERE key = ?')
    .bind(key)
    .first<{ key: string; kind: string; size: number; sha256: string; created_at: string; drill_at: string | null }>();
  if (!row) throw new AppError('NOT_FOUND');
  // Fase 15 follow-up: verifikasi sha256 eksplisit bila klien menyertakannya.
  if (typeof body.sha256 === 'string' && body.sha256.length > 0) {
    const provided = body.sha256.trim().toLowerCase();
    if (provided !== row.sha256) {
      throw new AppError('CHECKSUM_MISMATCH', { expected: row.sha256, received: provided });
    }
  }
  await c.env.DB.prepare("UPDATE backups SET drill_at = datetime('now') WHERE key = ?").bind(key).run();
  const updated = await c.env.DB.prepare('SELECT key, kind, size, sha256, created_at, drill_at FROM backups WHERE key = ?')
    .bind(key)
    .first<{ key: string; kind: string; size: number; sha256: string; created_at: string; drill_at: string | null }>();
  await recordEvent(c.env.DB, 'backup.drill', key, { drill_at: updated?.drill_at ?? null });
  return c.json({ key, drill_at: updated?.drill_at ?? null, row: updated ?? null });
});

// ---------- M14: client key & pagar (Fase 11) ----------

admin.post('/client_keys', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const label = requireString(body, 'label', { min: 1, max: 100 });
  const scopes = normalizeScopes(body.scopes);
  const modelAllow = await normalizeModelAllow(c.env.DB, body.model_allow);
  const dailyCap = requireInt(body, 'daily_cap', { min: 1, max: 100000 });
  const created = await createClientKey(c.env.DB, {
    label,
    scopes,
    model_allow: modelAllow,
    daily_cap: dailyCap,
  });
  return c.json({ key: created.key, client_key: created }, 201 as ContentfulStatusCode);
});

admin.get('/client_keys', async (c) => {
  const clientKeys = await listClientKeys(c.env.DB);
  return c.json({ client_keys: clientKeys, count: clientKeys.length });
});

admin.delete('/client_keys/:key', async (c) => {
  const raw = c.req.param('key');
  const revoked = await revokeClientKey(c.env.DB, raw ?? '');
  if (!revoked) throw new AppError('NOT_FOUND');
  return c.json({ revoked: true, client_key: revoked });
});

// ---------- M15: dashboard (Fase 12) ----------
// Rute dashboard hanya ada di app `dashboard` (cookie-only + CSRF). `/logout`
// dan `/stream` didaftarkan di router.ts dengan `dashboardAuth`.

dashboard.get('/overview', async (c) => {
  return c.json(await getOverview(c.env.DB));
});

dashboard.patch('/flags', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const patch: FlagsPatch = {};
  for (const key of ['router_enabled', 'purge_enabled', 'maintenance'] as const) {
    const value = optionalBool(body, key);
    if (value !== undefined) patch[key] = value;
  }
  const flags = await setFlags(c.env.DB, patch);
  return c.json({ flags });
});

dashboard.get('/accounts', (c) => accountsListHandler(c));

dashboard.post('/accounts/:id/reveal', (c) => accountRevealHandler(c));

dashboard.get('/model_map', (c) => modelMapListHandler(c));

dashboard.post('/model_map', (c) => modelMapCreateHandler(c));

dashboard.patch('/model_map/:provider/:model', (c) => modelMapPatchHandler(c));

dashboard.get('/adapters', (c) => adaptersListHandler(c));

dashboard.post('/adapters', (c) => adaptersCreateHandler(c));

dashboard.patch('/adapters/:slug', (c) => adaptersPatchHandler(c));

dashboard.post('/adapters/:slug/test', (c) => adaptersTestHandler(c));
dashboard.get('/rescue', (c) => rescueListHandler(c));
dashboard.patch('/rescue/:id', (c) => rescuePatchHandler(c));

// ---------- Fase 34: antrean signup TokenRouter (agen lokal) ----------

dashboard.get('/signup-jobs', async (c) => {
  const limit = parseQueryInt(
    c.req.query('limit'),
    'limit',
    SIGNUP_JOBS_LIST_DEFAULT,
    1,
    SIGNUP_JOBS_LIST_MAX,
  );
  const jobs = await listSignupJobs(c.env.DB, limit);
  return c.json({ jobs, count: jobs.length });
});

dashboard.post('/signup-jobs', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const count = optionalInt(body, 'count', { min: 1, max: SIGNUP_BATCH_MAX }) ?? 1;
  const jobs = await createSignupJobs(c.env, count);
  return c.json({ jobs, count: jobs.length }, 201 as ContentfulStatusCode);
});

dashboard.post('/signup-jobs/:id/retry', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const job = await retrySignupJob(c.env, id);
  return c.json({ job });
});

// ---------- M6: kartu & telepon (Fase 18) ----------

const LAST4_RE = /^\d{4}$/;
const BIN_RE = /^\d{1,8}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;

function parseCardCreate(body: Json): CardInput {
  const label = requireString(body, 'label', { min: 1, max: 80 });
  const last4 = requireString(body, 'last4', { min: 4, max: 4 });
  if (!LAST4_RE.test(last4)) throw new AppError('VALIDATION', { field: 'last4' });
  let bin: string | null = null;
  if ('bin' in body) {
    const value = optionalString(body, 'bin', { max: 8 });
    if (value !== null && value !== undefined) {
      if (!BIN_RE.test(value)) throw new AppError('VALIDATION', { field: 'bin' });
      bin = value;
    }
  }
  const exp_month = requireInt(body, 'exp_month', { min: 1, max: 12 });
  const exp_year = requireInt(body, 'exp_year', { min: new Date().getUTCFullYear(), max: 2200 });
  const max_uses = optionalIntOrNull(body, 'max_uses', { min: 1, max: 1_000_000 }) ?? null;
  const cooldown_minutes =
    optionalInt(body, 'cooldown_minutes', { min: MIN_COOLDOWN_MINUTES, max: MAX_COOLDOWN_MINUTES }) ?? DEFAULT_COOLDOWN_MINUTES;
  const notes = optionalString(body, 'notes', { max: 500 }) ?? null;
  return { label, last4, bin, exp_month, exp_year, max_uses, cooldown_minutes, notes };
}

function parseCardPatch(body: Json): Partial<CardInput> {
  const patch: Partial<CardInput> = {};
  if ('label' in body) patch.label = requireString(body, 'label', { min: 1, max: 80 });
  if ('last4' in body) {
    const last4 = requireString(body, 'last4', { min: 4, max: 4 });
    if (!LAST4_RE.test(last4)) throw new AppError('VALIDATION', { field: 'last4' });
    patch.last4 = last4;
  }
  if ('bin' in body) {
    const value = optionalString(body, 'bin', { max: 8 });
    if (value === null || value === undefined) patch.bin = null;
    else {
      if (!BIN_RE.test(value)) throw new AppError('VALIDATION', { field: 'bin' });
      patch.bin = value;
    }
  }
  if ('exp_month' in body) patch.exp_month = requireInt(body, 'exp_month', { min: 1, max: 12 });
  if ('exp_year' in body) {
    patch.exp_year = requireInt(body, 'exp_year', { min: new Date().getUTCFullYear(), max: 2200 });
  }
  if ('max_uses' in body) patch.max_uses = optionalIntOrNull(body, 'max_uses', { min: 1, max: 1_000_000 }) ?? null;
  if ('cooldown_minutes' in body) {
    patch.cooldown_minutes = requireInt(body, 'cooldown_minutes', { min: MIN_COOLDOWN_MINUTES, max: MAX_COOLDOWN_MINUTES });
  }
  if ('notes' in body) patch.notes = optionalString(body, 'notes', { max: 500 }) ?? null;
  return patch;
}

function parsePhoneCreate(body: Json): PhoneInput {
  const label = requireString(body, 'label', { min: 1, max: 80 });
  const e164 = requireString(body, 'e164', { min: 8, max: 16 });
  if (!E164_RE.test(e164)) throw new AppError('VALIDATION', { field: 'e164' });
  const provider = optionalString(body, 'provider', { max: 40 }) ?? null;
  const max_uses = optionalIntOrNull(body, 'max_uses', { min: 1, max: 1_000_000 }) ?? null;
  const cooldown_minutes =
    optionalInt(body, 'cooldown_minutes', { min: MIN_COOLDOWN_MINUTES, max: MAX_COOLDOWN_MINUTES }) ?? DEFAULT_COOLDOWN_MINUTES;
  return { label, e164, provider, max_uses, cooldown_minutes };
}

function parsePhonePatch(body: Json): Partial<PhoneInput> {
  const patch: Partial<PhoneInput> = {};
  if ('label' in body) patch.label = requireString(body, 'label', { min: 1, max: 80 });
  if ('e164' in body) {
    const e164 = requireString(body, 'e164', { min: 8, max: 16 });
    if (!E164_RE.test(e164)) throw new AppError('VALIDATION', { field: 'e164' });
    patch.e164 = e164;
  }
  if ('provider' in body) patch.provider = optionalString(body, 'provider', { max: 40 }) ?? null;
  if ('max_uses' in body) patch.max_uses = optionalIntOrNull(body, 'max_uses', { min: 1, max: 1_000_000 }) ?? null;
  if ('cooldown_minutes' in body) {
    patch.cooldown_minutes = requireInt(body, 'cooldown_minutes', { min: MIN_COOLDOWN_MINUTES, max: MAX_COOLDOWN_MINUTES });
  }
  return patch;
}

admin.get('/cards', async (c) => {
  const rows = await listCards(c.env.DB);
  const cards = rows.map((row) => toPublicCard(row));
  return c.json({ cards, count: cards.length });
});

admin.post('/cards', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const row = await createCard(c.env.DB, parseCardCreate(body));
  return c.json({ card: toPublicCard(row) }, 201 as ContentfulStatusCode);
});

admin.patch('/cards/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const patch = parseCardPatch(body);
  if (Object.keys(patch).length === 0) throw new AppError('VALIDATION', { field: 'body' });
  const existing = await getCard(c.env.DB, id);
  if (!existing) throw new AppError('NOT_FOUND');
  const row = await updateCard(c.env.DB, id, patch);
  if (!row) throw new AppError('NOT_FOUND');
  return c.json({ card: toPublicCard(row) });
});

admin.delete('/cards/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const deleted = await deleteCard(c.env.DB, id);
  if (!deleted) throw new AppError('NOT_FOUND');
  return c.json({ deleted: true, id });
});

admin.get('/phones', async (c) => {
  const rows = await listPhones(c.env.DB);
  const phones = rows.map((row) => toPublicPhone(row));
  return c.json({ phones, count: phones.length });
});

admin.post('/phones', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const row = await createPhone(c.env.DB, parsePhoneCreate(body));
  return c.json({ phone: toPublicPhone(row) }, 201 as ContentfulStatusCode);
});

admin.patch('/phones/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const patch = parsePhonePatch(body);
  if (Object.keys(patch).length === 0) throw new AppError('VALIDATION', { field: 'body' });
  const existing = await getPhone(c.env.DB, id);
  if (!existing) throw new AppError('NOT_FOUND');
  const row = await updatePhone(c.env.DB, id, patch);
  if (!row) throw new AppError('NOT_FOUND');
  return c.json({ phone: toPublicPhone(row) });
});

admin.delete('/phones/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const deleted = await deletePhone(c.env.DB, id);
  if (!deleted) throw new AppError('NOT_FOUND');
  return c.json({ deleted: true, id });
});

admin.get('/accounts/:id/assign', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const account = await getAccount(c.env.DB, id);
  if (!account) throw new AppError('NOT_FOUND');
  const cards = await suggestCards(c.env.DB);
  const phones = await suggestPhones(c.env.DB);
  return c.json({ account_id: id, cards, phones });
});

admin.post('/accounts/:id/assign', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const cardId = 'card_id' in body && body.card_id !== null ? requireInt(body, 'card_id', { min: 1 }) : undefined;
  const phoneId = 'phone_id' in body && body.phone_id !== null ? requireInt(body, 'phone_id', { min: 1 }) : undefined;
  if (cardId === undefined && phoneId === undefined) throw new AppError('VALIDATION', { field: 'body' });
  const result = await assignAssets(c.env.DB, id, { card_id: cardId, phone_id: phoneId });
  return c.json(result);
});

// ---------- M7: ledger kredit (Fase 19) ----------

admin.post('/accounts/:id/credits', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const delta = requireInt(body, 'delta', { min: -1_000_000_000, max: 1_000_000_000 });
  if (delta === 0) throw new AppError('VALIDATION', { field: 'delta' });
  const reason = requireString(body, 'reason', { min: 1, max: 64 });
  const result = await addCredit(c.env.DB, id, delta, reason);
  return c.json(result);
});

admin.get('/accounts/:id/credits', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  return c.json(await creditHistory(c.env.DB, id));
});

admin.get('/accounts/:id/burn', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  return c.json(await burnReport(c.env.DB, id));
});

admin.get('/report/low', async (c) => {
  const accounts = await lowCreditReport(c.env.DB);
  return c.json({ accounts, count: accounts.length });
});

// ---------- M10: rescue queue (Fase 20) ----------

function readRescuePatch(body: Json): { state: string; checklist?: string[] } {
  const state = requireString(body, 'state', { min: 1, max: 20 });
  if (!['working', 'done', 'abandoned'].includes(state)) {
    throw new AppError('VALIDATION', { field: 'state' });
  }
  if (!('checklist' in body)) return { state };
  const raw = body.checklist;
  if (!Array.isArray(raw) || raw.length > 100) throw new AppError('VALIDATION', { field: 'checklist' });
  const checklist: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new AppError('VALIDATION', { field: 'checklist' });
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 200) {
      throw new AppError('VALIDATION', { field: 'checklist' });
    }
    checklist.push(trimmed);
  }
  return { state, checklist };
}

async function rescueListHandler(c: Context<AppEnv>): Promise<Response> {
  const state = c.req.query('state');
  const items = await listRescue(c.env.DB, { state });
  return c.json({ items, count: items.length });
}

async function rescuePatchHandler(c: Context<AppEnv>): Promise<Response> {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const item = await patchRescue(c.env.DB, id, readRescuePatch(body));
  return c.json({ item });
}

admin.get('/rescue', (c) => rescueListHandler(c));
admin.patch('/rescue/:id', (c) => rescuePatchHandler(c));

// ---------- M20: webhook & DLQ (Fase 21) ----------

function parseWebhookCreate(body: Json): WebhookCreateInput {
  const url = requireString(body, 'url', { min: 1, max: 2048 });
  if (!isAllowedWebhookUrl(url)) throw new AppError('VALIDATION', { field: 'url' });
  const secret = requireString(body, 'secret', { min: 16, max: 128 });
  const raw = body.events;
  if (!Array.isArray(raw) || raw.length === 0) throw new AppError('VALIDATION', { field: 'events' });
  const events: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !(WEBHOOK_EVENTS as readonly string[]).includes(item)) {
      throw new AppError('VALIDATION', { field: 'events' });
    }
    if (!events.includes(item)) events.push(item);
  }
  return { url, secret, events };
}

admin.get('/webhooks', async (c) => {
  const webhooks = await listWebhooks(c.env.DB);
  return c.json({ webhooks, count: webhooks.length });
});

admin.post('/webhooks', async (c) => {
  const body = readJsonObject(c.get('bodyBytes'));
  const webhook = await createWebhook(c.env.DB, parseWebhookCreate(body));
  return c.json({ webhook }, 201 as ContentfulStatusCode);
});

admin.patch('/webhooks/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const enabled = optionalBool(body, 'enabled');
  if (enabled === undefined) throw new AppError('VALIDATION', { field: 'enabled' });
  const webhook = await patchWebhook(c.env.DB, id, { enabled });
  if (!webhook) throw new AppError('NOT_FOUND');
  return c.json({ webhook });
});

admin.delete('/webhooks/:id', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const deleted = await deleteWebhook(c.env.DB, id);
  if (!deleted) throw new AppError('NOT_FOUND');
  return c.json({ deleted: true, id });
});

admin.get('/dlq', async (c) => {
  const items = await listDlq(c.env.DB);
  return c.json({ items, count: items.length });
});

admin.post('/dlq/:id/replay', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const result = await replayDlq(c.env, id);
  return c.json(result);
});

// ---------- M17: laporan (Fase 17) ----------

admin.get('/report/cohort', async (c) => {
  const rows = await cohortReport(c.env.DB);
  return c.json({ providers: rows, count: rows.length });
});

admin.get('/report/cost', async (c) => {
  const days = parseQueryInt(c.req.query('days'), 'days', COST_DEFAULT_DAYS, 1, 400);
  const report = await costReport(c.env.DB, days);
  return c.json(report);
});

/** CSV: header tetap, tanpa BOM, content-type text/csv. */
admin.get('/report.csv', async (c) => {
  const type = c.req.query('type');
  let csv: string;
  if (type === 'cohort') {
    csv = cohortCsv(await cohortReport(c.env.DB));
  } else if (type === 'cost') {
    const days = parseQueryInt(c.req.query('days'), 'days', COST_DEFAULT_DAYS, 1, 400);
    csv = costCsv(await costReport(c.env.DB, days));
  } else {
    throw new AppError('VALIDATION', { field: 'type' });
  }
  return c.body(csv, 200, { 'content-type': 'text/csv; charset=utf-8' });
});

// Ekspor header CSV untuk acuan (dipakai smoke).
admin.get('/report.csv/header', (c) => {
  return c.json({ cohort: COHORT_CSV_HEADER, cost: COST_CSV_HEADER });
});

// Fase 32: auto-refill akun Abliterated.cc (manual trigger).
admin.post('/refill/abliterated', async (c) => {
  const result = await runAbliteratedRefill(c.env, { force: true });
  return c.json(result);
});

// Fase 34: antrean signup TokenRouter untuk agen lokal.
admin.get('/signup-jobs', async (c) => {
  const limit = parseQueryInt(
    c.req.query('limit'),
    'limit',
    SIGNUP_JOBS_LIST_DEFAULT,
    1,
    SIGNUP_JOBS_LIST_MAX,
  );
  const jobs = await listSignupJobs(c.env.DB, limit);
  return c.json({ jobs, count: jobs.length });
});

admin.post('/signup-jobs/claim', async (c) => {
  const job = await claimSignupJob(c.env);
  return c.json({ job });
});

admin.post('/signup-jobs/:id/progress', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  const stage = requireString(body, 'stage', { min: 1, max: 40 });
  const job = await updateSignupJobProgress(c.env, id, stage);
  return c.json({ job });
});

admin.post('/signup-jobs/:id/complete', async (c) => {
  const id = requireIntParam(c.req.param('id'));
  const body = readJsonObject(c.get('bodyBytes'));
  if (typeof body.ok !== 'boolean') throw new AppError('VALIDATION', { field: 'ok' });
  const key = optionalString(body, 'key', { min: 1, max: 300 });
  const error = optionalString(body, 'error', { max: 500 });
  const userId = optionalString(body, 'user_id', { max: 100 });
  const tokenId = optionalString(body, 'token_id', { max: 100 });
  const verifyStatus = optionalInt(body, 'verify_status', { min: 0, max: 999 });
  const job = await completeSignupJob(c.env, id, {
    ok: body.ok,
    key: key ?? undefined,
    error: error ?? undefined,
    user_id: userId ?? null,
    token_id: tokenId ?? null,
    verify_status: verifyStatus ?? null,
  });
  return c.json({ job });
});

admin.all('*', () => {
  throw new AppError('NOT_FOUND');
});
