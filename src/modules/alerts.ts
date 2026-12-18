/**
 * Fase 16 — M16 alert & notifikasi Telegram.
 *
 * - Ambang severity dari `settings.alert_min_severity` (info|warn|crit);
 *   alert di bawah ambang tetap disimpan, tidak dikirim.
 * - Dedupe: `dedupe_key` yang sama dalam 30 menit tidak membuat baris baru;
 *   `suppressed_count` pada baris pertama bertambah.
 * - Silence: `PATCH /api/alerts/:id/silence` mengisi `silenced_until`.
 * - Cron tiap menit mengirim alert yang belum terkirim, tidak disenyapkan,
 *   dan memenuhi ambang ke Telegram Bot API; sukses mengisi `sent_at`,
 *   gagal mencatat `error` dan berhenti setelah 5 percobaan.
 */
import type { Env } from '../env.js';
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { getSetting } from '../lib/settings.js';

export const ALERT_SEVERITIES = ['info', 'warn', 'crit'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const DEDUPE_WINDOW_MINUTES = 30;
export const MAX_SEND_ATTEMPTS = 5;
export const ALERT_RETENTION_DAYS = 90;
export const ALERTS_DEFAULT_LIMIT = 100;
export const ALERTS_MAX_LIMIT = 500;

const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 1, warn: 2, crit: 3 };

export function severityRank(severity: string): number {
  return SEVERITY_RANK[severity as AlertSeverity] ?? 0;
}

export async function getAlertMinSeverity(db: D1Database): Promise<AlertSeverity> {
  const raw = (await getSetting(db, 'alert_min_severity')) ?? 'warn';
  const value = raw.trim().toLowerCase();
  return (ALERT_SEVERITIES as readonly string[]).includes(value) ? (value as AlertSeverity) : 'warn';
}

export interface AlertInput {
  kind: string;
  severity: AlertSeverity;
  ref?: string | null;
  body?: unknown;
  dedupe_key?: string | null;
}

export interface RecordAlertResult {
  id: number;
  suppressed: boolean;
  suppressed_count: number;
}

/**
 * Catat alert. Bila `dedupe_key` sama sudah ada dalam 30 menit terakhir,
 * baris pertama yang dipertahankan dan `suppressed_count`-nya bertambah.
 */
export async function recordAlert(db: D1Database, input: AlertInput): Promise<RecordAlertResult> {
  const dedupeKey = input.dedupe_key ?? null;
  const bodyText = input.body === undefined ? null : JSON.stringify(input.body);
  // severity=crit tidak pernah diredam dedupe: selalu baris baru.
  if (dedupeKey && input.severity !== 'crit') {
    const existing = await db
      .prepare(
        `SELECT id, suppressed_count FROM alerts
          WHERE dedupe_key = ?
            AND created_at IS NOT NULL
            AND datetime(created_at) >= datetime('now', ?)
          ORDER BY id ASC
          LIMIT 1`,
      )
      .bind(dedupeKey, `-${DEDUPE_WINDOW_MINUTES} minutes`)
      .first<{ id: number; suppressed_count: number }>();
    if (existing) {
      const next = Number(existing.suppressed_count ?? 0) + 1;
      await db.prepare('UPDATE alerts SET suppressed_count = ? WHERE id = ?').bind(next, existing.id).run();
      return { id: Number(existing.id), suppressed: true, suppressed_count: next };
    }
  }
  const result = await db
    .prepare(
      `INSERT INTO alerts (kind, severity, ref, body, dedupe_key, created_at, suppressed_count, attempts)
       VALUES (?, ?, ?, ?, ?, datetime('now'), 0, 0)`,
    )
    .bind(input.kind, input.severity, input.ref ?? null, bodyText, dedupeKey)
    .run();
  return { id: Number(result.meta.last_row_id ?? 0), suppressed: false, suppressed_count: 0 };
}

export interface AlertRow {
  id: number;
  kind: string;
  severity: string;
  ref: string | null;
  body: unknown;
  sent_at: string | null;
  dedupe_key: string | null;
  silenced_until: string | null;
  error: string | null;
  suppressed_count: number;
  attempts: number;
  created_at: string | null;
}

interface RawAlertRow {
  id: number;
  kind: string;
  severity: string;
  ref: string | null;
  body: string | null;
  sent_at: string | null;
  dedupe_key: string | null;
  silenced_until: string | null;
  error: string | null;
  suppressed_count: number;
  attempts: number;
  created_at: string | null;
}

