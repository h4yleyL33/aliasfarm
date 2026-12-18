/**
 * Fase 21 — M20: webhook keluar + antrean retry + DLQ.
 *
 * - CRUD webhook: url wajib https (atau http untuk localhost/127.0.0.1 saat
 *   pengembangan), secret tidak pernah dikembalikan GET, events subset dari
 *   WEBHOOK_EVENTS dan tidak boleh kosong.
 * - Event dicatat ke `webhook_queue` hanya untuk webhook enabled yang
 *   berlangganan event tersebut.
 * - Pengiriman: body JSON, header `x-ts` (detik epoch) dan `x-sig` =
 *   hex HMAC-SHA256(secret, `${x-ts}.${body}`). Timeout 10 detik.
 * - Gagal: retry berjenjang 1,2,4,8,16 menit; setelah 5 percobaan pindah ke
 *   `dlq` (status `dead`) + event `webhook.dead`.
 * - Replay DLQ: clear attempts lalu kirim ulang sekali; sukses menandai
 *   `status='replayed'` + `replayed_at`.
 */
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { signWebhookPayload } from '../lib/secure.js';
import type { Env } from '../env.js';

export const WEBHOOK_EVENTS = [
  'otp.received',
  'account.cooling',
  'account.dormant',
  'budget.warn',
  'purge.done',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** Jeda sebelum percobaan berikutnya (menit) setelah kegagalan ke-1..5. */
export const WEBHOOK_RETRY_DELAYS_MIN = [1, 2, 4, 8, 16] as const;

export interface WebhookRow {
  id: number;
  url: string;
  secret: string;
  events: string;
  enabled: number;
  fails: number;
}

export interface PublicWebhook {
  id: number;
  url: string;
  events: string[];
  enabled: boolean;
  fails: number;
}

export interface WebhookQueueRow {
  id: number;
  webhook_id: number;
  event: string;
  body_json: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  signature_ts: string | null;
}

export interface DlqRow {
  id: number;
  event: string;
  webhook_id: number | null;
  body_json: string;
  headers_json: string;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  signature_ts: string | null;
  status: string;
  replayed_at: string | null;
}

export interface PublicDlq {
  id: number;
  event: string;
  webhook_id: number | null;
  body_json: string;
  headers_json: string;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  signature_ts: string | null;
  status: string;
  replayed_at: string | null;
}

function parseEvents(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function toPublicWebhook(row: WebhookRow): PublicWebhook {
  return {
    id: Number(row.id),
    url: row.url,
    events: parseEvents(row.events),
    enabled: Number(row.enabled) === 1,
    fails: Number(row.fails ?? 0),
  };
}

export function toPublicDlq(row: DlqRow): PublicDlq {
  return {
    id: Number(row.id),
    event: row.event,
    webhook_id: row.webhook_id === null || row.webhook_id === undefined ? null : Number(row.webhook_id),
    body_json: row.body_json,
    headers_json: row.headers_json,
    attempts: Number(row.attempts),
    next_attempt_at: row.next_attempt_at ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    signature_ts: row.signature_ts ?? null,
    status: row.status,
    replayed_at: row.replayed_at ?? null,
  };
}

/** https untuk semua host; http hanya untuk localhost/127.0.0.1 (dev/mock). */
export function isAllowedWebhookUrl(value: string): boolean {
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

const SELECT_WEBHOOK = 'SELECT id, url, secret, events, enabled, fails FROM webhooks';

export async function listWebhooks(db: D1Database): Promise<PublicWebhook[]> {
  const { results } = await db.prepare(`${SELECT_WEBHOOK} ORDER BY id ASC`).all<WebhookRow>();
  return (results ?? []).map(toPublicWebhook);
}

export async function getWebhook(db: D1Database, id: number): Promise<WebhookRow | null> {
  return db.prepare(`${SELECT_WEBHOOK} WHERE id = ?`).bind(id).first<WebhookRow>();
}

export interface WebhookCreateInput {
  url: string;
  secret: string;
  events: string[];
}

export const WEBHOOK_SECRET_MIN = 16;
export const WEBHOOK_SECRET_MAX = 128;

export async function createWebhook(db: D1Database, input: WebhookCreateInput): Promise<PublicWebhook> {
  if (!isAllowedWebhookUrl(input.url)) throw new AppError('VALIDATION', { field: 'url' });
  if (input.secret.length < WEBHOOK_SECRET_MIN || input.secret.length > WEBHOOK_SECRET_MAX) {
    throw new AppError('VALIDATION', { field: 'secret' });
  }
  if (input.events.length === 0) throw new AppError('VALIDATION', { field: 'events' });
  for (const event of input.events) {
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) {
      throw new AppError('VALIDATION', { field: 'events' });
    }
  }
  const unique = Array.from(new Set(input.events));
  const result = await db
    .prepare('INSERT INTO webhooks (url, secret, events, enabled, fails) VALUES (?, ?, ?, 1, 0)')
    .bind(input.url, input.secret, JSON.stringify(unique))
    .run();
  const id = Number(result.meta?.last_row_id ?? NaN);
  const row = Number.isFinite(id)
    ? await getWebhook(db, id)
    : await db.prepare(`${SELECT_WEBHOOK} WHERE id = last_insert_rowid()`).first<WebhookRow>();
  if (!row) throw new AppError('INTERNAL', 'webhook');
  return toPublicWebhook(row);
}

export async function patchWebhook(
  db: D1Database,
  id: number,
  patch: { enabled: boolean },
): Promise<PublicWebhook | null> {
  const existing = await getWebhook(db, id);
  if (!existing) return null;
  await db
    .prepare('UPDATE webhooks SET enabled = ? WHERE id = ?')
    .bind(patch.enabled ? 1 : 0, id)
    .run();
  const row = await getWebhook(db, id);
  return row ? toPublicWebhook(row) : null;
}

export async function deleteWebhook(db: D1Database, id: number): Promise<boolean> {
  const existing = await getWebhook(db, id);
  if (!existing) return false;
  // Baris antrean milik webhook dihapus; baris dlq sengaja dibiarkan dengan
  // webhook_id menggantung (tanpa FK) sebagai jejak kegagalan.
  await db.batch([
    db.prepare('DELETE FROM webhook_queue WHERE webhook_id = ?').bind(id),
    db.prepare('DELETE FROM webhooks WHERE id = ?').bind(id),
  ]);
  return true;
}

export interface WebhookEventPayload {
  id: string;
  event: WebhookEvent;
  ref: string | null;
  data: unknown;
  created_at: string;
}

/**
 * Catat event ke antrean untuk semua webhook enabled yang berlangganan.
 * Mengembalikan jumlah baris antrean yang dibuat.
 */
export async function enqueueWebhookEvent(
  db: D1Database,
  event: WebhookEvent,
  ref: string | null,
  data: unknown,
): Promise<number> {
  const { results } = await db
    .prepare('SELECT id, events FROM webhooks WHERE enabled = 1 ORDER BY id ASC')
    .all<{ id: number; events: string }>();
  const matching = (results ?? []).filter((row) => parseEvents(row.events).includes(event));
  if (matching.length === 0) return 0;
  const body: WebhookEventPayload = {
    id: crypto.randomUUID(),
    event,
    ref,
    data,
    created_at: new Date().toISOString(),
  };
  const bodyJson = JSON.stringify(body);
  for (const row of matching) {
    await db
      .prepare('INSERT INTO webhook_queue (webhook_id, event, body_json) VALUES (?, ?, ?)')
      .bind(row.id, event, bodyJson)
      .run();
  }
  return matching.length;
}

interface DeliveryResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

async function deliverOnce(url: string, secret: string, body: string, ts: number): Promise<DeliveryResult> {
  const sig = await signWebhookPayload(secret, String(ts), body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ts': String(ts),
        'x-sig': sig,
      },
      body,
      signal: controller.signal,
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, error: null };
    return { ok: false, status: res.status, error: `http_${res.status}` };
  } catch (error) {
    return { ok: false, status: null, error: error instanceof Error ? error.message : 'fetch_error' };
  } finally {
    clearTimeout(timer);
  }
}

