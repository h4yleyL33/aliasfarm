/**
 * Fase 16 — M16 insiden.
 *
 * - `POST /api/incidents {title, severity}` membuka insiden (timeline
 *   append-only `[{action, at}]`) dan mencatat alert `crit` kind `incident.open`.
 * - `PATCH /api/incidents/:id/close` menutup insiden dan menambah timeline.
 * - `GET /api/incidents` mengembalikan daftar (default semua, `?open=1` hanya
 *   yang masih terbuka).
 */
import { AppError } from '../lib/errors.js';
import { recordAlert, type AlertSeverity } from './alerts.js';

export interface IncidentTimelineEntry {
  action: string;
  at: string;
}

export interface IncidentRow {
  id: number;
  title: string;
  severity: string;
  opened_at: string;
  closed_at: string | null;
  timeline: IncidentTimelineEntry[];
}

interface RawIncidentRow {
  id: number;
  title: string;
  severity: string;
  opened_at: string;
  closed_at: string | null;
  timeline: string | null;
}

function parseTimeline(raw: string | null): IncidentTimelineEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as IncidentTimelineEntry[];
  } catch {
    // timeline rusak -> kosong
  }
  return [];
}

function toPublicIncident(row: RawIncidentRow): IncidentRow {
  return { ...row, timeline: parseTimeline(row.timeline) };
}

const INCIDENT_COLUMNS = 'id, title, severity, opened_at, closed_at, timeline';

export interface CreateIncidentInput {
  title: string;
  severity: AlertSeverity;
}

export async function createIncident(db: D1Database, input: CreateIncidentInput): Promise<IncidentRow> {
  const at = new Date().toISOString();
  const timeline: IncidentTimelineEntry[] = [{ action: 'opened', at }];
  const result = await db
    .prepare(
      `INSERT INTO incidents (title, severity, opened_at, closed_at, timeline)
       VALUES (?, ?, datetime('now'), NULL, ?)`,
    )
    .bind(input.title, input.severity, JSON.stringify(timeline))
    .run();
  const id = Number(result.meta.last_row_id ?? 0);
  await recordAlert(db, {
    kind: 'incident.open',
    severity: 'crit',
    ref: `incident:${id}`,
    body: { incident_id: id, title: input.title, severity: input.severity },
    dedupe_key: `incident:${id}:open`,
  });
  const row = await getIncident(db, id);
  if (!row) throw new AppError('INTERNAL');
  return row;
}

export async function getIncident(db: D1Database, id: number): Promise<IncidentRow | null> {
  const row = await db
    .prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE id = ?`)
    .bind(id)
    .first<RawIncidentRow>();
  return row ? toPublicIncident(row) : null;
}

export async function listIncidents(db: D1Database, openOnly = false): Promise<IncidentRow[]> {
  const { results } = openOnly
    ? await db
        .prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC`)
        .all<RawIncidentRow>()
    : await db.prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents ORDER BY opened_at DESC, id DESC`).all<RawIncidentRow>();
  return (results ?? []).map(toPublicIncident);
}

export async function closeIncident(db: D1Database, id: number): Promise<IncidentRow> {
  const current = await getIncident(db, id);
  if (!current) throw new AppError('NOT_FOUND');
  if (current.closed_at !== null) return current;
  const at = new Date().toISOString();
  const timeline = [...current.timeline, { action: 'closed', at }];
  await db
    .prepare("UPDATE incidents SET closed_at = datetime('now'), timeline = ? WHERE id = ?")
    .bind(JSON.stringify(timeline), id)
    .run();
  const updated = await getIncident(db, id);
  if (!updated) throw new AppError('INTERNAL');
  return updated;
}
