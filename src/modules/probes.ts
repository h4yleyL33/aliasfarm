/**
 * M9 (Fase 7) — probing akun & deteksi anomali.
 *
 * Satu probe = satu GET ke providers.health_url memakai kredensial akun dan
 * konfigurasi adapters provider (hanya provider yang punya health_url dan
 * adapter enabled yang ikut cron). Aturan hasil mengikuti SPEC Fase 7.
 * Alerts hanya INSERT baris; pengiriman Telegram menyusul Fase 15.
 */
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import type { Env } from '../env.js';
import { transitionAccount } from './accounts.js';
import { recordAlert, type AlertSeverity } from './alerts.js';
import { closeRescueOnProbeRecovered } from './rescue.js';

export interface ProbeResult {
  status: number | null;
  ms: number;
  outcome: string;
}

interface ProbeAccountRow {
  id: number;
  alias: string;
  provider_slug: string;
  state: string;
  health: string;
  fail_count: number;
  probe_streak: number;
  access_token: string | null;
  refresh_token: string | null;
}

interface ProbeProviderRow {
  slug: string;
  health_url: string;
  refresh_url: string | null;
  base_url: string | null;
  auth_style: string;
  auth_name: string | null;
  extra_headers: string | null;
  timeout_ms: number;
}

function parseExtraHeaders(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function resolveProbeUrl(provider: ProbeProviderRow): string {
  const health = provider.health_url;
  if (/^https?:\/\//i.test(health)) return health;
  if (provider.base_url) {
    return `${provider.base_url.replace(/\/+$/, '')}/${health.replace(/^\/+/, '')}`;
  }
  return health;
}

function withAuth(
  url: string,
  provider: ProbeProviderRow,
  token: string | null,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { ...parseExtraHeaders(provider.extra_headers) };
  const target = new URL(url);
  const style = provider.auth_style;
  if (token && style === 'bearer') headers.authorization = `Bearer ${token}`;
  if (token && style === 'header' && provider.auth_name) headers[provider.auth_name] = token;
  if (token && style === 'query' && provider.auth_name) {
    target.searchParams.set(provider.auth_name, token);
  }
  return { url: target.toString(), headers };
}

export async function loadProbeProvider(
  env: Env,
  providerSlug: string,
): Promise<ProbeProviderRow | null> {
  const row = await env.DB.prepare(
    `SELECT p.slug AS slug, p.health_url AS health_url, p.refresh_url AS refresh_url,
            a.base_url AS base_url, a.auth_style AS auth_style, a.auth_name AS auth_name,
            a.extra_headers AS extra_headers, a.timeout_ms AS timeout_ms
       FROM providers p
       JOIN adapters a ON a.provider_slug = p.slug
      WHERE p.slug = ? AND a.enabled = 1
        AND p.health_url IS NOT NULL AND p.health_url <> ''`,
  )
    .bind(providerSlug)
    .first<ProbeProviderRow>();
  return row ?? null;
}

async function fetchProbe(
  provider: ProbeProviderRow,
  token: string | null,
): Promise<{ status: number | null; ms: number; body: string }> {
  const { url, headers } = withAuth(resolveProbeUrl(provider), provider, token);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.timeout_ms);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    const body = await res.text();
    return { status: res.status, ms: Date.now() - started, body };
  } catch {
    return { status: null, ms: Date.now() - started, body: '' };
  } finally {
    clearTimeout(timer);
  }
}

/** Satu percobaan refresh ke providers.refresh_url. Sukses bila 2xx. */
async function tryRefresh(
  provider: ProbeProviderRow,
  refreshToken: string | null,
): Promise<{ ok: boolean; accessToken: string | null }> {
  if (!provider.refresh_url) return { ok: false, accessToken: null };
  const url = /^https?:\/\//i.test(provider.refresh_url)
    ? provider.refresh_url
    : provider.base_url
      ? `${provider.base_url.replace(/\/+$/, '')}/${provider.refresh_url.replace(/^\/+/, '')}`
      : provider.refresh_url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.timeout_ms);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: controller.signal,
    });
    if (res.status < 200 || res.status >= 300) return { ok: false, accessToken: null };
    let token: string | null = null;
    try {
      const data = (await res.json()) as Record<string, unknown>;
      if (typeof data.access_token === 'string') token = data.access_token;
    } catch {
      // respons tanpa JSON tetap dianggap sukses
    }
    return { ok: true, accessToken: token };
  } catch {
    return { ok: false, accessToken: null };
  } finally {
    clearTimeout(timer);
  }
}

async function insertAlert(
  env: Env,
  kind: string,
  severity: string,
  ref: string | null,
  body: unknown,
  dedupeKey: string,
): Promise<void> {
  await recordAlert(env.DB, {
    kind,
    severity: severity as AlertSeverity,
    ref,
    body,
    dedupe_key: dedupeKey,
  });
}

