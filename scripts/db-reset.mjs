#!/usr/bin/env node
/**
 * Reset D1 lokal ke nol lalu apply semua migrasi + seed.
 * Dipakai `npm run db:reset:local`.
 *
 * Yang dihapus hanya `.wrangler/state` (D1/KV/R2 lokal). Kode, migrasi, dan
 * fixture smoke tidak disentuh.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATE = join(ROOT, '.wrangler', 'state');
const IS_WIN = process.platform === 'win32';
const BIN = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');

console.log('[reset] menghapus .wrangler/state');
if (existsSync(STATE)) rmSync(STATE, { recursive: true, force: true });
else console.log('[reset] .wrangler/state memang belum ada');

console.log('[reset] wrangler d1 migrations apply aliasfarm --local');
const result = spawnSync(BIN, ['d1', 'migrations', 'apply', 'aliasfarm', '--local'], {
  cwd: ROOT,
  shell: IS_WIN,
  env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
  stdio: 'inherit',
});

if (result.status !== 0) {
  console.error(`[reset] GAGAL, exit=${result.status}`);
  process.exit(result.status ?? 1);
}

console.log('[reset] selesai: database lokal kosong -> skema 001 -> seed 002');