function refFromBody(bodyJson: string): string | null {
  try {
    const parsed = JSON.parse(bodyJson) as { ref?: unknown };
    return typeof parsed.ref === 'string' && parsed.ref.length > 0 ? parsed.ref : null;
  } catch {
    return null;
  }
}

export interface WebhookCronResult {
  processed: number;
  delivered: number;
  retried: number;
  dead: number;
}

/**
 * Cron `* * * * *`: kirim antrean yang sudah jatuh tempo, jadwalkan retry,
 * atau pindahkan ke DLQ setelah 5 percobaan gagal.
 */
export async function runWebhookCron(env: Env): Promise<WebhookCronResult> {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT q.id, q.webhook_id, q.event, q.body_json, q.attempts, q.next_attempt_at,
              q.last_error, q.created_at, q.signature_ts, w.url, w.secret
         FROM webhook_queue q
         JOIN webhooks w ON w.id = q.webhook_id
        WHERE w.enabled = 1
          AND datetime(q.next_attempt_at) <= datetime('now')
        ORDER BY q.id ASC
        LIMIT 50`,
    )
    .all<WebhookQueueRow & { url: string; secret: string }>();
  const rows = results ?? [];
  let delivered = 0;
  let retried = 0;
  let dead = 0;

  for (const row of rows) {
    const ts = Math.floor(Date.now() / 1000);
    const result = await deliverOnce(row.url, row.secret, row.body_json, ts);
    const attempts = Number(row.attempts) + 1;

    if (result.ok) {
      await db.batch([
        db.prepare('DELETE FROM webhook_queue WHERE id = ?').bind(row.id),
        db.prepare('UPDATE webhooks SET fails = 0 WHERE id = ?').bind(row.webhook_id),
      ]);
      delivered += 1;
      continue;
    }

    if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
      const headersJson = JSON.stringify({ 'content-type': 'application/json', 'x-ts': String(ts) });
      const ins = await db
        .prepare(
          `INSERT INTO dlq (event, webhook_id, body_json, headers_json, attempts, next_attempt_at,
                            last_error, created_at, signature_ts, status, replayed_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, datetime('now'), ?, 'dead', NULL)`,
        )
        .bind(
          row.event,
          row.webhook_id,
          row.body_json,
          headersJson,
          attempts,
          result.error ?? 'delivery_failed',
          String(ts),
        )
        .run();
      const dlqId = Number(ins.meta?.last_row_id ?? 0);
      await db.batch([
        db.prepare('DELETE FROM webhook_queue WHERE id = ?').bind(row.id),
        db.prepare('UPDATE webhooks SET fails = fails + 1 WHERE id = ?').bind(row.webhook_id),
      ]);
      await recordEvent(db, 'webhook.dead', refFromBody(row.body_json) ?? `webhook:${row.webhook_id}`, {
        webhook_id: Number(row.webhook_id),
        dlq_id: dlqId,
        event: row.event,
        attempts,
        last_error: result.error,
      });
      dead += 1;
      continue;
    }

    const delayMin = WEBHOOK_RETRY_DELAYS_MIN[attempts - 1] ?? 16;
    // signature_ts menyimpan ts percobaan terakhir; percobaan berikutnya
    // selalu menghitung ulang x-ts/x-sig.
    await db.batch([
      db
        .prepare(
          `UPDATE webhook_queue
              SET attempts = ?, last_error = ?, next_attempt_at = datetime('now', ?),
                  signature_ts = ?
            WHERE id = ?`,
        )
        .bind(attempts, result.error, `+${delayMin} minutes`, String(ts), row.id),
      db.prepare('UPDATE webhooks SET fails = fails + 1 WHERE id = ?').bind(row.webhook_id),
    ]);
    retried += 1;
  }

  return { processed: rows.length, delivered, retried, dead };
}

const SELECT_DLQ =
  'SELECT id, event, webhook_id, body_json, headers_json, attempts, next_attempt_at, last_error, created_at, signature_ts, status, replayed_at FROM dlq';

export async function listDlq(db: D1Database): Promise<PublicDlq[]> {
  const { results } = await db.prepare(`${SELECT_DLQ} ORDER BY id ASC`).all<DlqRow>();
  return (results ?? []).map(toPublicDlq);
}

export interface ReplayResult {
  delivered: boolean;
  error: string | null;
  dlq: PublicDlq;
}

/** Clear attempts lalu kirim ulang sekali. */
export async function replayDlq(env: Env, id: number): Promise<ReplayResult> {
  const db = env.DB;
  const row = await db.prepare(`${SELECT_DLQ} WHERE id = ?`).bind(id).first<DlqRow>();
  if (!row) throw new AppError('NOT_FOUND');
  if (row.status === 'replayed') throw new AppError('ALREADY_REPLAYED');

  await db.prepare('UPDATE dlq SET attempts = 0, last_error = NULL WHERE id = ?').bind(id).run();

  let delivered = false;
  let error: string | null = null;
  const webhook =
    row.webhook_id === null
      ? null
      : await db.prepare(`${SELECT_WEBHOOK} WHERE id = ?`).bind(row.webhook_id).first<WebhookRow>();
  if (!webhook) {
    error = 'webhook_missing';
  } else if (Number(webhook.enabled) !== 1) {
    error = 'webhook_disabled';
  } else {
    const ts = Math.floor(Date.now() / 1000);
    const result = await deliverOnce(webhook.url, webhook.secret, row.body_json, ts);
    delivered = result.ok;
    error = result.error;
    await db.prepare('UPDATE dlq SET signature_ts = ? WHERE id = ?').bind(String(ts), id).run();
  }

  if (delivered) {
    await db
      .prepare(
        "UPDATE dlq SET status = 'replayed', replayed_at = datetime('now'), attempts = 0, last_error = NULL WHERE id = ?",
      )
      .bind(id)
      .run();
  } else {
    await db
      .prepare("UPDATE dlq SET attempts = 1, last_error = ? WHERE id = ?")
      .bind(error ?? 'replay_failed', id)
      .run();
  }

  const fresh = await db.prepare(`${SELECT_DLQ} WHERE id = ?`).bind(id).first<DlqRow>();
  if (!fresh) throw new AppError('NOT_FOUND');
  return { delivered, error, dlq: toPublicDlq(fresh) };
}
