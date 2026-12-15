#!/usr/bin/env node
/**
 * Acceptance harness Fase 0.
 *
 * Menjalankan `wrangler dev --local`, menunggu siap, lalu menguji kontrak HTTP.
 * Semua fixture dibuat oleh skrip ini sendiri (tidak diasumsikan ada di repo),
 * dan dihapus lagi setelah tes supaya `git status` tetap bersih.
 *
 * Exit code 0 hanya bila semua assertion PASS.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT ?? 8787);
const BASE = `http://127.0.0.1:${PORT}`;
const HOST = '127.0.0.1';

const IS_WIN = process.platform === 'win32';
const BIN = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');

// ---------- fixture sementara ----------

const TMP_DIR = join(ROOT, '.wrangler', 'smoke');
const BIG_FILE = join(TMP_DIR, '2mb.json');

function cleanup() {
  rmSync(BIG_FILE, { force: true });
}

function ensureDevVars() {
  const target = join(ROOT, '.dev.vars');
  if (existsSync(target)) return { created: false, target };
  const example = join(ROOT, '.dev.vars.example');
  writeFileSync(target, readFileSync(example));
  return { created: true, target };
}

function writeBigFixture() {
  mkdirSync(TMP_DIR, { recursive: true });
  const pad = 'a'.repeat(2 * 1024 * 1024); // 2 MB payload
  writeFileSync(BIG_FILE, JSON.stringify({ pad }));
  return readFileSync(BIG_FILE);
}

// ---------- server ----------

function startDev(log) {
  const child = spawn(BIN, ['dev', '--local', '--port', String(PORT), '--ip', HOST], {
    cwd: ROOT,
    shell: IS_WIN,
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (chunk) => log.push(chunk.toString('utf8'));
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => log.push(`[wrangler exited code=${code}]\n`));
  return child;
}

function stopDev(child) {
  if (!child || child.killed) return;
  if (IS_WIN) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: true, stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHealth(log, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.status === 200) return true;
    } catch {
      // server belum siap
    }
    await sleep(500);
  }
  throw new Error(`wrangler dev tidak siap dalam ${timeoutMs}ms\n${log.join('')}`);
}

// ---------- assertions ----------

const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
  } catch (error) {
    results.push({ name, ok: false, detail: error?.message ?? String(error) });
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function parseEnvelope(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Dibaca setelah .dev.vars dipastikan ada (lihat main), bukan saat modul dimuat.
let API_KEY = '';

function readApiKey() {
  const line = readFileSync(join(ROOT, '.dev.vars'), 'utf8')
    .split(/\r?\n/)
    .find((row) => row.startsWith('API_KEY='));
  return line ? line.slice('API_KEY='.length).trim() : '';
}

// ---------- main ----------

const log = [];
let child;
let exitCode = 0;

try {
  const devVars = ensureDevVars();
  if (devVars.created) log.push('[smoke] .dev.vars dibuat dari .dev.vars.example\n');
  API_KEY = readApiKey();

  const bigBody = writeBigFixture();
  log.push(`[smoke] fixture ${BIG_FILE} = ${bigBody.byteLength} byte\n`);

  child = startDev(log);
  await waitForHealth(log);
  log.push('[smoke] server siap\n');

  await check('GET /api/health -> 200 {"ok":true}', async () => {
    const res = await fetch(`${BASE}/api/health`);
    const raw = await res.text();
    expect(res.status === 200, `status ${res.status}, body ${raw}`);
    const body = parseEnvelope(raw);
    expect(body && body.ok === true, `body tidak {"ok":true}: ${raw}`);
    return raw.trim();
  });

  await check('GET /api/personas tanpa key -> 401 UNAUTHORIZED', async () => {
    const res = await fetch(`${BASE}/api/personas`);
    const raw = await res.text();
    expect(res.status === 401, `status ${res.status}, body ${raw}`);
    const body = parseEnvelope(raw);
    expect(body?.code === 'UNAUTHORIZED', `code bukan UNAUTHORIZED: ${raw}`);
    expect(body?.error === true, `envelope tanpa error:true: ${raw}`);
    return raw.trim();
  });

  await check('GET /api/tidak-ada dengan key -> 404 NOT_FOUND', async () => {
    const res = await fetch(`${BASE}/api/tidak-ada`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    const raw = await res.text();
    expect(res.status === 404, `status ${res.status}, body ${raw}`);
    const body = parseEnvelope(raw);
    expect(body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${raw}`);
    return raw.trim();
  });

  await check('POST /api/personas body 2 MB -> 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await fetch(`${BASE}/api/personas`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      body: bigBody,
    });
    const raw = await res.text();
    expect(res.status === 413, `status ${res.status}, body ${raw.slice(0, 300)}`);
    const body = parseEnvelope(raw);
    expect(body?.code === 'PAYLOAD_TOO_LARGE', `code bukan PAYLOAD_TOO_LARGE: ${raw.slice(0, 300)}`);
    return raw.trim();
  });

  await check('GET /v1/models -> 503 ROUTER_OFF', async () => {
    const res = await fetch(`${BASE}/v1/models`);
    const raw = await res.text();
    expect(res.status === 503, `status ${res.status}, body ${raw}`);
    const body = parseEnvelope(raw);
    expect(body?.code === 'ROUTER_OFF', `code bukan ROUTER_OFF: ${raw}`);
    return raw.trim();
  });
} catch (error) {
  results.push({ name: 'harness', ok: false, detail: error?.message ?? String(error) });
} finally {
  stopDev(child);
  await sleep(1500);
  cleanup();
}

// ---------- report ----------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log('===== SMOKE FASE 0 =====');
for (const [index, result] of results.entries()) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'} [${index + 1}] ${result.name}`);
  console.log(`     -> ${String(result.detail).split('\n')[0]}`);
}
console.log(`----- ${passed} pass / ${failed} fail -----`);

if (failed > 0) {
  console.log('===== WRANGLER LOG =====');
  console.log(log.join('').slice(-4000));
  exitCode = 1;
}

process.exit(exitCode);