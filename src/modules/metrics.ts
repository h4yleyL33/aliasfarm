/**
 * Fase 17 — M17 metrik: rollup per jam (bucket '1h') dan per hari (bucket '1d').
 *
 * - Cron tiap jam: hitung ulang bucket jam (jam sebelumnya + jam berjalan)
 *   dari `requests` — requests, errors, tokens, p50, p95. Idempoten: baris
 *   bucket dihapus lalu diisi ulang (bukan ditambah).
 * - Cron harian: gabungkan bucket jam menjadi bucket hari ('1d') untuk hari
 *   dalam jendela retensi requests, lalu retensi: `requests` > 30 hari dan
 *   `metrics_rollup` > 400 hari dipangkas.
 * - p50/p95 memakai nearest-rank atas latensi `requests` (bukan rata-rata).
 */
import type { Env } from '../env.js';

export const ROLLUP_BUCKET_1H = '1h';
export const ROLLUP_BUCKET_1D = '1d';
export const REQUESTS_RETENTION_DAYS = 30;
export const METRICS_RETENTION_DAYS = 400;
/** Jendela hari yang digabung ulang dari bucket jam (sepadan retensi requests). */
export const HOURLY_MERGE_DAYS = 31;

interface RequestRow {
  provider_slug: string | null;
  status: number | null;
  latency_ms: number | null;
  err: string | null;
  cached: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
}

