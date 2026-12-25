/**
 * M14 (Fase 9) — circuit breaker per provider.
 *
 * Aturan:
 *   - gagal (timeout / network / 5xx) -> circuits.fails++, event `circuit.fail`
 *   - 5 gagal dalam 60 detik -> state=open, opened_at=now, event `circuit.open`,
 *     alert severity warn
 *   - state open -> provider dikeluarkan dari kandidat walau akun eligible
 *   - open + 30 detik -> half_open, satu percobaan diizinkan
 *   - half_open sukses -> closed, fails=0, event `circuit.close`
 *   - half_open gagal -> open lagi, opened_at=now
 *   - reset manual -> closed, event `circuit.reset`
 *
 * 401/429/4xx tidak pernah dihitung ke circuit.
 */
import { recordEvent } from '../lib/events.js';
import { recordAlert } from './alerts.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitRow {
  provider_slug: string;
  state: CircuitState;
  fails: number;
  opened_at: string | null;
  probe_at: string | null;
}

export type CircuitPermit = 'closed' | 'half_open' | null;

export interface CircuitFailure {
  err: string | null;
  status: number | null;
  upstream_code: string | null;
  upstream_message: string | null;
}

const OPEN_AFTER_FAILS = 5;
const FAIL_WINDOW_SECONDS = 60;
const OPEN_DURATION_SECONDS = 30;

async function ensureRow(db: D1Database, slug: string): Promise<void> {
  await db.prepare('INSERT OR IGNORE INTO circuits (provider_slug) VALUES (?)').bind(slug).run();
}

async function readRow(db: D1Database, slug: string): Promise<CircuitRow | null> {
  const row = await db
    .prepare('SELECT provider_slug, state, fails, opened_at, probe_at FROM circuits WHERE provider_slug = ?')
    .bind(slug)
    .first<CircuitRow>();
  return row ?? null;
}

function failureEventBody(slug: string, failure: CircuitFailure | null | undefined): Record<string, unknown> {
  return {
    provider_slug: slug,
    err: failure?.err ?? null,
    status: failure?.status ?? null,
    upstream_code: failure?.upstream_code ?? null,
    upstream_message: failure?.upstream_message ?? null,
  };
}

async function openCircuit(
  db: D1Database,
  slug: string,
  reason: string,
  failure?: CircuitFailure | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE circuits
          SET state = 'open', opened_at = datetime('now'), probe_at = NULL
        WHERE provider_slug = ?`,
    )
    .bind(slug)
    .run();
  const fresh = await readRow(db, slug);
  await recordEvent(db, 'circuit.open', slug, {
    provider_slug: slug,
    opened_at: fresh?.opened_at ?? null,
    fails: fresh?.fails ?? null,
    reason,
    last_failure: failure
      ? {
          err: failure.err,
          status: failure.status,
          upstream_code: failure.upstream_code,
          upstream_message: failure.upstream_message,
        }
      : null,
  });
  const dedupe = `circuit.open:${slug}:${fresh?.opened_at ?? ''}`;
  try {
    await recordAlert(db, {
      kind: 'circuit.open',
      severity: 'warn',
      ref: slug,
      body: { provider_slug: slug, reason, fails: fresh?.fails ?? null },
      dedupe_key: dedupe,
    });
  } catch {
    // kegagalan pencatatan alert tidak boleh menggagalkan request klien.
  }
}

/**
 * Minta izin memakai provider. `null` = tolak (open belum 30 detik, atau
 * half_open sedang menjalankan probe-nya satu-satunya).
 */
export async function claimCircuitPermit(
  db: D1Database,
  slug: string,
  /** Fase 39: state yang sudah dibaca lewat JOIN query rute (hemat 1 query). */
  preloadedState?: CircuitState | null,
): Promise<CircuitPermit> {
  const state = preloadedState === undefined ? (await readRow(db, slug))?.state ?? null : preloadedState;
  if (state === null || state === 'closed') return 'closed';
  if (state === 'open') {
    const res = await db
      .prepare(
        `UPDATE circuits
            SET state = 'half_open', probe_at = datetime('now')
          WHERE provider_slug = ?
            AND state = 'open'
            AND opened_at IS NOT NULL
            AND opened_at <= datetime('now', ?)`,
      )
      .bind(slug, `-${OPEN_DURATION_SECONDS} seconds`)
      .run();
    if (Number(res.meta.changes ?? 0) === 1) return 'half_open';
    return null;
  }
  // half_open: probe sedang berjalan, tolak yang lain.
  return null;
}

export async function recordCircuitFailure(
  db: D1Database,
  slug: string,
  failure?: CircuitFailure | null,
): Promise<void> {
  await ensureRow(db, slug);
  await db.prepare('UPDATE circuits SET fails = fails + 1 WHERE provider_slug = ?').bind(slug).run();
  await recordEvent(db, 'circuit.fail', slug, failureEventBody(slug, failure));
  const row = await readRow(db, slug);
  if (!row) return;
  if (row.state === 'half_open') {
    await openCircuit(db, slug, 'half_open_failed', failure);
    return;
  }
  if (row.state === 'closed') {
    const window = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM events
          WHERE kind = 'circuit.fail' AND ref = ?
            AND created_at >= datetime('now', ?)`,
      )
      .bind(slug, `-${FAIL_WINDOW_SECONDS} seconds`)
      .first<{ n: number }>();
    if ((window?.n ?? 0) >= OPEN_AFTER_FAILS) {
      await openCircuit(db, slug, 'failure_threshold', failure);
    }
  }
}

