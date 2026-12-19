/**
 * Tabel `events` — jejak kejadian operasional (tanpa data rahasia).
 * `ref` adalah objek yang terlibat (alias, domain, dsb), `body` JSON ringkas.
 *
 * Fase 24: kapasitas dibatasi 100.000 baris. Setelah INSERT, bila jumlah baris
 * melewati batas, baris tertua dihapus (termasuk menyisakan ruang untuk satu
 * baris ringkasan) lalu event `events.pruned` dicatat langsung tanpa rekursi.
 * Hasil akhir selalu <= EVENTS_CAP dan selalu ada event ringkasan terbaru.
 */
export const EVENTS_CAP = 100000;
export const EVENTS_SUMMARY_KIND = 'events.pruned';

async function insertEvent(
  db: D1Database,
  kind: string,
  ref: string | null,
  payload: string | null,
): Promise<void> {
  await db
    .prepare('INSERT INTO events (kind, ref, body) VALUES (?, ?, ?)')
    .bind(kind, ref, payload)
    .run();
}

export async function recordEvent(
  db: D1Database,
  kind: string,
  ref: string | null,
  body?: unknown,
): Promise<void> {
  const payload = body === undefined ? null : JSON.stringify(body);
  await insertEvent(db, kind, ref, payload);

  const countRow = await db.prepare('SELECT COUNT(*) AS n FROM events').first<{ n: number }>();
  const total = Number(countRow?.n ?? 0);
  if (total <= EVENTS_CAP) return;

  // Hapus baris tertua sebanyak kelebihan + 1 supaya event ringkasan tetap
  // masuk dalam batas EVENTS_CAP.
  const deleted = total - EVENTS_CAP + 1;
  await db
    .prepare(
      'DELETE FROM events WHERE rowid IN (SELECT rowid FROM events ORDER BY rowid ASC LIMIT ?)',
    )
    .bind(deleted)
    .run();
  const remainingRow = await db.prepare('SELECT COUNT(*) AS n FROM events').first<{ n: number }>();
  const kept = Number(remainingRow?.n ?? Math.max(0, total - deleted));
  // Ditulis langsung lewat insertEvent (bukan recordEvent) agar tidak rekursi.
  await insertEvent(
    db,
    EVENTS_SUMMARY_KIND,
    null,
    JSON.stringify({ cap: EVENTS_CAP, deleted, kept, trigger: kind }),
  );
}