function parseBody(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toPublicAlert(row: RawAlertRow): AlertRow {
  return { ...row, body: parseBody(row.body) };
}

const ALERT_COLUMNS =
  'id, kind, severity, ref, body, sent_at, dedupe_key, silenced_until, error, suppressed_count, attempts, created_at';

export async function getAlert(db: D1Database, id: number): Promise<AlertRow | null> {
  const row = await db.prepare(`SELECT ${ALERT_COLUMNS} FROM alerts WHERE id = ?`).bind(id).first<RawAlertRow>();
  return row ? toPublicAlert(row) : null;
}

export interface ListAlertsOptions {
  since?: string;
  failed?: boolean;
  limit?: number;
}

export async function listAlerts(db: D1Database, options: ListAlertsOptions = {}): Promise<AlertRow[]> {
  const rawLimit = options.limit ?? ALERTS_DEFAULT_LIMIT;
  const limit = Math.min(Math.max(1, rawLimit), ALERTS_MAX_LIMIT);
  const where: string[] = [];
  const bind: unknown[] = [];
  if (options.since) {
    where.push('created_at > ?');
    bind.push(options.since);
  }
  if (options.failed) {
    where.push('sent_at IS NULL AND attempts >= ?');
    bind.push(MAX_SEND_ATTEMPTS);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`SELECT ${ALERT_COLUMNS} FROM alerts ${clause} ORDER BY id DESC LIMIT ?`)
    .bind(...bind, limit)
    .all<RawAlertRow>();
  return (results ?? []).map(toPublicAlert);
}

export async function silenceAlert(db: D1Database, id: number, minutes: number): Promise<AlertRow> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    throw new AppError('VALIDATION', { field: 'minutes' });
  }
  const res = await db
    .prepare("UPDATE alerts SET silenced_until = datetime('now', ?) WHERE id = ?")
    .bind(`+${minutes} minutes`, id)
    .run();
  if (Number(res.meta.changes ?? 0) === 0) throw new AppError('NOT_FOUND');
  const row = await getAlert(db, id);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

function alertText(alert: RawAlertRow): string {
  const ref = alert.ref ? ` ref=${alert.ref}` : '';
  const body = alert.body ? `\n${alert.body}` : '';
  return `[${alert.severity}] ${alert.kind}${ref}${body}`.slice(0, 4000);
}

async function sendTelegram(env: Env, alert: RawAlertRow): Promise<{ ok: boolean; error: string | null }> {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT) {
    return { ok: false, error: 'telegram_not_configured' };
  }
  const url =
    env.TELEGRAM_SEND_URL && env.TELEGRAM_SEND_URL.length > 0
      ? env.TELEGRAM_SEND_URL
      : `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text: alertText(alert) }),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    try {
      const data = (await res.json()) as { ok?: boolean };
      if (data && data.ok === false) return { ok: false, error: 'telegram_rejected' };
    } catch {
      // Respons 2xx tanpa JSON tetap dianggap terkirim.
    }
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export interface AlertCronResult {
  candidates: number;
  below_threshold: number;
  sent: number;
  failed: number;
  dead: number;
  purged: number;
}

export async function runAlertCron(env: Env): Promise<AlertCronResult> {
  const minSeverity = await getAlertMinSeverity(env.DB);
  const minRank = severityRank(minSeverity);
  // Retensi: hapus alert lebih tua dari 90 hari.
  const purgeRes = await env.DB.prepare(
    "DELETE FROM alerts WHERE created_at IS NOT NULL AND datetime(created_at) < datetime('now', ?)",
  )
    .bind(`-${ALERT_RETENTION_DAYS} days`)
    .run();
  const purged = Number(purgeRes.meta.changes ?? 0);
  const { results } = await env.DB.prepare(
    `SELECT ${ALERT_COLUMNS} FROM alerts
      WHERE sent_at IS NULL
        AND attempts < ?
        AND (silenced_until IS NULL OR datetime(silenced_until) <= datetime('now'))
      ORDER BY id ASC
      LIMIT 100`,
  )
    .bind(MAX_SEND_ATTEMPTS)
    .all<RawAlertRow>();

  const out: AlertCronResult = { candidates: 0, below_threshold: 0, sent: 0, failed: 0, dead: 0, purged };
  for (const alert of results ?? []) {
    if (severityRank(alert.severity) < minRank) {
      out.below_threshold += 1;
      continue;
    }
    out.candidates += 1;
    const result = await sendTelegram(env, alert);
    if (result.ok) {
      await env.DB.prepare(
        "UPDATE alerts SET sent_at = datetime('now'), error = NULL, attempts = attempts + 1 WHERE id = ?",
      )
        .bind(alert.id)
        .run();
      out.sent += 1;
    } else {
      const attemptsAfter = alert.attempts + 1;
      await env.DB.prepare('UPDATE alerts SET error = ?, attempts = attempts + 1 WHERE id = ?')
        .bind(result.error ?? 'unknown_error', alert.id)
        .run();
      out.failed += 1;
      // attempts=5 dan belum terkirim -> event alert.dead (sekali saja per alert).
      if (attemptsAfter >= MAX_SEND_ATTEMPTS) {
        const deadRef = `alert:${alert.id}`;
        const existing = await env.DB.prepare(
          "SELECT 1 AS x FROM events WHERE kind = 'alert.dead' AND ref = ? LIMIT 1",
        )
          .bind(deadRef)
          .first<{ x: number }>();
        if (!existing) {
          await recordEvent(env.DB, 'alert.dead', deadRef, {
            alert_id: alert.id,
            kind: alert.kind,
            severity: alert.severity,
            attempts: attemptsAfter,
            error: result.error ?? 'unknown_error',
          });
          out.dead += 1;
        }
      }
    }
  }
  return out;
}
