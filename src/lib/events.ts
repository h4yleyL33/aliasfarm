/**
 * Tabel `events` — jejak kejadian operasional (tanpa data rahasia).
 * `ref` adalah objek yang terlibat (alias, domain, dsb), `body` JSON ringkas.
 */
export async function recordEvent(
  db: D1Database,
  kind: string,
  ref: string | null,
  body?: unknown,
): Promise<void> {
  const payload = body === undefined ? null : JSON.stringify(body);
  await db
    .prepare('INSERT INTO events (kind, ref, body) VALUES (?, ?, ?)')
    .bind(kind, ref, payload)
    .run();
}
