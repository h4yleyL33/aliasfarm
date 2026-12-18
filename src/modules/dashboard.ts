/**
 * M15 (Fase 12) — data dashboard, kill switch, dan aliran SSE.
 *
 * Angka kartu dihitung langsung dari tabel (bukan cache) supaya cocok dengan
 * query manual:
 * - p50/p95 1 jam: nearest-rank atas `requests.latency_ms` 1 jam terakhir.
 * - error rate: baris dengan `status IS NULL OR status >= 400` / total baris.
 * - cooling: jumlah akun `state='cooling'` per provider.
 * - sisa kuota agregat: SUM(MAX(daily_quota - used_today, 0)) per provider.
 *
 * Failover matrix: pasangan `provider asal -> tujuan` dari baris `requests`
 * hari ini (UTC) dengan `attempt > 1`; asal = baris tepat sebelumnya yang
 * ber-attempt satu tingkat lebih rendah (urutan `rowid`, karena tabel tidak
 * punya request_id).
 */
import { AppError } from '../lib/errors.js';
import { getSettingBool, setSetting } from '../lib/settings.js';

export interface Flags {
  router_enabled: boolean;
  purge_enabled: boolean;
  maintenance: boolean;
}

export async function getFlags(db: D1Database): Promise<Flags> {
  return {
    router_enabled: await getSettingBool(db, 'router_enabled', false),
    purge_enabled: await getSettingBool(db, 'purge_enabled', false),
    maintenance: await getSettingBool(db, 'maintenance', false),
  };
}

export interface FlagsPatch {
  router_enabled?: boolean;
  purge_enabled?: boolean;
  maintenance?: boolean;
}

export async function setFlags(db: D1Database, patch: FlagsPatch): Promise<Flags> {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as [keyof Flags, boolean][];
  if (entries.length === 0) throw new AppError('VALIDATION', { field: 'body' });
  for (const [key, value] of entries) {
    await setSetting(db, key, value ? '1' : '0');
  }
  return getFlags(db);
}

export interface ProviderCard {
  provider_slug: string;
  requests_1h: number;
  errors_1h: number;
  error_rate: number;
  p50_ms: number | null;
  p95_ms: number | null;
  cooling: number;
  quota_remaining: number;
  quota_total: number;
}

export interface FailoverPair {
  from: string;
  to: string;
  count: number;
}

export interface TokenDay {
  date: string;
  tokens: number;
  requests: number;
}

export interface IncidentRow {
  id: number;
  title: string;
  severity: string;
  opened_at: string;
}

export interface Overview {
  generated_at: string;
  providers: ProviderCard[];
  failover: FailoverPair[];
  tokens_daily: TokenDay[];
  flags: Flags;
  incidents: IncidentRow[];
}

