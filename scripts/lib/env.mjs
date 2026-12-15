/**
 * Env bersama untuk harness acceptance.
 *
 * Tujuan: satu tempat untuk konstanta yang dipakai smoke.mjs dan tes fase
 * berikutnya, supaya tidak ada angka/port yang disalin di banyak file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.SMOKE_PORT ?? 8787);
export const BASE = `http://${HOST}:${PORT}`;
export const IS_WIN = process.platform === 'win32';

export function readApiKey(ROOT) {
  const target = join(ROOT, '.dev.vars');
  if (!existsSync(target)) return '';
  const line = readFileSync(target, 'utf8')
    .split(/\r?\n/)
    .find((row) => row.startsWith('API_KEY='));
  return line ? line.slice('API_KEY='.length).trim() : '';
}

export function readDevVars(ROOT) {
  const target = join(ROOT, '.dev.vars');
  if (!existsSync(target)) return {};
  const out = {};
  for (const row of readFileSync(target, 'utf8').split(/\r?\n/)) {
    if (!row || row.startsWith('#')) continue;
    const index = row.indexOf('=');
    if (index < 1) continue;
    out[row.slice(0, index).trim()] = row.slice(index + 1).trim();
  }
  return out;
}
