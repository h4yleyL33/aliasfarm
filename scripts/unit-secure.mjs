#!/usr/bin/env node
/**
 * Fase 10 — unit test perbandingan waktu-konstan `src/lib/secure.ts`.
 *
 * Node tidak bisa mengimpor `.ts` langsung, jadi file dikompilasi dulu
 * dengan tsc (konfigurasi sama seperti `npm run typecheck`: types hanya
 * @cloudflare/workers-types) ke folder sementara, lalu diimpor.
 * Folder sementara dibersihkan otomatis di akhir.
 *
 * Empat kasus wajib (PRD Fase 10):
 *   1. string sama    -> cocok (true)
 *   2. beda 1 karakter di karakter terakhir -> tidak cocok (false)
 *   3. panjang berbeda -> tidak cocok (false)
 *   4. tanpa kebocoran posisi: beda di posisi mana pun (awal/tengah/akhir)
 *      tetap false, hasil selalu boolean murni (tanpa indeks), dan stabil
 *      diulang.
 *
 * Exit code 0 hanya bila semua kasus PASS.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const results = [];
function report(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [unit] ${name}${detail ? ` -> ${detail}` : ''}`);
}

// ---------- kompilasi ----------
const outDir = mkdtempSync(join(tmpdir(), 'aliasfarm-unit-'));
const tsc = spawnSync(process.execPath, [
  TSC_BIN,
  join(ROOT, 'src', 'lib', 'secure.ts'),
  '--outDir', outDir,
  '--module', 'esnext',
  '--target', 'es2022',
  '--moduleResolution', 'bundler',
  '--skipLibCheck',
  '--types', '@cloudflare/workers-types',
], { cwd: ROOT, encoding: 'utf8' });

if (tsc.status !== 0) {
  console.error('tsc compile gagal:');
  console.error(tsc.stdout || '');
  console.error(tsc.stderr || '');
  rmSync(outDir, { recursive: true, force: true });
  process.exit(1);
}

// ---------- impor modul hasil kompilasi ----------
// secure.js mengimpor ./errors.js (juga hasil kompilasi) — rantai import tertutup.
const { timingSafeEqual } = await import(pathToFileURL(join(outDir, 'secure.js')).href);

// Worker punya crypto.subtle global; Node juga (>=19). Guard untuk versi lama.
if (!globalThis.crypto?.subtle) {
  const { webcrypto } = await import('node:crypto');
  globalThis.crypto = webcrypto;
}

// ---------- kasus 1: string sama -> cocok ----------
{
  const key = 'dev_api_key_replace_me_0123456789';
  const ok = await timingSafeEqual(key, key);
  report('timingSafeEqual: string sama -> match', ok === true, `hasil=${ok}`);
}

// ---------- kasus 2: beda 1 karakter di karakter terakhir -> tidak cocok ----------
{
  const a = 'dev_api_key_replace_me_0123456789';
  const b = `${a.slice(0, -1)}X`; // hanya karakter terakhir berbeda
  const ok = await timingSafeEqual(a, b);
  report('timingSafeEqual: beda 1 karakter di akhir -> no match', ok === false, `hasil=${ok}`);
}

// ---------- kasus 3: panjang berbeda -> tidak cocok ----------
{
  const ok = await timingSafeEqual('abc', 'abcd');
  report('timingSafeEqual: panjang berbeda -> no match', ok === false, `hasil=${ok}`);
}

// ---------- kasus 4: tanpa kebocoran posisi ----------
{
  const base = 'super_secret_router_key_value';
  const variants = {
    awal: `X${base.slice(1)}`,
    tengah: `${base.slice(0, 9)}Y${base.slice(10)}`,
    akhir: `${base.slice(0, -1)}Z`,
  };
  let allFalse = true;
  for (const [label, v] of Object.entries(variants)) {
    const ok = await timingSafeEqual(base, v);
    if (ok !== false) allFalse = false;
    void label;
  }
  // Hasil harus boolean murni (tidak membocorkan indeks/posisi berbeda).
  const pureBoolean = typeof (await timingSafeEqual(base, base)) === 'boolean'
    && typeof (await timingSafeEqual(base, variants.awal)) === 'boolean';
  // Stabil diulang (deterministik, tanpa side channel pada hasil).
  const stable = (await timingSafeEqual(base, variants.tengah)) === (await timingSafeEqual(base, variants.tengah));
  report('timingSafeEqual: tanpa kebocoran posisi (awal/tengah/akhir=false, boolean murni, stabil)',
    allFalse && pureBoolean && stable, `all_false=${allFalse} pure_boolean=${pureBoolean} stable=${stable}`);
}

// ---------- ringkasan ----------
const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log(`unit: ${pass} pass / ${fail} fail`);

rmSync(outDir, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
