#!/usr/bin/env node
/**
 * Acceptance harness aliasfarm.
 *
 * Menjalankan `wrangler dev --local`, menunggu siap, lalu menguji kontrak HTTP.
 * Semua fixture dibuat oleh skrip ini sendiri (tidak diasumsikan ada di repo),
 * dan dihapus lagi setelah tes supaya `git status` tetap bersih.
 *
 * Blok yang diuji:
 *   Fase 0 — skeleton, envelope error, body guard, health, router off
 *   Fase 2 — vault: password/TOTP/backup codes, reveal, paritas RFC 6238
 *
 * Exit code 0 hanya bila semua assertion PASS.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, HOST, PORT, IS_WIN, readApiKey } from './lib/env.mjs';
import { openLocalDatabase } from './lib/d1.mjs';
import { base32Decode, totp as referenceTotp, selfTest as rfcSelfTest } from './lib/rfc6238.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');

// ---------- fixture sementara ----------

const TMP_DIR = join(ROOT, '.wrangler', 'smoke');
const BIG_FILE = join(TMP_DIR, '2mb.json');

const F2_PREFIX = 'f02-';
const F2_DOMAIN = 'example.test';
const ALIAS_A = `${F2_PREFIX}a1@${F2_DOMAIN}`;
const ALIAS_B = `${F2_PREFIX}a2@${F2_DOMAIN}`;
/** Timestamp tetap untuk uji paritas TOTP: tidak ada balapan batas langkah. */
const TOTP_AT = 1_700_000_000;

const log = [];
const results = [];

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

/** Baris fixture Fase 2 dihapus supaya run berulang tidak kena UNIQUE alias. */
function purgeFixtures(label) {
  try {
    const { db } = openLocalDatabase(ROOT);
    try {
      const removed = db
        .prepare('DELETE FROM accounts WHERE alias LIKE ?')
        .run(`${F2_PREFIX}%@${F2_DOMAIN}`);
      log.push(`[smoke] ${label}: hapus ${removed.changes} baris fixture\n`);
    } finally {
      db.close();
    }
  } catch (error) {
    log.push(`[smoke] ${label}: lewati pembersihan D1 (${error.message})\n`);
  }
}

// ---------- server ----------

function startDev() {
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

async function waitForHealth(timeoutMs = 90_000) {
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

let API_KEY = '';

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

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function authHeaders(extra = {}) {
  return { authorization: `Bearer ${API_KEY}`, ...extra };
}

async function getJson(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: options.noKey ? {} : authHeaders(),
  });
  const raw = await res.text();
  return { status: res.status, raw, body: parseJson(raw) };
}

async function postJson(path, payload, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: options.noKey ? { 'content-type': 'application/json' } : authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  return { status: res.status, raw, body: parseJson(raw) };
}

const SECRET_KEYS = [
  'password',
  'password_ct',
  'password_iv',
  'totp_secret',
  'totp_secret_ct',
  'totp_secret_iv',
  'backup_codes',
  'backup_codes_ct',
  'backup_codes_iv',
  'access_token',
  'refresh_token',
  'session_blob',
];

// ---------- main ----------

let child;
let exitCode = 0;

const state = {
  accountA: null,
  accountB: null,
  secretsA: null,
  secretsB: null,
};