/** Nearest-rank percentile atas array terurut menaik. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1] ?? null;
}

function utcDay(offsetDays: number, nowMs: number): string {
  return new Date(nowMs + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

export async function getOverview(db: D1Database, nowMs = Date.now()): Promise<Overview> {
  const { results: providerRows } = await db
    .prepare('SELECT slug FROM providers ORDER BY slug ASC')
    .all<{ slug: string }>();
  const slugs = (providerRows ?? []).map((row) => row.slug);

  const { results: reqRows } = await db
    .prepare(
      `SELECT provider_slug, status, latency_ms
         FROM requests
        WHERE ts >= datetime('now', '-1 hour') AND provider_slug IS NOT NULL`,
    )
    .all<{ provider_slug: string; status: number | null; latency_ms: number }>();

  const latencyByProvider = new Map<string, number[]>();
  const totalByProvider = new Map<string, number>();
  const errorsByProvider = new Map<string, number>();
  for (const row of reqRows ?? []) {
    const slug = row.provider_slug;
    const latency = Number(row.latency_ms ?? 0);
    const list = latencyByProvider.get(slug) ?? [];
    list.push(latency);
    latencyByProvider.set(slug, list);
    totalByProvider.set(slug, (totalByProvider.get(slug) ?? 0) + 1);
    if (row.status === null || Number(row.status) >= 400) {
      errorsByProvider.set(slug, (errorsByProvider.get(slug) ?? 0) + 1);
    }
  }

  const { results: coolingRows } = await db
    .prepare("SELECT provider_slug, COUNT(*) AS n FROM accounts WHERE state = 'cooling' GROUP BY provider_slug")
    .all<{ provider_slug: string; n: number }>();
  const coolingByProvider = new Map<string, number>();
  for (const row of coolingRows ?? []) coolingByProvider.set(row.provider_slug, Number(row.n));

  const { results: quotaRows } = await db
    .prepare(
      `SELECT provider_slug,
              COALESCE(SUM(MAX(daily_quota - used_today, 0)), 0) AS remaining,
              COALESCE(SUM(daily_quota), 0) AS total
         FROM accounts
        GROUP BY provider_slug`,
    )
    .all<{ provider_slug: string; remaining: number; total: number }>();
  const quotaByProvider = new Map<string, { remaining: number; total: number }>();
  for (const row of quotaRows ?? []) {
    quotaByProvider.set(row.provider_slug, {
      remaining: Number(row.remaining ?? 0),
      total: Number(row.total ?? 0),
    });
  }

  const providers: ProviderCard[] = slugs.map((slug) => {
    const latencies = (latencyByProvider.get(slug) ?? []).slice().sort((a, b) => a - b);
    const total = totalByProvider.get(slug) ?? 0;
    const errors = errorsByProvider.get(slug) ?? 0;
    const quota = quotaByProvider.get(slug) ?? { remaining: 0, total: 0 };
    return {
      provider_slug: slug,
      requests_1h: total,
      errors_1h: errors,
      error_rate: total === 0 ? 0 : errors / total,
      p50_ms: percentile(latencies, 0.5),
      p95_ms: percentile(latencies, 0.95),
      cooling: coolingByProvider.get(slug) ?? 0,
      quota_remaining: quota.remaining,
      quota_total: quota.total,
    };
  });

  const { results: todayRows } = await db
    .prepare(
      `SELECT rowid AS rid, provider_slug, attempt
         FROM requests
        WHERE date(ts) = date('now') AND provider_slug IS NOT NULL
        ORDER BY rowid ASC`,
    )
    .all<{ rid: number; provider_slug: string; attempt: number }>();
  const pairCounts = new Map<string, FailoverPair>();
  let previous: { provider_slug: string; attempt: number } | null = null;
  for (const row of todayRows ?? []) {
    if (previous && row.attempt > 1 && previous.attempt === row.attempt - 1) {
      const key = `${previous.provider_slug}\u0000${row.provider_slug}`;
      const found = pairCounts.get(key);
      if (found) found.count += 1;
      else pairCounts.set(key, { from: previous.provider_slug, to: row.provider_slug, count: 1 });
    }
    previous = { provider_slug: row.provider_slug, attempt: row.attempt };
  }
  const failover = [...pairCounts.values()].sort(
    (a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );

  const { results: tokenRows } = await db
    .prepare(
      `SELECT date(ts) AS day,
              COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) AS tokens,
              COUNT(*) AS requests
         FROM requests
        WHERE date(ts) >= date('now', '-29 days')
        GROUP BY date(ts)`,
    )
    .all<{ day: string; tokens: number; requests: number }>();
  const tokenByDay = new Map<string, { tokens: number; requests: number }>();
  for (const row of tokenRows ?? []) {
    tokenByDay.set(row.day, { tokens: Number(row.tokens ?? 0), requests: Number(row.requests ?? 0) });
  }
  const tokens_daily: TokenDay[] = [];
  for (let offset = -29; offset <= 0; offset += 1) {
    const date = utcDay(offset, nowMs);
    const found = tokenByDay.get(date);
    tokens_daily.push({ date, tokens: found?.tokens ?? 0, requests: found?.requests ?? 0 });
  }

  const { results: incidentRows } = await db
    .prepare(
      `SELECT id, title, severity, opened_at
         FROM incidents
        WHERE closed_at IS NULL
        ORDER BY opened_at DESC`,
    )
    .all<IncidentRow>();

  return {
    generated_at: new Date(nowMs).toISOString(),
    providers,
    failover,
    tokens_daily,
    flags: await getFlags(db),
    incidents: incidentRows ?? [],
  };
}

// ---------- SSE: 50 request terakhir lalu aliran langsung ----------

export const SSE_HISTORY_LIMIT = 50;
export const SSE_POLL_MS = 1000;
export const SSE_HEARTBEAT_MS = 15_000;

interface StreamRequestRow {
  rid: number;
  client: string | null;
  model_alias: string | null;
  provider_slug: string | null;
  account_id: number | null;
  attempt: number;
  status: number | null;
  latency_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cached: number;
  err: string | null;
  ts: string;
}

const REQUEST_COLUMNS =
  'rowid AS rid, client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts';

function requestEvent(row: StreamRequestRow): string {
  return `event: request\ndata: ${JSON.stringify(row)}\n\n`;
}

interface SseConnection {
  close: (sendReplaced: boolean) => void;
}

// Satu koneksi aktif per sesi. Disimpan di scope modul isolate.
const activeStreams = new Map<string, SseConnection>();

function closeConnection(conn: SseConnection, sendReplaced: boolean): void {
  conn.close(sendReplaced);
}

export function openRequestStream(db: D1Database, sessionKey: string, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastRid = 0;

  const cleanup = (closeController: boolean): void => {
    if (closed) return;
    closed = true;
    if (pollTimer !== null) clearTimeout(pollTimer);
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    pollTimer = null;
    heartbeatTimer = null;
    if (activeStreams.get(sessionKey) === conn) activeStreams.delete(sessionKey);
    if (closeController && controllerRef) {
      try {
        controllerRef.close();
      } catch {
        // controller mungkin sudah ditutup runtime
      }
    }
  };

  const send = (chunk: string): void => {
    if (closed || !controllerRef) return;
    try {
      controllerRef.enqueue(encoder.encode(chunk));
    } catch {
      cleanup(false);
    }
  };

  const conn: SseConnection = {
    close: (sendReplaced: boolean): void => {
      if (closed) return;
      if (sendReplaced) send('event: replaced\ndata: {}\n\n');
      cleanup(true);
    },
  };

  // Koneksi lama untuk sesi yang sama diputus lebih dulu.
  const existing = activeStreams.get(sessionKey);
  if (existing) closeConnection(existing, true);
  activeStreams.set(sessionKey, conn);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller): Promise<void> {
      controllerRef = controller;
      const history = await db
        .prepare(`SELECT ${REQUEST_COLUMNS} FROM requests ORDER BY rowid DESC LIMIT ?`)
        .bind(SSE_HISTORY_LIMIT)
        .all<StreamRequestRow>();
      const rows = (history.results ?? []).slice().reverse();
      for (const row of rows) {
        send(requestEvent(row));
        lastRid = Math.max(lastRid, Number(row.rid));
      }
      if (rows.length === 0) {
        const maxRow = await db
          .prepare('SELECT COALESCE(MAX(rowid), 0) AS rid FROM requests')
          .first<{ rid: number }>();
        lastRid = Number(maxRow?.rid ?? 0);
      }
      if (closed) return;

      const poll = async (): Promise<void> => {
        if (closed) return;
        try {
          const fresh = await db
            .prepare(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE rowid > ? ORDER BY rowid ASC LIMIT 100`)
            .bind(lastRid)
            .all<StreamRequestRow>();
          for (const row of fresh.results ?? []) {
            send(requestEvent(row));
            lastRid = Math.max(lastRid, Number(row.rid));
          }
        } catch {
          // pencarian berikutnya mencoba lagi; koneksi tetap hidup
        }
        if (!closed) pollTimer = setTimeout(() => void poll(), SSE_POLL_MS);
      };
      pollTimer = setTimeout(() => void poll(), SSE_POLL_MS);
      heartbeatTimer = setInterval(() => send(': heartbeat\n\n'), SSE_HEARTBEAT_MS);
      if (signal) {
        if (signal.aborted) cleanup(false);
        else signal.addEventListener('abort', () => cleanup(false), { once: true });
      }
    },
    cancel(): void {
      cleanup(false);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
