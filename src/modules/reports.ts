/**
 * Fase 17 — M17 laporan: cohort retensi akun & biaya token per provider/hari,
 * plus ekspor CSV (header tetap, tanpa BOM).
 */
import { AppError } from '../lib/errors.js';

export const COST_DEFAULT_DAYS = 30;
export const COST_MAX_DAYS = 400;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Persentil linear (interpolasi) atas array terurut naik. */
export function percentileLinear(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0] ?? null;
  const pos = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return round2(a + (b - a) * (pos - lo));
}

export interface CohortRow {
  provider_slug: string;
  accounts: number;
  median_days: number | null;
  p25_days: number | null;
  p75_days: number | null;
}

/**
 * Cohort per provider: jumlah akun dan hari bertahan
 * (created_at -> COALESCE(dormant_at, purged_at, now)): median, p25, p75.
 */
export async function cohortReport(db: D1Database): Promise<CohortRow[]> {
  const { results } = await db
    .prepare(
      `SELECT provider_slug,
              julianday(COALESCE(dormant_at, purged_at, datetime('now'))) - julianday(created_at) AS days
         FROM accounts`,
    )
    .all<{ provider_slug: string; days: number | null }>();
  const byProvider = new Map<string, number[]>();
  for (const row of results ?? []) {
    const days = typeof row.days === 'number' && Number.isFinite(row.days) ? row.days : 0;
    const list = byProvider.get(row.provider_slug) ?? [];
    list.push(days);
    byProvider.set(row.provider_slug, list);
  }
  const out: CohortRow[] = [];
  for (const [provider, values] of [...byProvider.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = [...values].sort((a, b) => a - b);
    out.push({
      provider_slug: provider,
      accounts: sorted.length,
      median_days: percentileLinear(sorted, 50),
      p25_days: percentileLinear(sorted, 25),
      p75_days: percentileLinear(sorted, 75),
    });
  }
  return out;
}

export interface CostDay {
  date: string;
  tokens: number;
}

export interface CostProviderRow {
  provider_slug: string;
  total_tokens: number;
  by_day: CostDay[];
}

export interface CostReport {
  days: number;
  from: string;
  to: string;
  providers: CostProviderRow[];
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function costDateRange(days: number, now = new Date()): string[] {
  const dates: string[] = [];
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = days - 1; i >= 0; i--) dates.push(isoDate(new Date(base - i * 86_400_000)));
  return dates;
}

/** Token per provider per hari dari bucket harian; hari kosong bernilai 0. */
export async function costReport(db: D1Database, days: number): Promise<CostReport> {
  if (!Number.isInteger(days) || days < 1 || days > COST_MAX_DAYS) {
    throw new AppError('VALIDATION', { field: 'days' });
  }
  const dates = costDateRange(days);
  const from = dates[0] ?? isoDate(new Date());
  const to = dates[dates.length - 1] ?? isoDate(new Date());
  const { results } = await db
    .prepare(
      `SELECT bucket_start, provider_slug, tokens
         FROM metrics_rollup
        WHERE bucket = '1d' AND bucket_start >= ? AND bucket_start <= ?`,
    )
    .bind(from, to)
    .all<{ bucket_start: string; provider_slug: string; tokens: number | null }>();

  const tokenMap = new Map<string, Map<string, number>>();
  for (const row of results ?? []) {
    let map = tokenMap.get(row.provider_slug);
    if (!map) {
      map = new Map<string, number>();
      tokenMap.set(row.provider_slug, map);
    }
    map.set(row.bucket_start, (map.get(row.bucket_start) ?? 0) + Number(row.tokens ?? 0));
  }

  const providers: CostProviderRow[] = [];
  for (const provider of [...tokenMap.keys()].sort((a, b) => a.localeCompare(b))) {
    const map = tokenMap.get(provider) ?? new Map<string, number>();
    const byDay: CostDay[] = dates.map((date) => ({ date, tokens: map.get(date) ?? 0 }));
    const total = byDay.reduce((sum, item) => sum + item.tokens, 0);
    providers.push({ provider_slug: provider, total_tokens: total, by_day: byDay });
  }
  return { days, from, to, providers };
}

function csvField(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvLines(header: string[], rows: Array<Array<string | number | null>>): string {
  const lines = [header.map(csvField).join(',')];
  for (const row of rows) lines.push(row.map(csvField).join(','));
  return `${lines.join('\n')}\n`;
}

export const COHORT_CSV_HEADER = ['provider_slug', 'accounts', 'median_days', 'p25_days', 'p75_days'];
export const COST_CSV_HEADER = ['provider_slug', 'days', 'total_tokens'];

export function cohortCsv(rows: CohortRow[]): string {
  return csvLines(
    COHORT_CSV_HEADER,
    rows.map((r) => [r.provider_slug, r.accounts, r.median_days, r.p25_days, r.p75_days]),
  );
}

export function costCsv(report: CostReport): string {
  return csvLines(
    COST_CSV_HEADER,
    report.providers.map((p) => [p.provider_slug, report.days, p.total_tokens]),
  );
}