try {
  const devVars = ensureDevVars();
  if (devVars.created) log.push('[smoke] .dev.vars dibuat dari .dev.vars.example\n');
  API_KEY = readApiKey(ROOT);

  purgeFixtures('pra-tes');

  const bigBody = writeBigFixture();
  log.push(`[smoke] fixture ${BIG_FILE} = ${bigBody.byteLength} byte\n`);

  child = startDev();
  await waitForHealth();
  log.push('[smoke] server siap\n');

  // ================= Fase 0 =================

  await check('F0 GET /api/health -> 200 {"ok":true}', async () => {
    const res = await fetch(`${BASE}/api/health`);
    const raw = await res.text();
    expect(res.status === 200, `status ${res.status}, body ${raw}`);
    const body = parseJson(raw);
    expect(body && body.ok === true, `body tidak {"ok":true}: ${raw}`);
    return raw.trim();
  });

  await check('F0 GET /api/personas tanpa key -> 401 UNAUTHORIZED', async () => {
    const res = await fetch(`${BASE}/api/personas`);
    const raw = await res.text();
    expect(res.status === 401, `status ${res.status}, body ${raw}`);
    const body = parseJson(raw);
    expect(body?.code === 'UNAUTHORIZED', `code bukan UNAUTHORIZED: ${raw}`);
    expect(body?.error === true, `envelope tanpa error:true: ${raw}`);
    return raw.trim();
  });

  await check('F0 GET /api/tidak-ada dengan key -> 404 NOT_FOUND', async () => {
    const res = await fetch(`${BASE}/api/tidak-ada`, { headers: authHeaders() });
    const raw = await res.text();
    expect(res.status === 404, `status ${res.status}, body ${raw}`);
    const body = parseJson(raw);
    expect(body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${raw}`);
    return raw.trim();
  });

  await check('F0 POST /api/personas body 2 MB -> 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await fetch(`${BASE}/api/personas`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: bigBody,
    });
    const raw = await res.text();
    expect(res.status === 413, `status ${res.status}, body ${raw.slice(0, 300)}`);
    const body = parseJson(raw);
    expect(body?.code === 'PAYLOAD_TOO_LARGE', `code bukan PAYLOAD_TOO_LARGE: ${raw.slice(0, 300)}`);
    return raw.trim();
  });

  await check('F0 GET /v1/models -> 503 ROUTER_OFF', async () => {
    const res = await fetch(`${BASE}/v1/models`);
    const raw = await res.text();
    expect(res.status === 503, `status ${res.status}, body ${raw}`);
    const body = parseJson(raw);
    expect(body?.code === 'ROUTER_OFF', `code bukan ROUTER_OFF: ${raw}`);
    return raw.trim();
  });

  // ================= Fase 2 — vault =================

  await check('F2 POST /api/accounts #1 -> 201, password 24 / totp 32 / 10 backup codes', async () => {
    const res = await postJson('/api/accounts', {
      alias: ALIAS_A,
      provider_slug: 'kiro',
      email: ALIAS_A,
    });
    if (res.status !== 201) throw new Error(`status ${res.status}, body ${res.raw}`);
    const { account, secrets } = res.body ?? {};
    expect(account && Number.isInteger(account.id), `account.id hilang: ${res.raw.slice(0, 300)}`);
    expect(secrets, `secrets hilang: ${res.raw.slice(0, 300)}`);
    expect(secrets.password?.length === 24, `password bukan 24 karakter: ${secrets.password?.length}`);
    expect(/[A-Z]/.test(secrets.password), 'password tanpa huruf besar');
    expect(/[a-z]/.test(secrets.password), 'password tanpa huruf kecil');
    expect(/[0-9]/.test(secrets.password), 'password tanpa angka');
    expect(/[^A-Za-z0-9]/.test(secrets.password), 'password tanpa simbol');
    expect(secrets.totp_secret?.length === 32, `totp_secret bukan 32 karakter: ${secrets.totp_secret?.length}`);
    expect(base32Decode(secrets.totp_secret).length === 20, 'totp_secret bukan 20 byte');
    expect(Array.isArray(secrets.backup_codes) && secrets.backup_codes.length === 10, 'backup codes bukan 10');
    expect(new Set(secrets.backup_codes).size === 10, 'backup codes ada duplikat');
    expect(secrets.backup_codes.every((code) => /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(code)), 'format backup code salah');
    expect(!SECRET_KEYS.some((key) => key in account), `account memuat kolom rahasia: ${res.raw.slice(0, 300)}`);
    state.accountA = account;
    state.secretsA = secrets;
    return `id=${account.id} password_len=${secrets.password.length} backup=${secrets.backup_codes.length}`;
  });

  await check('F2 POST /api/accounts #2 -> 201, password & TOTP beda dari akun #1', async () => {
    const res = await postJson('/api/accounts', {
      alias: ALIAS_B,
      provider_slug: 'kiro',
      email: ALIAS_B,
    });
    if (res.status !== 201) throw new Error(`status ${res.status}, body ${res.raw}`);
    const { account, secrets } = res.body ?? {};
    expect(Number.isInteger(account?.id), 'account.id hilang');
    expect(secrets?.password?.length === 24, 'password bukan 24 karakter');
    expect(secrets.password !== state.secretsA.password, 'password dua akun identik');
    expect(secrets.totp_secret !== state.secretsA.totp_secret, 'secret TOTP dua akun identik');
    state.accountB = account;
    state.secretsB = secrets;
    return `id=${account.id} password_unik=true totp_unik=true`;
  });

  await check('F2 POST /api/accounts #1 dengan rahasia di body -> 400 VALIDATION', async () => {
    const res = await postJson('/api/accounts', {
      alias: `${F2_PREFIX}leak@${F2_DOMAIN}`,
      provider_slug: 'kiro',
      email: `${F2_PREFIX}leak@${F2_DOMAIN}`,
      password: 'kirim-sendiri',
    });
    expect(res.status === 400, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'VALIDATION', `code bukan VALIDATION: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'secrets', `detail.field bukan secrets: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F2 GET /api/accounts -> 200 tanpa kolom rahasia', async () => {
    const res = await getJson('/api/accounts');
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const rows = res.body?.accounts;
    expect(Array.isArray(rows) && rows.length >= 2, `accounts bukan array >=2: ${res.raw.slice(0, 300)}`);
    const mine = rows.filter((row) => row.alias === ALIAS_A || row.alias === ALIAS_B);
    expect(mine.length === 2, `baris fixture tidak ditemukan: ${mine.length}`);
    for (const row of mine) {
      const leaked = SECRET_KEYS.filter((key) => key in row);
      expect(leaked.length === 0, `kolom rahasia bocor: ${leaked.join(',')}`);
      expect(row.has_password === true && row.has_totp === true && row.has_backup_codes === true, 'flag has_* tidak true');
    }
    expect(!res.raw.includes(state.secretsA.password), 'respons memuat password plaintext');
    expect(!res.raw.includes(state.secretsA.totp_secret), 'respons memuat secret TOTP plaintext');
    return `rows=${rows.length} bocor=0`;
  });

  await check('F2 POST /api/accounts/:id/reveal?field=password -> sama dengan saat dibuat', async () => {
    const res = await postJson(`/api/accounts/${state.accountA.id}/reveal?field=password`, {});
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.password === state.secretsA.password, 'password hasil reveal beda dari saat dibuat');
    return `round_trip=true len=${res.body.password.length}`;
  });

  await check('F2 reveal field=totp -> sama dengan saat dibuat', async () => {
    const res = await postJson(`/api/accounts/${state.accountA.id}/reveal?field=totp`, {});
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.totp_secret === state.secretsA.totp_secret, 'secret TOTP hasil reveal beda');
    return 'round_trip=true';
  });

  await check('F2 reveal field=backup_codes -> 10 kode sama dengan saat dibuat', async () => {
    const res = await postJson(`/api/accounts/${state.accountA.id}/reveal?field=backup_codes`, {});
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    const got = JSON.stringify(res.body?.backup_codes);
    expect(got === JSON.stringify(state.secretsA.backup_codes), 'backup codes hasil reveal beda');
    return `count=${res.body.backup_codes.length}`;
  });

  await check('F2 referensi TOTP Node cocok dengan vektor RFC 6238', async () => {
    const mismatches = rfcSelfTest();
    expect(mismatches.length === 0, `vektor gagal: ${mismatches.join('; ')}`);
    return 'T=59/1111111109/1234567890/2000000000 cocok';
  });

  await check('F2 Worker TOTP == referensi Node pada timestamp yang sama', async () => {
    const secret = base32Decode(state.secretsA.totp_secret);
    const expected = referenceTotp(secret, TOTP_AT, { digits: 6 });
    const ok = await postJson(`/api/accounts/${state.accountA.id}/verify-totp`, {
      code: expected,
      at: TOTP_AT,
    });
    expect(ok.status === 200, `status ${ok.status}, body ${ok.raw.slice(0, 200)}`);
    expect(ok.body?.valid === true, `kode referensi ditolak Worker: ${ok.raw.slice(0, 200)}`);
    const wrong = String((Number(expected) + 1) % 1_000_000).padStart(6, '0');
    const bad = await postJson(`/api/accounts/${state.accountA.id}/verify-totp`, {
      code: wrong,
      at: TOTP_AT,
    });
    expect(bad.body?.valid === false, `kode salah diterima: ${bad.raw.slice(0, 200)}`);
    return `at=${TOTP_AT} code=${expected} valid=true; wrong valid=false`;
  });

  await check('F2 reveal tanpa key -> 401 UNAUTHORIZED', async () => {
    const res = await fetch(`${BASE}/api/accounts/${state.accountA.id}/reveal?field=password`, {
      method: 'POST',
    });
    const raw = await res.text();
    expect(res.status === 401, `status ${res.status}, body ${raw}`);
    expect(parseJson(raw)?.code === 'UNAUTHORIZED', `code bukan UNAUTHORIZED: ${raw}`);
    return raw.trim();
  });

  await check('F2 POST /api/accounts alias duplikat -> 409 CONFLICT', async () => {
    const res = await postJson('/api/accounts', { alias: ALIAS_A, provider_slug: 'kiro', email: ALIAS_A });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'CONFLICT', `code bukan CONFLICT: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F2 POST /api/accounts tanpa alias -> 400 VALIDATION', async () => {
    const res = await postJson('/api/accounts', { provider_slug: 'kiro' });
    expect(res.status === 400, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'VALIDATION', `code bukan VALIDATION: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'alias', `detail.field bukan alias: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });
} catch (error) {
  results.push({ name: 'harness', ok: false, detail: error?.message ?? String(error) });
} finally {
  stopDev(child);
  await sleep(1500);

  // Dibaca setelah server mati supaya file sqlite tidak terkunci.
  if (state.accountA && state.secretsA) {
    await check('F2 D1 menyimpan ciphertext, bukan password plaintext', async () => {
      const { db } = openLocalDatabase(ROOT);
      try {
        const row = db
          .prepare('SELECT password_ct, password_iv, totp_secret_ct, backup_codes_ct FROM accounts WHERE id = ?')
          .get(state.accountA.id);
        expect(row, 'baris akun tidak ditemukan di D1');
        expect(row.password_ct && row.password_ct !== state.secretsA.password, 'password_ct kosong atau plaintext');
        expect(row.password_ct.includes(state.secretsA.password) === false, 'password_ct memuat plaintext');
        expect(row.totp_secret_ct !== state.secretsA.totp_secret, 'totp_secret_ct plaintext');
        expect(!row.backup_codes_ct?.includes(state.secretsA.backup_codes[0]), 'backup_codes_ct memuat plaintext');
        expect(Buffer.from(row.password_iv, 'base64').length === 12, 'iv bukan 12 byte base64');
        expect(Buffer.from(row.password_ct, 'base64').length >= 24, 'ct lebih pendek dari plaintext');

        const other = db
          .prepare('SELECT password_iv, totp_secret_iv FROM accounts WHERE id = ?')
          .get(state.accountB.id);
        expect(other, 'baris akun #2 tidak ditemukan');
        expect(other.password_iv !== row.password_iv, 'iv password dipakai ulang antar akun');
        expect(other.totp_secret_iv !== row.totp_secret_iv, 'iv TOTP dipakai ulang antar akun');

        return `ct_len=${row.password_ct.length} iv_unik=true plaintext_absent=true`;
      } finally {
        db.close();
      }
    });
  }

  purgeFixtures('pasca-tes');

  await check('F2 log wrangler tidak memuat plaintext rahasia', async () => {
    const text = log.join('');
    const leaked = [];
    if (state.secretsA) {
      if (text.includes(state.secretsA.password)) leaked.push('password');
      if (text.includes(state.secretsA.totp_secret)) leaked.push('totp_secret');
      if (text.includes(state.secretsA.backup_codes[0])) leaked.push('backup_code');
    }
    expect(leaked.length === 0, `plaintext muncul di log: ${leaked.join(',')}`);
    return `log_len=${text.length} bersih=true`;
  });

  cleanup();
}

// ---------- report ----------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log('===== SMOKE aliasfarm (Fase 0 + Fase 2) =====');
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