async function recordFailure(
  env: Env,
  account: ProbeAccountRow,
  result: ProbeResult,
): Promise<string> {
  await env.DB.prepare(
    `UPDATE accounts
        SET fail_count = fail_count + 1, probe_streak = 0, last_checked = datetime('now')
      WHERE id = ?`,
  )
    .bind(account.id)
    .run();
  const fresh = await env.DB.prepare('SELECT fail_count, state FROM accounts WHERE id = ?')
    .bind(account.id)
    .first<{ fail_count: number; state: string }>();
  const failCount = fresh?.fail_count ?? account.fail_count + 1;
  if (fresh?.state === 'active' && failCount >= 3) {
    // Satu alert per episode cooling: event terakhir cooling/recovered menentukan.
    // Alert ditulis SEBELUM event probe.cooling supaya penyaringan episode benar.
    const lastEpisode = await env.DB.prepare(
      "SELECT kind FROM events WHERE ref = ? AND kind IN ('probe.cooling','probe.recovered') ORDER BY rowid DESC LIMIT 1",
    )
      .bind(account.alias)
      .first<{ kind: string }>();
    await transitionAccount(env.DB, account.id, 'cooling', 'probe_gagal_3x');
    await env.DB.prepare(
      `UPDATE accounts
          SET cooling_at = datetime('now'), cooldown_until = datetime('now', '+15 minutes')
        WHERE id = ?`,
    )
      .bind(account.id)
      .run();
    if (lastEpisode?.kind !== 'probe.cooling') {
      await insertAlert(
        env,
        'probe.cooling',
        'warn',
        account.alias,
        { account_id: account.id, provider_slug: account.provider_slug, fail_count: failCount },
        `probe.cooling:${account.id}`,
      );
    }
    await recordEvent(env.DB, 'probe.cooling', account.alias, {
      account_id: account.id,
      provider_slug: account.provider_slug,
      fail_count: failCount,
      last_status: result.status,
    });
    return 'cooling';
  }
  await recordEvent(env.DB, 'probe.failed', account.alias, {
    account_id: account.id,
    provider_slug: account.provider_slug,
    fail_count: failCount,
    last_status: result.status,
  });
  return 'failed';
}

const MAX_PARALLEL_PER_PROVIDER = 3;

interface ProviderSlot {
  active: number;
  queue: Array<() => void>;
}
const providerSlots = new Map<string, ProviderSlot>();

/**
 * Batas 3 probe paralel per provider (berlaku untuk cron dan rute manual
 * yang datang bersamaan; satu isolate Worker = satu event loop).
 */
async function withProviderSlot<T>(providerSlug: string, fn: () => Promise<T>): Promise<T> {
  let slot = providerSlots.get(providerSlug);
  if (!slot) {
    slot = { active: 0, queue: [] };
    providerSlots.set(providerSlug, slot);
  }
  if (slot.active < MAX_PARALLEL_PER_PROVIDER) {
    slot.active += 1;
  } else {
    await new Promise<void>((resolve) => slot!.queue.push(resolve));
  }
  try {
    return await fn();
  } finally {
    const next = slot.queue.shift();
    if (next) next();
    else slot.active -= 1;
  }
}

/**
 * Jalankan satu probe untuk satu akun dan terapkan aturan hasilnya.
 * `provider` null berarti provider belum siap (akun tidak diubah, tanpa event).
 * Probe yang benar-benar dijalankan mencatat event `probe.run`.
 */
export async function runProbeForAccount(
  env: Env,
  account: ProbeAccountRow,
  provider: ProbeProviderRow | null,
): Promise<ProbeResult> {
  if (!provider) return { status: null, ms: 0, outcome: 'skipped' };
  const result = await executeProbe(env, account, provider);
  await recordEvent(env.DB, 'probe.run', account.alias, {
    account_id: account.id,
    provider_slug: account.provider_slug,
    status: result.status,
    ms: result.ms,
    outcome: result.outcome,
  });
  return result;
}

