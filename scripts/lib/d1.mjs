/**
 * D1 lokal untuk harness acceptance: buka file sqlite milik wrangler/miniflare,
 * siapkan baris prasyarat, dan bersihkan lagi setelah tes.
 *
 * Dipakai `scripts/smoke.mjs`. Memakai `node:sqlite` bawaan Node 22+ supaya
 * harness tidak menambah dependency.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const D1_SEGMENTS = ['v3', 'd1', 'miniflare-D1DatabaseObject'];

/** Buka D1 lokal pada direktori state tertentu (mis. hasil `--persist-to`). */
export function openDatabaseAt(stateRoot) {
  const dir = join(stateRoot, ...D1_SEGMENTS);
  if (!existsSync(dir)) {
    throw new Error(`state D1 lokal tidak ada di ${dir}. Jalankan: npm run db:reset:local`);
  }
  const files = readdirSync(dir).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
  for (const name of files) {
    const db = new DatabaseSync(join(dir, name));
    const hit = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='providers'").all();
    if (hit.length > 0) return { db, path: join(dir, name) };
    db.close();
  }
  throw new Error('file sqlite D1 tidak memuat tabel providers. Jalankan: npm run db:reset:local');
}

export function openLocalDatabase(ROOT) {
  return openDatabaseAt(join(ROOT, '.wrangler', 'state'));
}