/**
 * Kegagalan terakhir yang membuka circuit. Event `circuit.fail` baru memuat
 * detail upstream; untuk event lama, fallback ke baris `requests` terakhir
 * yang benar-benar kegagalan server (5xx/timeout/network).
 */
export async function readLastCircuitFailure(
  db: D1Database,
  slug: string,
): Promise<CircuitFailure | null> {
  const event = await db
    .prepare(
      `SELECT body FROM events
        WHERE kind = 'circuit.fail' AND ref = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .bind(slug)
    .first<{ body: string | null }>();
  if (event?.body) {
    try {
      const parsed = JSON.parse(event.body) as Record<string, unknown>;
      const failure: CircuitFailure = {
        err: typeof parsed.err === 'string' ? parsed.err : null,
        status: typeof parsed.status === 'number' ? parsed.status : null,
        upstream_code: typeof parsed.upstream_code === 'string' ? parsed.upstream_code : null,
        upstream_message: typeof parsed.upstream_message === 'string' ? parsed.upstream_message : null,
      };
      if (failure.err || failure.status !== null || failure.upstream_code || failure.upstream_message) {
        return failure;
      }
    } catch {
      // body event lama/tak valid: lanjut ke fallback requests.
    }
  }
  const row = await db
    .prepare(
      `SELECT status, err FROM requests
        WHERE provider_slug = ?
          AND ((status IS NOT NULL AND status >= 500) OR err IN ('timeout', 'network'))
        ORDER BY rowid DESC LIMIT 1`,
    )
    .bind(slug)
    .first<{ status: number | null; err: string | null }>();
  if (!row) return null;
  return {
    err: row.err ?? null,
    status: row.status ?? null,
    upstream_code: null,
    upstream_message: null,
  };
}

export async function recordCircuitSuccess(db: D1Database, slug: string): Promise<void> {
  const row = await readRow(db, slug);
  if (!row) return;
  if (row.state === 'half_open') {
    await db
      .prepare(
        `UPDATE circuits
            SET state = 'closed', fails = 0, opened_at = NULL, probe_at = NULL
          WHERE provider_slug = ?`,
      )
      .bind(slug)
      .run();
    await recordEvent(db, 'circuit.close', slug, { provider_slug: slug });
  }
}

/**
 * Probe half_open berakhir tanpa hasil circuit (mis. 4xx yang tidak dihitung):
 * kembalikan ke open dengan opened_at semula agar probe berikutnya bisa jalan.
 */
export async function releaseHalfOpenProbe(db: D1Database, slug: string): Promise<void> {
  await db
    .prepare("UPDATE circuits SET state = 'open', probe_at = NULL WHERE provider_slug = ? AND state = 'half_open'")
    .bind(slug)
    .run();
}

/** Sisa detik sampai circuit open boleh dicoba lagi (minimal 1). */
export async function circuitRetryAfterSeconds(db: D1Database, slug: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT CAST(strftime('%s', opened_at) AS INTEGER) + ${OPEN_DURATION_SECONDS}
              - CAST(strftime('%s', 'now') AS INTEGER) AS secs
         FROM circuits WHERE provider_slug = ?`,
    )
    .bind(slug)
    .first<{ secs: number | null }>();
  const secs = row?.secs ?? OPEN_DURATION_SECONDS;
  return Math.max(1, Number.isFinite(secs) ? secs : OPEN_DURATION_SECONDS);
}

export async function resetCircuit(db: D1Database, slug: string): Promise<void> {
  await ensureRow(db, slug);
  await db
    .prepare(
      `UPDATE circuits
          SET state = 'closed', fails = 0, opened_at = NULL, probe_at = NULL
        WHERE provider_slug = ?`,
    )
    .bind(slug)
    .run();
  await recordEvent(db, 'circuit.reset', slug, { provider_slug: slug });
}

export async function listCircuits(db: D1Database): Promise<CircuitRow[]> {
  const { results } = await db
    .prepare(
      'SELECT provider_slug, state, fails, opened_at, probe_at FROM circuits ORDER BY provider_slug ASC',
    )
    .all<CircuitRow>();
  return results ?? [];
}
