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

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitRow {
  provider_slug: string;
  state: CircuitState;
  fails: number;
  opened_at: string | null;
  probe_at: string | null;
}

export type CircuitPermit = 'closed' | 'half_open' | null;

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

async function openCircuit(db: D1Database, slug: string, reason: string): Promise<void> {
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
  });
  const dedupe = `circuit.open:${slug}:${fresh?.opened_at ?? ''}`;
  try {
    await db
      .prepare(
        `INSERT INTO alerts (kind, severity, ref, body, dedupe_key)
         VALUES ('circuit.open', 'warn', ?, ?, ?)`,
      )
      .bind(slug, JSON.stringify({ provider_slug: slug, reason, fails: fresh?.fails ?? null }), dedupe)
      .run();
  } catch {
    // dedupe_key unik tidak wajib; kegagalan pencatatan alert tidak boleh
    // menggagalkan request klien.
  }
}

/**
 * Minta izin memakai provider. `null` = tolak (open belum 30 detik, atau
 * half_open sedang menjalankan probe-nya satu-satunya).
 */
export async function claimCircuitPermit(db: D1Database, slug: string): Promise<CircuitPermit> {
  const row = await readRow(db, slug);
  if (!row || row.state === 'closed') return 'closed';
  if (row.state === 'open') {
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

export async function recordCircuitFailure(db: D1Database, slug: string): Promise<void> {
  await ensureRow(db, slug);
  await db.prepare('UPDATE circuits SET fails = fails + 1 WHERE provider_slug = ?').bind(slug).run();
  await recordEvent(db, 'circuit.fail', slug, { provider_slug: slug });
  const row = await readRow(db, slug);
  if (!row) return;
  if (row.state === 'half_open') {
    await openCircuit(db, slug, 'half_open_failed');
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
      await openCircuit(db, slug, 'failure_threshold');
    }
  }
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