async function executeProbe(
  env: Env,
  account: ProbeAccountRow,
  provider: ProbeProviderRow,
): Promise<ProbeResult> {

  const first = await withProviderSlot(account.provider_slug, async () => {
    let attempt = await fetchProbe(provider, account.access_token ?? account.refresh_token);
    let ms = attempt.ms;
    if (attempt.status === 401) {
      // SPEC: 401 -> coba refresh sekali; masih 401 -> hitung gagal.
      // refresh_url NULL (belum diketahui, lihat TODO.md) atau refresh gagal:
      // tidak ada percobaan refresh yang bisa dilakukan -> langsung hitung gagal.
      const refreshed = await tryRefresh(provider, account.refresh_token ?? account.access_token);
      if (refreshed.ok) {
        if (refreshed.accessToken) {
          await env.DB.prepare('UPDATE accounts SET access_token = ? WHERE id = ?')
            .bind(refreshed.accessToken, account.id)
            .run();
        }
        attempt = await fetchProbe(provider, refreshed.accessToken ?? account.access_token);
        ms += attempt.ms;
      }
    }
    return { status: attempt.status, ms };
  });
  const status = first.status;
  const ms = first.ms;

  const result: ProbeResult = { status, ms, outcome: 'failed' };

  if (status !== null && status >= 200 && status < 300) {
    await env.DB.prepare(
      `UPDATE accounts
          SET health = 'ok', fail_count = 0, probe_streak = probe_streak + 1,
              last_checked = datetime('now')
        WHERE id = ?`,
    )
      .bind(account.id)
      .run();
    if (account.state === 'cooling') {
      await env.DB.prepare("UPDATE accounts SET cooling_at = NULL WHERE id = ?")
        .bind(account.id)
        .run();
      await transitionAccount(env.DB, account.id, 'active', 'probe.recovered');
      await recordEvent(env.DB, 'probe.recovered', account.alias, {
        account_id: account.id,
        provider_slug: account.provider_slug,
        status,
      });
      // Fase 20 closure: pulih lewat probe menutup item rescue terbuka.
      await closeRescueOnProbeRecovered(env.DB, account.id, account.alias, account.provider_slug);
      result.outcome = 'recovered';
    } else {
      result.outcome = 'ok';
    }
    return result;
  }

  if (status === 429) {
    await env.DB.prepare(
      `UPDATE accounts
          SET cooldown_until = datetime('now', '+15 minutes'), health = 'ok',
              last_checked = datetime('now')
        WHERE id = ?`,
    )
      .bind(account.id)
      .run();
    await recordEvent(env.DB, 'probe.throttled', account.alias, {
      account_id: account.id,
      provider_slug: account.provider_slug,
      status,
    });
    result.outcome = 'throttled';
    return result;
  }

  if (status === 403 || status === 404) {
    await env.DB.prepare(
      "UPDATE accounts SET health = 'unknown', last_checked = datetime('now') WHERE id = ?",
    )
      .bind(account.id)
      .run();
    await recordEvent(env.DB, 'probe.misconfig', account.alias, {
      account_id: account.id,
      provider_slug: account.provider_slug,
      status,
    });
    result.outcome = 'misconfig';
    return result;
  }

  // timeout / network / 5xx / 401 yang tetap 401 setelah refresh -> gagal.
  result.outcome = await recordFailure(env, account, result);
  return result;
}