interface RollupGroup {
  requests: number;
  errors: number;
  cached: number;
  tokens: number;
  latencies: number[];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function hourBucketStart(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:00:00`;
}

function nextHourStart(bucketStart: string): string {
  const d = new Date(`${bucketStart.replace(' ', 'T')}.000Z`);
  return hourBucketStart(new Date(d.getTime() + 3_600_000));
}

/** Nearest-rank percentile atas array terurut naik; null bila kosong. */
export function percentileNearestRank(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[index] ?? null;
}

async function rollupHour(env: Env, bucketStart: string): Promise<number> {
  const end = nextHourStart(bucketStart);
  await env.DB.prepare("DELETE FROM metrics_rollup WHERE bucket = '1h' AND bucket_start = ?")
    .bind(bucketStart)
    .run();
  const { results } = await env.DB.prepare(
    `SELECT provider_slug, status, latency_ms, err, cached, prompt_tokens, completion_tokens
       FROM requests
      WHERE provider_slug IS NOT NULL AND ts >= ? AND ts < ?`,
  )
    .bind(bucketStart, end)
    .all<RequestRow>();

  const groups = new Map<string, RollupGroup>();
  for (const row of results ?? []) {
    const slug = row.provider_slug;
    if (!slug) continue;
    let group = groups.get(slug);
    if (!group) {
      group = { requests: 0, errors: 0, cached: 0, tokens: 0, latencies: [] };
      groups.set(slug, group);
    }
    group.requests += 1;
    const isError = row.status === null || row.status >= 400 || (row.err !== null && row.err !== '');
    if (isError) group.errors += 1;
    const isCached = Number(row.cached ?? 0) === 1;
    if (isCached) group.cached += 1;
    group.tokens += Number(row.prompt_tokens ?? 0) + Number(row.completion_tokens ?? 0);
    // p50/p95 hanya dari request non-cached (cached=0).
    if (!isCached && typeof row.latency_ms === 'number') group.latencies.push(row.latency_ms);
  }

  for (const [slug, group] of groups) {
    group.latencies.sort((a, b) => a - b);
    const p50 = percentileNearestRank(group.latencies, 50);
    const p95 = percentileNearestRank(group.latencies, 95);
    await env.DB.prepare(
      `INSERT INTO metrics_rollup (bucket, bucket_start, provider_slug, requests, errors, cached, p50, p95, tokens)
       VALUES ('1h', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket, bucket_start, provider_slug) DO UPDATE SET
         requests = excluded.requests,
         errors = excluded.errors,
         cached = excluded.cached,
         p50 = excluded.p50,
         p95 = excluded.p95,
         tokens = excluded.tokens`,
    )
      .bind(bucketStart, slug, group.requests, group.errors, group.cached, p50, p95, group.tokens)
      .run();
  }
  return groups.size;
}

export interface HourlyRollupResult {
  buckets: Array<{ bucket_start: string; providers: number }>;
  providers: number;
}

export async function runMetricsHourlyCron(env: Env): Promise<HourlyRollupResult> {
  const now = new Date();
  const current = hourBucketStart(now);
  const previous = hourBucketStart(new Date(now.getTime() - 3_600_000));
  const out: HourlyRollupResult = { buckets: [], providers: 0 };
  for (const start of [previous, current]) {
    const providers = await rollupHour(env, start);
    out.buckets.push({ bucket_start: start, providers });
    out.providers += providers;
  }
  return out;
}

interface DailyGroupRow {
  day: string;
  provider_slug: string;
  requests: number;
  errors: number;
  cached: number;
  tokens: number;
}

function nextDayStart(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  return new Date(d.getTime() + 86_400_000).toISOString().slice(0, 10);
}

export interface DailyRollupResult {
  merged_days: number;
  merged_rows: number;
  requests_purged: number;
  metrics_purged: number;
}

export async function runMetricsDailyCron(env: Env): Promise<DailyRollupResult> {
  const { results } = await env.DB.prepare(
    `SELECT substr(bucket_start, 1, 10) AS day, provider_slug,
            SUM(requests) AS requests, SUM(errors) AS errors, SUM(cached) AS cached, SUM(tokens) AS tokens
       FROM metrics_rollup
      WHERE bucket = '1h'
        AND datetime(bucket_start) >= datetime('now', ?)
      GROUP BY day, provider_slug`,
  )
    .bind(`-${HOURLY_MERGE_DAYS} days`)
    .all<DailyGroupRow>();

  const byDay = new Map<string, DailyGroupRow[]>();
  for (const row of results ?? []) {
    const list = byDay.get(row.day) ?? [];
    list.push(row);
    byDay.set(row.day, list);
  }

  let mergedRows = 0;
  for (const [day, rows] of byDay) {
    // p50/p95 harian dari latensi requests mentah hari itu (bila masih ada).
    const dayStart = `${day} 00:00:00`;
    const dayEnd = `${nextDayStart(day)} 00:00:00`;
    const { results: latencyRows } = await env.DB.prepare(
      `SELECT provider_slug, latency_ms
         FROM requests
        WHERE provider_slug IS NOT NULL AND latency_ms IS NOT NULL
          AND COALESCE(cached, 0) = 0
          AND ts >= ? AND ts < ?`,
    )
      .bind(dayStart, dayEnd)
      .all<{ provider_slug: string; latency_ms: number }>();
    const latenciesByProvider = new Map<string, number[]>();
    for (const row of latencyRows ?? []) {
      const list = latenciesByProvider.get(row.provider_slug) ?? [];
      list.push(row.latency_ms);
      latenciesByProvider.set(row.provider_slug, list);
    }

    await env.DB.prepare("DELETE FROM metrics_rollup WHERE bucket = '1d' AND bucket_start = ?")
      .bind(day)
      .run();
    for (const row of rows) {
      const latencies = (latenciesByProvider.get(row.provider_slug) ?? []).sort((a, b) => a - b);
      await env.DB.prepare(
        `INSERT INTO metrics_rollup (bucket, bucket_start, provider_slug, requests, errors, cached, p50, p95, tokens)
         VALUES ('1d', ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bucket, bucket_start, provider_slug) DO UPDATE SET
           requests = excluded.requests,
           errors = excluded.errors,
           cached = excluded.cached,
           p50 = excluded.p50,
           p95 = excluded.p95,
           tokens = excluded.tokens`,
      )
        .bind(
          day,
          row.provider_slug,
          Number(row.requests ?? 0),
          Number(row.errors ?? 0),
          Number(row.cached ?? 0),
          percentileNearestRank(latencies, 50),
          percentileNearestRank(latencies, 95),
          Number(row.tokens ?? 0),
        )
        .run();
      mergedRows += 1;
    }
  }

  const reqPurge = await env.DB.prepare("DELETE FROM requests WHERE datetime(ts) < datetime('now', ?)")
    .bind(`-${REQUESTS_RETENTION_DAYS} days`)
    .run();
  const metPurge = await env.DB.prepare(
    "DELETE FROM metrics_rollup WHERE datetime(bucket_start) < datetime('now', ?)",
  )
    .bind(`-${METRICS_RETENTION_DAYS} days`)
    .run();

  return {
    merged_days: byDay.size,
    merged_rows: mergedRows,
    requests_purged: Number(reqPurge.meta.changes ?? 0),
    metrics_purged: Number(metPurge.meta.changes ?? 0),
  };
}