/** Cooling >= 7 hari -> dormant + alert crit. */
export async function sweepCoolingToDormant(env: Env): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT id, alias, provider_slug, cooling_at
       FROM accounts
      WHERE state = 'cooling' AND cooling_at IS NOT NULL
        AND cooling_at < datetime('now', '-7 days')
      ORDER BY id ASC`,
  ).all<{ id: number; alias: string; provider_slug: string; cooling_at: string }>();
  let dormant = 0;
  for (const row of results ?? []) {
    await transitionAccount(env.DB, row.id, 'dormant', 'cooling_7_hari');
    await recordEvent(env.DB, 'probe.dormant', row.alias, {
      account_id: row.id,
      provider_slug: row.provider_slug,
      cooling_at: row.cooling_at,
    });
    await insertAlert(
      env,
      'probe.dormant',
      'crit',
      row.alias,
      { account_id: row.id, provider_slug: row.provider_slug, cooling_at: row.cooling_at },
      `probe.dormant:${row.id}`,
    );
    dormant += 1;
  }
  return dormant;
}

/** p95 linear-interpolated dari daftar angka (0..1). */
export function percentile95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = 0.95 * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

/**
 * Anomali latensi: >= 20 requests dalam 1 jam terakhir dan p95-nya > 3x p95
 * baseline 7 hari. Requests kosong / baseline kosong -> lewati tanpa error.
 */
export async function checkLatencyAnomalies(env: Env): Promise<number> {
  const providers = await env.DB.prepare(
    `SELECT provider_slug, COUNT(*) AS n
       FROM requests
      WHERE ts >= datetime('now', '-1 hour')
        AND provider_slug IS NOT NULL AND latency_ms IS NOT NULL
      GROUP BY provider_slug
     HAVING COUNT(*) >= 20`,
  ).all<{ provider_slug: string; n: number }>();
  let inserted = 0;
  for (const row of providers.results ?? []) {
    const recent = await env.DB.prepare(
      `SELECT latency_ms FROM requests
        WHERE provider_slug = ? AND ts >= datetime('now', '-1 hour')
          AND latency_ms IS NOT NULL`,
    )
      .bind(row.provider_slug)
      .all<{ latency_ms: number }>();
    const recentValues = (recent.results ?? []).map((r) => r.latency_ms);
    if (recentValues.length < 20) continue;
    const baselineRows = await env.DB.prepare(
      `SELECT latency_ms FROM requests
        WHERE provider_slug = ?
          AND ts >= datetime('now', '-7 days')
          AND ts < datetime('now', '-1 hour')
          AND latency_ms IS NOT NULL`,
    )
      .bind(row.provider_slug)
      .all<{ latency_ms: number }>();
    const baselineValues = (baselineRows.results ?? []).map((r) => r.latency_ms);
    const p95Recent = percentile95(recentValues);
    const p95Baseline = percentile95(baselineValues);
    if (p95Recent === null || p95Baseline === null || p95Baseline <= 0) continue;
    if (p95Recent <= 3 * p95Baseline) continue;
    const existing = await env.DB.prepare(
      "SELECT id FROM alerts WHERE dedupe_key = 'probe.latency' AND ref = ? LIMIT 1",
    )
      .bind(row.provider_slug)
      .first<{ id: number }>();
    if (existing) continue;
    await insertAlert(
      env,
      'probe.latency',
      'warn',
      row.provider_slug,
      {
        provider_slug: row.provider_slug,
        count_1h: recentValues.length,
        p95_ms_1h: p95Recent,
        p95_ms_baseline: p95Baseline,
      },
      'probe.latency',
    );
    inserted += 1;
  }
  return inserted;
}

/**
 * Cron tiap 15 menit: probe semua akun state warm|active|cooling yang provider-nya
 * punya health_url dan adapter enabled; maks 3 probe paralel per provider;
 * lalu cooling >= 7 hari -> dormant dan cek anomali latensi.
 */
export async function runProbeCron(env: Env): Promise<{
  probed: number;
  cooling: number;
  recovered: number;
  dormant: number;
  latency_alerts: number;
}> {
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.alias, a.provider_slug, a.state, a.health, a.fail_count,
            a.probe_streak, a.access_token, a.refresh_token
       FROM accounts a
       JOIN providers p ON p.slug = a.provider_slug
       JOIN adapters ad ON ad.provider_slug = p.slug AND ad.enabled = 1
      WHERE a.state IN ('warm', 'active', 'cooling')
        AND p.health_url IS NOT NULL AND p.health_url <> ''
      ORDER BY a.provider_slug ASC, a.id ASC`,
  ).all<ProbeAccountRow>();
  const accounts = results ?? [];

  const byProvider = new Map<string, ProbeAccountRow[]>();
  for (const account of accounts) {
    const list = byProvider.get(account.provider_slug) ?? [];
    list.push(account);
    byProvider.set(account.provider_slug, list);
  }

  let probed = 0;
  let cooling = 0;
  let recovered = 0;
  const providerCache = new Map<string, ProbeProviderRow | null>();

  for (const [providerSlug, list] of byProvider) {
    let provider = providerCache.get(providerSlug);
    if (provider === undefined) {
      provider = await loadProbeProvider(env, providerSlug);
      providerCache.set(providerSlug, provider);
    }
    // Maks 3 probe paralel per provider: worker-pool kecil, sisanya menunggu.
    let cursor = 0;
    const workers = Array.from({ length: Math.min(MAX_PARALLEL_PER_PROVIDER, list.length) }, async () => {
      while (cursor < list.length) {
        const account = list[cursor];
        cursor += 1;
        const result = await runProbeForAccount(env, account, provider);
        probed += 1;
        if (result.outcome === 'cooling') cooling += 1;
        if (result.outcome === 'recovered') recovered += 1;
      }
    });
    await Promise.all(workers);
  }

  const dormant = await sweepCoolingToDormant(env);
  const latencyAlerts = await checkLatencyAnomalies(env);
  return { probed, cooling, recovered, dormant, latency_alerts: latencyAlerts };
}

/** POST /api/accounts/:id/probe — jalankan satu probe sekarang. */
export async function probeAccountNow(env: Env, id: number): Promise<ProbeResult> {
  const account = await env.DB.prepare(
    `SELECT id, alias, provider_slug, state, health, fail_count, probe_streak,
            access_token, refresh_token
       FROM accounts WHERE id = ?`,
  )
    .bind(id)
    .first<ProbeAccountRow>();
  if (!account) throw new AppError('NOT_FOUND');
  if (account.state === 'created') {
    throw new AppError('ILLEGAL_TRANSITION', { from: account.state, to: 'probe' });
  }
  const provider = await loadProbeProvider(env, account.provider_slug);
  if (!provider) {
    // Provider belum punya health_url atau adapter belum enabled: lewati tanpa
    // mengubah akun dan tanpa event probe.* (hasile skipped).
    return { status: null, ms: 0, outcome: 'skipped' };
  }
  return runProbeForAccount(env, account, provider);
}
