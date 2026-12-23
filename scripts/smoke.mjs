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
import { spawn, spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, HOST, PORT, IS_WIN, readApiKey, readDevVars } from './lib/env.mjs';
import { openDatabaseAt, openLocalDatabase } from './lib/d1.mjs';
import { base32Decode, totp as referenceTotp, selfTest as rfcSelfTest } from './lib/rfc6238.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Entry wrangler diluncurkan lewat `node` langsung (bukan .cmd via shell) supaya
// child.pid = PID node sungguhan; taskkill /T lalu treesa ke cli.js + workerd.
const WRANGLER_JS = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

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

/** Baris fixture dihapus supaya run berulang tidak kena UNIQUE alias/label. */
function purgeFixtures(label) {
  try {
    const { db } = openLocalDatabase(ROOT);
    try {
      const steps = [
        ['DELETE FROM accounts WHERE alias LIKE ?', `${F2_PREFIX}%@${F2_DOMAIN}`],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f03-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f03-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f03-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f03-%'],
        ['DELETE FROM personas WHERE label LIKE ?', 'f03-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f03-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f03-%'],
        ['DELETE FROM otps WHERE alias LIKE ?', 'f04-%'],
        ['DELETE FROM parsers WHERE provider_slug LIKE ?', 'f04-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f04-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f04-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f04-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f04-%'],
        ['DELETE FROM personas WHERE label LIKE ?', 'f04-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f04-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f04-%'],
        ['DELETE FROM otps WHERE alias LIKE ?', 'f05-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f05-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f05-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f05-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f05-%'],
        ['DELETE FROM personas WHERE label LIKE ?', 'f05-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f05-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f05-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f05-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f06-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f06-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f06-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f06-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f06-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f07-%'],
        ['DELETE FROM alerts WHERE ref LIKE ?', 'f07-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f07-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f07-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f07-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f07-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f07-%'],
        ['DELETE FROM circuits WHERE provider_slug LIKE ?', 'f08-%'],
        ['DELETE FROM sticky WHERE provider_slug LIKE ?', 'f08-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f08-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f08-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f08-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f08-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f08-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f08-%'],
        ['DELETE FROM cache WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM circuits WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM sticky WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM alerts WHERE ref LIKE ?', 'f09-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f09-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f09-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f09-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f09-%'],
        // Fase 10: rotate fixtures.
        ['DELETE FROM accounts WHERE alias LIKE ?', 'f10-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f10-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f10-%'],
        // Fase 11: client key & pagar fixtures.
        ['DELETE FROM client_keys WHERE label LIKE ?', 'f11-%'],
        ['DELETE FROM cache WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM circuits WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM sticky WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f11-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f11-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f11-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f11-%'],
        // Fase 12: dashboard fixtures.
        ['DELETE FROM client_keys WHERE label LIKE ?', 'f12-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f12-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f12-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f12-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f12-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f12-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f12-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f12-%'],
        // Fase 13: purge & arsip fixtures.
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f13-%'],
        ['DELETE FROM otps WHERE alias LIKE ?', 'f13-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f13-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f13-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f13-%'],
        ['DELETE FROM tombstones WHERE alias LIKE ?', 'f13-%'],
        // Fase 14: backup & DR fixtures.
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f14-%'],
        ['DELETE FROM otps WHERE alias LIKE ?', 'f14-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f14-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f14-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f14-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f14-%'],
        // Fase 15: domain pool + backup encryption/large fixtures.
        ['DELETE FROM otps WHERE alias LIKE ?', 'f15-%'],
        ['DELETE FROM aliases WHERE alias LIKE ?', 'f15-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f15-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f15-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f15-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f15-%'],
        ['DELETE FROM domains WHERE domain = ?', 'gmail.com'],
        // Fase 16: alert & insiden fixtures.
        ['DELETE FROM alerts WHERE ref LIKE ?', 'f16-%'],
        ['DELETE FROM alerts WHERE kind LIKE ?', 'f16.%'],
        ['DELETE FROM events WHERE kind = ?', 'alert.dead'],
        // Fase 17: metrik & laporan fixtures.
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f17-%'],
        ['DELETE FROM metrics_rollup WHERE provider_slug LIKE ?', 'f17-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f17-%'],
        // Fase 18: kartu & telepon fixtures.
        ['DELETE FROM cards WHERE label LIKE ?', 'f18-%'],
        ['DELETE FROM phones WHERE label LIKE ?', 'f18-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f18-%'],
        // Fase 19: ledger kredit fixtures.
        ['DELETE FROM credits_ledger WHERE account_id IN (SELECT id FROM accounts WHERE alias LIKE ?)', 'f19-%'],
        ['DELETE FROM accounts WHERE alias LIKE ?', 'f19-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f19-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f19-%'],
        // Fase 20: rescue queue fixtures.
        ['DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias LIKE ?)', 'f20-%'],
        ['DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE provider_slug LIKE ?)', 'f20-%'],
        ['DELETE FROM alerts WHERE ref LIKE ?', 'f20-%'],
        ['DELETE FROM alerts WHERE dedupe_key LIKE ?', 'rescue.stale:%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f20-%'],
        ['DELETE FROM accounts WHERE alias LIKE ?', 'f20-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f20-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f20-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f20-%'],
        // Fase 21: webhook & DLQ fixtures.
        ['DELETE FROM webhook_queue WHERE webhook_id IN (SELECT id FROM webhooks WHERE url LIKE ?)', '%f21%'],
        ['DELETE FROM dlq WHERE body_json LIKE ?', '%f21-%'],
        ['DELETE FROM webhooks WHERE url LIKE ?', '%f21%'],
        ['DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias LIKE ?)', 'f21-%'],
        ['DELETE FROM alerts WHERE ref LIKE ?', 'f21-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f21-%'],
        ['DELETE FROM events WHERE kind = ?', 'webhook.dead'],
        ['DELETE FROM accounts WHERE alias LIKE ?', 'f21-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f21-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f21-%'],
        // Fase 24: hardening fixtures.
        ['DELETE FROM webhook_queue WHERE body_json LIKE ?', '%f24-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f24-%'],
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f24-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM circuits WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM sticky WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM cache WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias LIKE ?)', 'f24-%'],
        ['DELETE FROM aliases WHERE alias LIKE ?', 'f24-%'],
        ['DELETE FROM aliases WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM accounts WHERE alias LIKE ?', 'f24-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f24-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f24-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f24-%'],
        ['DELETE FROM domains WHERE domain LIKE ?', 'f24.%'],
        // Fase 36: failover 10 akun + pemulihan inflight basi.
        ['DELETE FROM requests WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM model_map WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM model_map WHERE alias LIKE ?', 'f36-%'],
        ['DELETE FROM adapters WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM circuits WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM sticky WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM events WHERE ref LIKE ?', 'f36-%'],
        ['DELETE FROM accounts WHERE provider_slug LIKE ?', 'f36-%'],
        ['DELETE FROM providers WHERE slug LIKE ?', 'f36-%'],
      ];
      let total = 0;
      for (const [sql, pattern] of steps) total += db.prepare(sql).run(pattern).changes;
      total += db.prepare("DELETE FROM events WHERE kind IN ('f24.bulk', 'events.pruned')").run().changes;
      total += db
        .prepare("DELETE FROM alerts WHERE kind = 'incident.open' AND ref IN (SELECT 'incident:' || id FROM incidents WHERE title LIKE 'f16-%')")
        .run().changes;
      total += db.prepare("DELETE FROM incidents WHERE title LIKE 'f16-%'").run().changes;
      total += db.prepare("DELETE FROM settings WHERE key = 'f15-v1'").run().changes;
      total += db.prepare("DELETE FROM backups WHERE key LIKE 'inc/%' OR key LIKE 'backup/%'").run().changes;
      // Fase 10: settings rotate progress & router key cleanup.
      const settingsCleanup = [
        "DELETE FROM settings WHERE key IN ('rotate_progress', 'router_key', 'router_key_prev', 'router_key_prev_expires', 'purge_once', 'f14-big')",
      ];
      for (const sql of settingsCleanup) total += db.prepare(sql).run().changes;
      total += db.prepare("DELETE FROM events WHERE kind IN ('purge.report', 'purge.done', 'backup.done', 'backup.drill', 'backup.large')").run().changes;
      total += db.prepare("DELETE FROM events WHERE kind IN ('domain.mx_fail', 'domain.mx_ok', 'domain.degraded') AND (ref LIKE 'f03-%' OR ref LIKE 'f15-%' OR ref = 'gmail.com')").run().changes;
      // Kembalikan flag global ke default seed supaya run berulang tetap idempoten.
      db.prepare("UPDATE settings SET value = '0' WHERE key IN ('router_enabled', 'maintenance', 'purge_enabled')").run();
      log.push(`[smoke] ${label}: hapus ${total} baris fixture\n`);
    } finally {
      db.close();
    }
  } catch (error) {
    log.push(`[smoke] ${label}: lewati pembersihan D1 (${error.message})\n`);
  }
}

// ---------- server ----------

function startDev() {
  // Sapu workerd yatim dari run/run sebelumnya sebelum start (anti-zombie port).
  if (IS_WIN) spawnSync('taskkill', ['/F', '/IM', 'workerd.exe'], { stdio: 'ignore' });
  const child = spawn(process.execPath, [WRANGLER_JS, 'dev', '--local', '--port', String(PORT), '--ip', HOST, '--test-scheduled', '--var', `TELEGRAM_SEND_URL:${F6_MOCK_BASE}/telegram`], {
    cwd: ROOT,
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
    // Matikan tree (node -> cli.js -> workerd), lalu sapu workerd yatim yang
    // mungkin tertinggal (taskkill /T kadang tidak treesa di Windows).
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: true, stdio: 'ignore' });
    spawn('taskkill', ['/F', '/IM', 'workerd.exe'], { shell: true, stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Server sementara dengan state D1 terpisah (untuk drill restore Fase 14). */
function startAuxDev(port, persistDir) {
  const auxLog = [];
  const child = spawn(
    process.execPath,
    [
      WRANGLER_JS,
      'dev',
      '--local',
      '--port',
      String(port),
      '--inspector-port',
      String(port + 300),
      '--ip',
      HOST,
      '--persist-to',
      persistDir,
      '--test-scheduled',
    ],
    {
      cwd: ROOT,
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const onData = (chunk) => auxLog.push(chunk.toString('utf8'));
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => auxLog.push(`[aux wrangler exited code=${code}]\n`));
  return { child, log: auxLog, base: `http://${HOST}:${port}` };
}

async function waitForHealthAt(base, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.status === 200) return true;
    } catch {
      // server belum siap
    }
    await sleep(400);
  }
  throw new Error(`aux wrangler dev tidak siap di ${base} dalam ${timeoutMs}ms`);
}

function stopAuxDev(child) {
  if (!child || child.killed) return;
  if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

function waitForAuxExit(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) return resolve();
    child.once('exit', () => resolve());
    setTimeout(resolve, 3000);
  });
}

/** Terapkan migrasi ke state D1 kosong lalu kembalikan direktori state. */
function prepareEmptyState(stateDir) {
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const bin = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');
  const res = spawnSync(bin, ['d1', 'migrations', 'apply', 'aliasfarm', '--local', '--persist-to', stateDir], {
    cwd: ROOT,
    shell: IS_WIN,
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`migrasi state kosong gagal: ${res.status}\n${res.stdout ?? ''}\n${res.stderr ?? ''}`);
  }
  return stateDir;
}

function executeSqlFile(stateDir, filePath) {
  const bin = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');
  const res = spawnSync(
    bin,
    ['d1', 'execute', 'aliasfarm', '--local', '--persist-to', stateDir, '--file', filePath],
    {
      cwd: ROOT,
      shell: IS_WIN,
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) {
    throw new Error(`restore file SQL gagal: ${res.status}\n${res.stdout ?? ''}\n${res.stderr ?? ''}`);
  }
  return res.stdout ?? '';
}

function sqliteRowCounts(stateDir) {
  const { db } = openDatabaseAt(stateDir);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name")
      .all()
      .map((r) => r.name);
    const counts = {};
    for (const table of tables) counts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n);
    return { tables, counts };
  } finally {
    db.close();
  }
}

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
let ROUTER_KEY = '';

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

/**
 * Dekripsi payload backup/export (Fase 15 follow-up): nonce 12 byte +
 * AES-256-GCM dengan kunci HKDF-SHA256(VAULT_KEY, salt acak 16 byte dari
 * `settings.backup_salt`, info "aliasfarm-backup-v2").
 */
const BACKUP_HKDF_INFO = 'aliasfarm-backup-v2';

function backupSaltHex() {
  const row = allSql("SELECT value FROM settings WHERE key = 'backup_salt'")[0];
  return typeof row?.value === 'string' ? row.value : null;
}

function backupKeyBytesHkdf(saltHex = backupSaltHex()) {
  const vaultKey = readDevVars(ROOT).VAULT_KEY ?? '';
  if (!saltHex) throw new Error('settings.backup_salt belum dibuat');
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(vaultKey), Buffer.from(saltHex, 'hex'), Buffer.from(BACKUP_HKDF_INFO), 32),
  );
}

function decryptBackupBytes(buf) {
  // Format v3: "AFB3"(4) + salt(16) + nonce(12) + ciphertext + tag(16).
  const hasMagic = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'AFB3';
  let key;
  let nonce;
  let rest;
  if (hasMagic) {
    const saltHex = buf.subarray(4, 20).toString('hex');
    key = backupKeyBytesHkdf(saltHex);
    nonce = buf.subarray(20, 32);
    rest = buf.subarray(32);
  } else {
    key = backupKeyBytesHkdf();
    nonce = buf.subarray(0, 12);
    rest = buf.subarray(12);
  }
  const ciphertext = rest.subarray(0, rest.length - 16);
  const tag = rest.subarray(rest.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function backupEnvelopeSaltHex(buf) {
  if (buf.length >= 20 && buf.subarray(0, 4).toString('ascii') === 'AFB3') {
    return buf.subarray(4, 20).toString('hex');
  }
  return null;
}

let authIpCounter = 0;
function authHeaders(extra = {}) {
  const headers = { authorization: `Bearer ${API_KEY}`, ...extra };
  // Tiap panggilan harness adalah klien berbeda: beri cf-connecting-ip unik
  // agar bucket rate limit admin (kapasitas 120, refill 20/detik per IP) tidak
  // terpakai bersama oleh ratusan check dan membuat CI lambat kena 429.
  // Check rate limit admin sendiri menyetel cf-connecting-ip eksplisit.
  if (!('cf-connecting-ip' in headers)) {
    authIpCounter += 1;
    headers['cf-connecting-ip'] = `198.18.${Math.floor(authIpCounter / 250) % 256}.${(authIpCounter % 250) + 1}`;
  }
  return headers;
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

async function patchJson(path, payload, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'PATCH',
    headers: options.noKey ? { 'content-type': 'application/json' } : authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  return { status: res.status, raw, body: parseJson(raw) };
}

async function deleteJson(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'DELETE',
    headers: options.noKey ? {} : authHeaders(),
  });
  const raw = await res.text();
  return { status: res.status, raw, body: parseJson(raw) };
}

// ---------- helper Fase 4 ----------

const F4_FORWARD_TO = 'forward@example.com';
const F4_EXPLORER_EMAIL = `${BASE}/cdn-cgi/local/explorer/api/local/email/routing/send?worker=aliasfarm`;
/** Trigger scheduled handler lewat rute `--test-scheduled` milik wrangler dev. */
const F5_EXPLORER_SCHEDULED = `${BASE}/__scheduled`;
const F6_MOCK_PORT = 8788;
const F6_MOCK_BASE = `http://${HOST}:${F6_MOCK_PORT}`;
const F6_MOCK_UA = 'mock/1';

function startMock() {
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'mock-provider.mjs')], {
    cwd: ROOT,
    env: { ...process.env, MOCK_PORT: String(F6_MOCK_PORT), MOCK_HOST: HOST, MOCK_UA: F6_MOCK_UA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => log.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => log.push(chunk.toString('utf8')));
  return child;
}

async function waitForMock(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${F6_MOCK_BASE}/health`);
      if (res.status === 200) return true;
    } catch {
      // mock belum siap
    }
    await sleep(200);
  }
  throw new Error(`mock provider tidak siap dalam ${timeoutMs}ms`);
}

function stopMock(child) {
  if (!child || child.killed) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
}

async function runCron(cron = '*/15 * * * *') {
  const res = await fetch(`${F5_EXPLORER_SCHEDULED}?cron=${encodeURIComponent(cron)}`);
  const raw = await res.text();
  return { status: res.status, raw, body: parseJson(raw) };
}

async function transition(id, to, reason) {
  const payload = reason === undefined ? { to } : { to, reason };
  return postJson(`/api/accounts/${id}/transition`, payload);
}

async function walkTo(id, targets) {
  for (const to of targets) {
    const res = await transition(id, to, 'smoke_f05');
    expect(res.status === 200, `transisi ke ${to} gagal: ${res.status} ${res.raw.slice(0, 200)}`);
  }
}

/** PRD §20: akun hanya eligible bila punya token akses (`access_token`/`refresh_token`). */
function grantToken(id) {
  runSql("UPDATE accounts SET access_token = 'f05-token' WHERE id = ?", [id]);
}

function runSql(sql, params = []) {
  const { db } = openLocalDatabase(ROOT);
  try {
    return db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function allSql(sql, params = []) {
  const { db } = openLocalDatabase(ROOT);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

/** Fixture: tandai domain sehat tanpa DNS nyata (mx_ok hanya bisa 1 lewat check DoH). */
function markHealthy(domains) {
  for (const domain of domains) {
    runSql(
      "UPDATE domains SET mx_ok = 1, health = 'ok', last_ok = datetime('now') WHERE domain = ?",
      [domain],
    );
  }
}

async function sendAndLog(payload, expectForward = false) {
  const mark = log.join('').length;
  const res = await fetch(F4_EXPLORER_EMAIL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  // Baris "Email handler forwarded message" muncul ~350ms setelah respons
  // explorer (diukur via diag); poll supaya tes forward tidak flaky.
  const budget = expectForward ? 5000 : 1500;
  let forwarded = false;
  for (let waited = 0; waited < budget; waited += 200) {
    await sleep(200);
    forwarded = log.join('').slice(mark).includes('forwarded message');
    if (forwarded) break;
  }
  return { status: res.status, raw, body: parseJson(raw), forwarded };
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
let mockChild;
let exitCode = 0;

const state = {
  accountA: null,
  accountB: null,
  secretsA: null,
  secretsB: null,
  personaA: null,
  personaB: null,
  providerFixture: null,
  accountA1: null,
  accountA2: null,
  f4: {
    personaId: null,
    aliasOk: null,
    aliasOk2: null,
    aliasNew: null,
  },
  f5: {
    a: null,
    emailAlias: null,
    emailAccount: null,
  },
  f6: {
    adapterSlug: null,
    alias: null,
  },
  f7: {
    provider: 'f07-fixture',
    parProvider: 'f07-par',
    coolId: null,
    okId: null,
    throwId: null,
    authId: null,
    misId: null,
    dormantId: null,
    parIds: [],
  },
};

async function setHealthCode(slug, code) {
  const res = await patchJson(`/api/providers/${slug}`, { health_url: `${F6_MOCK_BASE}/health?code=${code}` });
  expect(res.status === 200, `PATCH health_url ${slug} -> ${res.status} ${res.raw.slice(0, 200)}`);
}

async function enableMockAdapter(slug, baseUrl = F6_MOCK_BASE) {
  const created = await postJson('/api/adapters', {
    provider_slug: slug,
    base_url: baseUrl,
    auth_style: 'none',
    extra_headers: { 'x-mock-ua': F6_MOCK_UA },
    timeout_ms: 5000,
  });
  expect(created.status === 201, `buat adapter ${slug}: ${created.status} ${created.raw.slice(0, 200)}`);
  const tested = await postJson(`/api/adapters/${slug}/test`, {});
  expect(tested.status === 200 && tested.body?.status === 200, `test adapter ${slug}: ${tested.raw.slice(0, 200)}`);
  const enabled = await patchJson(`/api/adapters/${slug}`, { enabled: true });
  expect(enabled.status === 200, `enable adapter ${slug}: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
}

try {
  const devVars = ensureDevVars();
  if (devVars.created) log.push('[smoke] .dev.vars dibuat dari .dev.vars.example\n');
  API_KEY = readApiKey(ROOT);
  ROUTER_KEY = readDevVars(ROOT).ROUTER_KEY ?? '';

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
    expect(typeof body?.message === 'string' && body.message.length > 0, `envelope message bukan string: ${raw}`);
    return raw.trim();
  });

  await check('F0 GET /api/tidak-ada dengan key -> 404 NOT_FOUND', async () => {
    const res = await fetch(`${BASE}/api/tidak-ada`, { headers: authHeaders() });
    const raw = await res.text();
    expect(res.status === 404, `status ${res.status}, body ${raw}`);
    const body = parseJson(raw);
    expect(body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${raw}`);
    expect(typeof body?.error === 'boolean' && body.error === true, `envelope error bukan boolean true: ${raw}`);
    expect(typeof body?.message === 'string' && body.message.length > 0, `envelope message bukan string: ${raw}`);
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
    expect(typeof body?.error === 'boolean' && body.error === true, `envelope error bukan boolean true: ${raw.slice(0, 300)}`);
    expect(typeof body?.message === 'string' && body.message.length > 0, `envelope message bukan string: ${raw.slice(0, 300)}`);
    return raw.trim();
  });

  await check('F0 GET /v1/models dengan ROUTER_KEY -> 200 daftar kosong saat router_enabled=0 (Fase 6/Fase 11 auth)', async () => {
    const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${ROUTER_KEY}` } });
    const raw = await res.text();
    expect(res.status === 200, `status ${res.status}, body ${raw.slice(0, 300)}`);
    const body = parseJson(raw);
    expect(body?.object === 'list' && Array.isArray(body?.data), `bentuk list salah: ${raw.slice(0, 300)}`);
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

  await check('F2 POST /api/accounts #1 dengan rahasia di body -> 422 VALIDATION', async () => {
    const res = await postJson('/api/accounts', {
      alias: `${F2_PREFIX}leak@${F2_DOMAIN}`,
      provider_slug: 'kiro',
      email: `${F2_PREFIX}leak@${F2_DOMAIN}`,
      password: 'kirim-sendiri',
    });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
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

  await check('F2 POST /api/accounts tanpa alias -> 422 VALIDATION', async () => {
    const res = await postJson('/api/accounts', { provider_slug: 'kiro' });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'VALIDATION', `code bukan VALIDATION: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'alias', `detail.field bukan alias: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });
  // ================= Fase 3 — personas / providers / domains =================

  await check('F3 GET /api/personas -> 200, tidak ada sisa fixture', async () => {
    const res = await getJson('/api/personas');
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    const rows = res.body?.personas;
    expect(Array.isArray(rows), `personas bukan array: ${res.raw.slice(0, 200)}`);
    expect(res.body?.count === rows.length, `count tidak cocok: ${res.raw.slice(0, 200)}`);
    expect(rows.filter((row) => row.label.startsWith('f03-')).length === 0, 'fixture f03 tertinggal');
    return `count=${rows.length}`;
  });

  await check('F3 POST /api/personas -> 201', async () => {
    const res = await postJson('/api/personas', {
      label: 'f03-persona-a',
      full_name: 'F03 Persona A',
      dob: '1990-01-02',
      timezone: 'Asia/Jakarta',
      locale: 'id-ID',
      ua: 'aliasfarm-smoke/1.0',
    });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const persona = res.body?.persona;
    expect(Number.isInteger(persona?.id), `persona.id hilang: ${res.raw.slice(0, 200)}`);
    expect(persona.timezone === 'Asia/Jakarta' && persona.dob === '1990-01-02', 'field tidak tersimpan');
    state.personaA = persona;
    return `id=${persona.id} label=${persona.label}`;
  });

  await check('F3 POST /api/personas tanpa full_name -> 422 VALIDATION field=full_name', async () => {
    const res = await postJson('/api/personas', { label: 'f03-persona-x' });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'VALIDATION', `code bukan VALIDATION: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'full_name', `detail.field bukan full_name: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/personas label duplikat -> 409 CONFLICT field=label', async () => {
    const res = await postJson('/api/personas', {
      label: 'f03-persona-a',
      full_name: 'Duplikat',
    });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'CONFLICT', `code bukan CONFLICT: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'label', `detail.field bukan label: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 GET /api/personas/:id -> 200 + usage', async () => {
    const res = await getJson(`/api/personas/${state.personaA.id}`);
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.persona?.id === state.personaA.id, 'persona.id tidak cocok');
    expect(res.body?.usage?.total === 0, `usage.total bukan 0: ${res.raw.slice(0, 200)}`);
    return `usage.total=${res.body.usage.total}`;
  });

  await check('F3 PATCH /api/personas/:id -> 200 ubah full_name', async () => {
    const res = await patchJson(`/api/personas/${state.personaA.id}`, { full_name: 'F03 Persona A (ubah)' });
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.persona?.full_name === 'F03 Persona A (ubah)', 'full_name tidak berubah');
    expect(res.body?.persona?.timezone === 'Asia/Jakarta', 'field lain ikut berubah');
    return res.raw.trim();
  });

  await check('F3 PATCH /api/personas/:id dob tidak valid -> 422 VALIDATION field=dob', async () => {
    const res = await patchJson(`/api/personas/${state.personaA.id}`, { dob: '31-12-1990' });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'dob', `detail.field bukan dob: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 GET /api/personas/999999 -> 404 NOT_FOUND', async () => {
    const res = await getJson('/api/personas/999999');
    expect(res.status === 404, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/providers -> 201, flag disimpan sebagai boolean', async () => {
    const res = await postJson('/api/providers', {
      slug: 'f03-fixture',
      name: 'F03 Fixture',
      trial_kind: 'durable',
      card_required: true,
      signup_url: null,
    });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const p = res.body?.provider;
    expect(p?.slug === 'f03-fixture', `slug salah: ${res.raw.slice(0, 200)}`);
    expect(p.card_required === true, 'card_required bukan boolean true');
    expect(p.phone_required === false && p.totp_required === false, 'flag default bukan false');
    expect(p.status === 'probe' && p.trial_kind === 'durable', 'default status/trial_kind salah');
    expect(p.signup_url === null, 'signup_url null tidak dipertahankan');
    state.providerFixture = p;
    return `slug=${p.slug} card_required=${p.card_required} status=${p.status}`;
  });

  await check('F3 POST /api/providers slug duplikat -> 409 CONFLICT field=slug', async () => {
    const res = await postJson('/api/providers', { slug: 'f03-fixture', name: 'Duplikat' });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'slug', `detail.field bukan slug: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 PATCH /api/providers/:slug -> 200 skor, status, credits null', async () => {
    const res = await patchJson('/api/providers/f03-fixture', {
      score: 95,
      status: 'active',
      credits: null,
      phone_required: false,
      notes: 'diuji Fase 3',
    });
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const p = res.body?.provider;
    expect(p?.score === 95 && p?.status === 'active', `tidak berubah: ${res.raw.slice(0, 200)}`);
    expect(p.credits === null, 'credits bukan null');
    expect(p.card_required === true && p.notes === 'diuji Fase 3', 'field lain hilang');
    return `score=${p.score} status=${p.status} credits=${p.credits}`;
  });

  await check('F3 PATCH /api/providers score=101 -> 422 VALIDATION field=score', async () => {
    const res = await patchJson('/api/providers/f03-fixture', { score: 101 });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'score', `detail.field bukan score: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 PATCH /api/providers trial_kind ngawur -> 422 VALIDATION field=trial_kind', async () => {
    const res = await patchJson('/api/providers/f03-fixture', { trial_kind: 'bogus' });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'trial_kind', `detail.field bukan trial_kind: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 GET /api/providers/f03-hilang -> 404 NOT_FOUND', async () => {
    const res = await getJson('/api/providers/f03-hilang');
    expect(res.status === 404, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 GET /api/providers -> 200 memuat seed + fixture', async () => {
    const res = await getJson('/api/providers');
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    const slugs = (res.body?.providers ?? []).map((p) => p.slug);
    expect(slugs.includes('f03-fixture'), 'fixture tidak muncul');
    expect(slugs.includes('kiro'), 'seed kiro hilang');
    expect(res.body?.count === slugs.length, 'count tidak cocok');
    return `count=${slugs.length} slugs=${slugs.join(',')}`;
  });

  await check('F3 POST /api/accounts dengan persona -> 201', async () => {
    const res = await postJson('/api/accounts', {
      alias: 'f03-a1@example.test',
      provider_slug: 'f03-fixture',
      email: 'f03-a1@example.test',
      persona_id: state.personaA.id,
    });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.account?.persona_id === state.personaA.id, 'persona_id tidak tersimpan');
    state.accountA1 = res.body.account;
    return `account_id=${res.body.account.id} persona_id=${res.body.account.persona_id}`;
  });

  await check('F3 A5: persona sama + provider sama -> 409 CONFLICT field=persona_id', async () => {
    const res = await postJson('/api/accounts', {
      alias: 'f03-a2@example.test',
      provider_slug: 'f03-fixture',
      email: 'f03-a2@example.test',
      persona_id: state.personaA.id,
    });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'persona_id', `detail.field bukan persona_id: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/accounts persona tidak ada -> 422 VALIDATION field=persona_id', async () => {
    const res = await postJson('/api/accounts', {
      alias: 'f03-a3@example.test',
      provider_slug: 'f03-fixture',
      email: 'f03-a3@example.test',
      persona_id: 999999,
    });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'persona_id', `detail.field bukan persona_id: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/accounts provider tidak ada -> 422 VALIDATION field=provider_slug', async () => {
    const res = await postJson('/api/accounts', {
      alias: 'f03-a3@example.test',
      provider_slug: 'f03-nope',
      email: 'f03-a3@example.test',
    });
    expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'provider_slug', `detail.field bukan provider_slug: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/accounts persona=null -> 201', async () => {
    const res = await postJson('/api/accounts', {
      alias: 'f03-a2@example.test',
      provider_slug: 'f03-fixture',
      email: 'f03-a2@example.test',
    });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.account?.persona_id === null, 'persona_id bukan null');
    state.accountA2 = res.body.account;
    return `account_id=${res.body.account.id}`;
  });

  await check('F3 PATCH /api/accounts/:id persona bentrok -> 409 CONFLICT', async () => {
    const res = await patchJson(`/api/accounts/${state.accountA2.id}`, { persona_id: state.personaA.id });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'persona_id', `detail.field bukan persona_id: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 DELETE /api/personas/:id saat dipakai -> 409 CONFLICT', async () => {
    const res = await deleteJson(`/api/personas/${state.personaA.id}`);
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'CONFLICT', `code bukan CONFLICT: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.reason === 'persona_dipakai_akun', `reason salah: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 PATCH /api/accounts/:id persona=null -> 200', async () => {
    const res = await patchJson(`/api/accounts/${state.accountA1.id}`, { persona_id: null });
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.account?.persona_id === null, 'persona_id tidak dilepas');
    return res.raw.trim();
  });

  await check('F3 DELETE /api/personas/:id setelah dilepas -> 200', async () => {
    const res = await deleteJson(`/api/personas/${state.personaA.id}`);
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.deleted === true && res.body?.id === state.personaA.id, `body aneh: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 GET /api/personas/:id setelah dihapus -> 404', async () => {
    const res = await getJson(`/api/personas/${state.personaA.id}`);
    expect(res.status === 404, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 DELETE /api/providers/:slug saat dipakai akun -> 409 CONFLICT', async () => {
    const res = await deleteJson('/api/providers/f03-fixture');
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.reason === 'provider_masih_dipakai', `reason salah: ${res.raw.slice(0, 200)}`);
    expect(Array.isArray(res.body?.detail?.blockers) && res.body.detail.blockers.includes('accounts'), `blockers salah: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST lalu DELETE /api/providers tanpa referensi -> 201 / 200', async () => {
    const created = await postJson('/api/providers', { slug: 'f03-empty', name: 'F03 Kosong' });
    expect(created.status === 201, `create status ${created.status}: ${created.raw.slice(0, 200)}`);
    const removed = await deleteJson('/api/providers/f03-empty');
    expect(removed.status === 200, `delete status ${removed.status}: ${removed.raw.slice(0, 200)}`);
    const after = await getJson('/api/providers/f03-empty');
    expect(after.status === 404, `masih ada setelah hapus: ${after.status}`);
    return 'create=201 delete=200 get=404';
  });

  await check('F3 GET /api/providers tanpa key -> 401 UNAUTHORIZED', async () => {
    const res = await getJson('/api/providers', { noKey: true });
    expect(res.status === 401, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'UNAUTHORIZED', `code bukan UNAUTHORIZED: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/domains -> 201 normalisasi, served=false, mx_ok=false', async () => {
    const res = await postJson('/api/domains', { domain: 'F03-Primary.Example.' });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const d = res.body?.domain;
    expect(d?.domain === 'f03-primary.example', `domain tidak dinormalisasi: ${res.raw.slice(0, 200)}`);
    expect(d.role === 'primary', 'role default bukan primary');
    expect(d.mx_ok === false, 'mx_ok harus false sebelum check');
    expect(d.served === false, 'served harus false (tidak ada di MAIL_DOMAINS)');
    return `domain=${d.domain} role=${d.role} mx_ok=${d.mx_ok} served=${d.served}`;
  });

  await check('F3 POST /api/domains primary kedua -> 409 CONFLICT field=role', async () => {
    const res = await postJson('/api/domains', { domain: 'f03-primary2.example', role: 'primary' });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.field === 'role', `detail.field bukan role: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.domain === 'f03-primary.example', `detail.domain salah: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F3 POST /api/domains standby -> 201', async () => {
    const res = await postJson('/api/domains', { domain: 'f03-standby.example', role: 'standby' });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.domain?.role === 'standby', 'role bukan standby');
    return res.raw.trim();
  });

  await check('F3 GET /api/domains -> summary primary/standby, degraded=true', async () => {
    const res = await getJson('/api/domains');
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    const s = res.body?.summary;
    expect(s?.primary === 'f03-primary.example', `primary salah: ${res.raw.slice(0, 200)}`);
    expect(s?.standby === 'f03-standby.example', `standby salah: ${res.raw.slice(0, 200)}`);
    expect(s?.degraded === true, 'degraded harus true saat mx belum ok');
    const mine = (res.body?.domains ?? []).filter((d) => d.domain.startsWith('f03-'));
    expect(mine.length === 2, `fixture domain bukan 2: ${mine.length}`);
    return `primary=${s.primary} standby=${s.standby} degraded=${s.degraded}`;
  });

  await check('F3 POST /api/domains/check NXDOMAIN -> 200 mx_ok=false (atau 502 bila jaringan mati)', async () => {
    const res = await postJson('/api/domains/check', { domain: 'f03-nxdomain.example' });
    if (res.status === 502 && res.body?.code === 'ALL_FAILED') {
      return `SKIP: DNS-over-HTTPS tidak terjangkau (${res.body.code})`;
    }
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.mx_ok === false, `mx_ok bukan false: ${res.raw.slice(0, 300)}`);
    expect(res.body?.dns_status === 3, `dns_status bukan 3: ${res.raw.slice(0, 300)}`);
    expect(res.body?.records?.length === 0, 'records harus kosong');
    return `dns_status=${res.body.dns_status} mx_ok=${res.body.mx_ok} source=${res.body.source}`;
  });

  await check('F3 POST /api/domains/:domain/check -> mx_ok=0, health=down tersimpan', async () => {
    const res = await postJson('/api/domains/f03-primary.example/check', {});
    if (res.status === 502 && res.body?.code === 'ALL_FAILED') {
      return `SKIP: DNS-over-HTTPS tidak terjangkau (${res.body.code})`;
    }
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.mx_ok === false && res.body?.health === 'down', `hasil salah: ${res.raw.slice(0, 300)}`);
    const list = await getJson('/api/domains');
    const row = (list.body?.domains ?? []).find((d) => d.domain === 'f03-primary.example');
    expect(row?.mx_ok === false && row?.health === 'down', `tidak tersimpan: ${JSON.stringify(row)}`);
    return `mx_ok=${res.body.mx_ok} health=${res.body.health} persisted=true`;
  });

  await check('F3 PATCH /api/domains/:domain retired_at -> 200, role primary bebas', async () => {
    const res = await patchJson('/api/domains/f03-primary.example', {
      retired_at: '2026-01-01 00:00:00',
    });
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.domain?.retired_at === '2026-01-01 00:00:00', `retired_at salah: ${res.raw.slice(0, 200)}`);
    const created = await postJson('/api/domains', { domain: 'f03-primary2.example', role: 'primary' });
    expect(created.status === 201, `primary baru ditolak: ${created.raw.slice(0, 200)}`);
    return `retired_at=${res.body.domain.retired_at} primary_baru=201`;
  });

  await check('F3 DELETE /api/domains/:domain -> 200', async () => {
    const res = await deleteJson('/api/domains/f03-standby.example');
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    const after = await getJson('/api/domains');
    const still = (after.body?.domains ?? []).some((d) => d.domain === 'f03-standby.example');
    expect(still === false, 'domain masih ada setelah dihapus');
    return res.raw.trim();
  });

  await check('F3 POST /api/domains/check domain nyata -> MX terbaca', async () => {
    const res = await postJson('/api/domains/check', { domain: 'gmail.com' });
    if (res.status === 502 && res.body?.code === 'ALL_FAILED') {
      return `SKIP: DNS-over-HTTPS tidak terjangkau (${res.body.code})`;
    }
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.mx_ok === true, `mx_ok bukan true: ${res.raw.slice(0, 300)}`);
    expect(Array.isArray(res.body?.records) && res.body.records.length > 0, 'records kosong');
    const joined = res.body.records.join(' | ');
    expect(/gmail-smtp-in\.l\.google\.com/i.test(joined), `record tak terduga: ${joined}`);
    return `mx_ok=true records=${res.body.records.length} source=${res.body.source}`;
  });
  // ================= Fase 4 =================
  // Fixture: provider f04-* dan domain f04-*.test. domains.mx_ok hanya bisa
  // menjadi 1 lewat check DoH; example.test tidak punya MX, jadi fixture
  // domain sehat ditandai langsung di D1 lokal setelah dibuat lewat API.
  await postJson('/api/providers', {
    slug: 'f04-ok',
    name: 'F04 OK',
    status: 'active',
    score: 80,
    window_days: 30,
  });
  await postJson('/api/providers', {
    slug: 'f04-skip',
    name: 'F04 Skip',
    status: 'skip',
    score: 80,
  });
  await postJson('/api/providers', {
    slug: 'f04-low',
    name: 'F04 Low',
    status: 'active',
    score: 10,
  });
  await postJson('/api/providers', {
    slug: 'f04-nullwin',
    name: 'F04 Null Window',
    status: 'active',
    score: 90,
  });
  // Bebaskan role primary dari fixture F3 (f03-primary2.example masih aktif).
  await patchJson('/api/domains/f03-primary2.example', { retired_at: '2026-01-01 00:00:00' });
  const f4Primary = await postJson('/api/domains', { domain: 'f04-primary.test', role: 'primary' });
  expect(f4Primary.status === 201, `domain primary F4 gagal: ${f4Primary.raw.slice(0, 200)}`);
  const f4Persona = await postJson('/api/personas', { label: 'f04-persona', full_name: 'F04 Persona' });
  state.f4.personaId = f4Persona.body?.persona?.id ?? null;

  await check('F4 POST /api/alias tanpa domain sehat -> 503 NO_DOMAIN', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-ok' });
    expect(res.status === 503, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'NO_DOMAIN', `code bukan NO_DOMAIN: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias provider tak ada -> 404 NOT_FOUND', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-tidak-ada' });
    expect(res.status === 404, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  markHealthy(['f04-primary.test']);

  await check('F4 POST /api/alias provider skip -> 409 PROVIDER_SKIP', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-skip' });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'PROVIDER_SKIP', `code bukan PROVIDER_SKIP: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias skor < min_score -> 409 PROVIDER_LOW_SCORE', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-low' });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'PROVIDER_LOW_SCORE', `code bukan PROVIDER_LOW_SCORE: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias mode degradasi -> 201, format alias, recovery_depth=1, degraded=true', async () => {
    const res = await postJson('/api/alias', {
      provider: 'f04-ok',
      persona_id: state.f4.personaId,
      note: 'uji F4',
    });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    const a = res.body;
    expect(typeof a?.alias === 'string' && /^f04-ok-[bcdfghjklmnpqrstuvwxyz234567]{8}@f04-primary\.test$/.test(a.alias), `format alias salah: ${a?.alias}`);
    expect(a.alias === a.alias.toLowerCase(), 'alias tidak lowercase');
    expect(a.email === a.alias, 'email harus sama dengan alias');
    expect(a.recovery_depth === 1, `recovery_depth=${a.recovery_depth}`);
    expect(a.degraded === true, `degraded=${a.degraded}`);
    expect(/^f04-ok-[bcdfghjklmnpqrstuvwxyz234567]{8}@f04-primary\.test$/.test(a.recovery_alias), `recovery_alias salah: ${a.recovery_alias}`);
    expect(a.recovery_alias !== a.alias, 'recovery_alias sama dengan alias');
    const localA = a.alias.split('@')[0];
    const localR = a.recovery_alias.split('@')[0];
    expect(localA !== localR, 'local-part recovery harus beda');
    expect(typeof a.expires_at === 'string' && a.expires_at.length >= 19, `expires_at salah: ${a.expires_at}`);
    state.f4.aliasOk = a.alias;
    const ev = allSql("SELECT kind FROM events WHERE kind = 'alias.degraded' AND ref = ?", [a.alias]);
    expect(ev.length === 1, `event alias.degraded tidak tercatat (${ev.length})`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias persona sama di provider sama -> 409 PERSONA_REUSED', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-ok', persona_id: state.f4.personaId });
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'PERSONA_REUSED', `code bukan PERSONA_REUSED: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias window_days NULL -> expires_at null, alias kedua unik', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-nullwin' });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.expires_at === null, `expires_at harus null: ${res.raw.slice(0, 200)}`);
    const res2 = await postJson('/api/alias', { provider: 'f04-nullwin' });
    expect(res2.status === 201, `status ${res2.status}, body ${res2.raw.slice(0, 300)}`);
    expect(res2.body?.alias !== res.body?.alias, 'alias kedua sama');
    expect(res2.body?.recovery_alias !== res.body?.recovery_alias, 'recovery kedua sama');
    state.f4.aliasNew = res2.body?.alias;
    return `alias=${res.body.alias} alias2=${res2.body.alias} expires_at=null`;
  });

  await check('F4 POST /api/alias/backfill-recovery tanpa domain kedua -> 409 NEED_SECOND_DOMAIN', async () => {
    const res = await postJson('/api/alias/backfill-recovery', {});
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'NEED_SECOND_DOMAIN', `code bukan NEED_SECOND_DOMAIN: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 POST /api/alias/backfill-recovery idempoten dengan 2 domain sehat', async () => {
    const f4Standby = await postJson('/api/domains', { domain: 'f04-standby.test', role: 'standby' });
    expect(f4Standby.status === 201, `domain standby F4 gagal: ${f4Standby.raw.slice(0, 200)}`);
    markHealthy(['f04-standby.test']);
    const before = allSql("SELECT alias, recovery_alias, recovery_depth, degraded FROM aliases WHERE provider_slug LIKE 'f04-%' AND degraded = 1");
    const res = await postJson('/api/alias/backfill-recovery', {});
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.candidates === before.length, `candidates=${res.body?.candidates} harus ${before.length}`);
    expect(res.body?.fixed === before.length, `fixed=${res.body?.fixed} harus ${before.length}`);
    const after = allSql("SELECT alias, recovery_alias, recovery_depth, degraded FROM aliases WHERE provider_slug LIKE 'f04-%'");
    for (const row of after) {
      expect(row.degraded === 0 && row.recovery_depth === 2, `baris belum pulih: ${JSON.stringify(row)}`);
      expect(row.recovery_alias.endsWith('@f04-standby.test'), `recovery bukan di standby: ${row.recovery_alias}`);
      expect(row.recovery_alias !== row.alias, 'recovery_alias = alias');
    }
    const again = await postJson('/api/alias/backfill-recovery', {});
    expect(again.status === 200 && again.body?.candidates === 0 && again.body?.fixed === 0, `tidak idempoten: ${again.raw.slice(0, 200)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'alias.backfilled'");
    expect(ev[0].n >= before.length, `event alias.backfilled kurang: ${ev[0].n}`);
    return `candidates=${res.body.candidates} fixed=${res.body.fixed} rerun=0`;
  });

  await check('F4 POST /api/alias sekarang degraded=false (2 domain sehat) recovery beda domain', async () => {
    const res = await postJson('/api/alias', { provider: 'f04-ok' });
    expect(res.status === 201, `status ${res.status}, body ${res.raw.slice(0, 300)}`);
    expect(res.body?.recovery_depth === 2 && res.body?.degraded === false, `salah: ${res.raw.slice(0, 300)}`);
    const aliasDomain = String(res.body.alias).split('@')[1];
    const recDomain = String(res.body.recovery_alias).split('@')[1];
    // SPEC: primary sehat selalu dipilih lebih dulu (alias terbanyak pun), recovery ke domain sehat lain (standby).
    expect(aliasDomain === 'f04-primary.test', `domain alias harus primary: ${aliasDomain}`);
    expect(recDomain === 'f04-standby.test' && recDomain !== aliasDomain, `recovery bukan di domain sehat lain: ${res.body.recovery_alias}`);
    state.f4.aliasOk2 = res.body.alias;
    return res.raw.trim();
  });

  await check('F4 GET /api/otp/:alias tanpa OTP -> 404 NOT_FOUND', async () => {
    const res = await getJson(`/api/otp/${encodeURIComponent(state.f4.aliasOk)}`);
    expect(res.status === 404, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'NOT_FOUND', `code bukan NOT_FOUND: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F4 parsers: POST regex invalid/2 grup/1 grup/terlalu panjang -> 422 VALIDATION field=regex', async () => {
    const bad = [
      { provider_slug: 'f04-ok', regex: '([0-9]{6}' },
      { provider_slug: 'f04-ok', regex: '([0-9]{6})([a-z]+)' },
      { provider_slug: 'f04-ok', regex: 'kode tanpa grup' },
      { provider_slug: 'f04-ok', regex: `(${'a'.repeat(205)})` },
    ];
    const details = [];
    for (const payload of bad) {
      const res = await postJson('/api/parsers', payload);
      expect(res.status === 422, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
      expect(res.body?.code === 'VALIDATION' && res.body?.detail?.field === 'regex', `envelope salah: ${res.raw.slice(0, 200)}`);
      details.push(res.status);
    }
    return `semua=${details.join(',')} code=VALIDATION field=regex`;
  });

  await check('F4 parsers: POST/PATCH/GET valid -> 201/200', async () => {
    const created = await postJson('/api/parsers', {
      provider_slug: 'f04-ok',
      regex: 'verification code:\\s*(\\d{6})',
      priority_field: 'subject',
    });
    expect(created.status === 201, `status ${created.status}, body ${created.raw.slice(0, 300)}`);
    expect(created.body?.parser?.enabled === true, 'enabled bukan true');
    const patched = await patchJson('/api/parsers/f04-ok', { priority_field: 'any', enabled: false });
    expect(patched.status === 200 && patched.body?.parser?.priority_field === 'any' && patched.body?.parser?.enabled === false, `patch gagal: ${patched.raw.slice(0, 200)}`);
    const patched2 = await patchJson('/api/parsers/f04-ok', { enabled: true, priority_field: 'subject' });
    expect(patched2.status === 200 && patched2.body?.parser?.enabled === true, `patch2 gagal: ${patched2.raw.slice(0, 200)}`);
    const list = await getJson('/api/parsers');
    expect(list.status === 200 && list.body?.parsers?.some((p) => p.provider_slug === 'f04-ok'), `list gagal: ${list.raw.slice(0, 200)}`);
    const badPatch = await patchJson('/api/parsers/f04-ok', { regex: 'dua([0-9])([a-z])' });
    expect(badPatch.status === 422 && badPatch.body?.detail?.field === 'regex', `patch invalid: ${badPatch.raw.slice(0, 200)}`);
    return `created=201 patched=200 enabled=true invalid_patch=422`;
  });

  await check('F4 email: parser cocok subject (skor 100) -> otps tersimpan, tidak di-forward', async () => {
    const sent = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [state.f4.aliasOk],
      subject: 'Your verification code: 654321',
      text: 'halo tanpa kode di body',
    });
    expect(sent.status === 200 && sent.body?.success === true, `status ${sent.status}, body ${sent.raw.slice(0, 300)}`);
    expect(sent.body?.result?.outcome === 'ok', `outcome salah: ${sent.raw.slice(0, 200)}`);
    expect(sent.forwarded === false, 'email alias dikenal tidak boleh di-forward');
    const rows = allSql('SELECT code, subject, score, raw, alias FROM otps WHERE alias = ?', [state.f4.aliasOk]);
    expect(rows.length === 1, `baris otps=${rows.length}`);
    expect(rows[0].code === '654321' && rows[0].score === 100, `otp salah: ${JSON.stringify(rows[0])}`);
    const res = await getJson(`/api/otp/${encodeURIComponent(state.f4.aliasOk)}`);
    expect(res.status === 200, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(
      res.body?.code === '654321' &&
        res.body?.stale === false &&
        typeof res.body?.age_seconds === 'number' &&
        typeof res.body?.subject === 'string',
      `otp route salah: ${res.raw.slice(0, 200)}`,
    );
    return `code=${rows[0].code} score=${rows[0].score} forwarded=false`;
  });

  await check('F4 email: fallback body (skor 60) dan subject (skor 90) -> tersimpan', async () => {
    const sentBody = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [state.f4.aliasNew],
      subject: 'Selamat datang',
      text: 'Kode kamu 246810 berlaku 10 menit',
    });
    expect(sentBody.status === 200 && sentBody.forwarded === false, `body kirim gagal: ${sentBody.status}`);
    const sentSubj = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [state.f4.aliasNew],
      subject: 'Login 13579',
      text: 'tanpa angka lain di sini',
    });
    expect(sentSubj.status === 200 && sentSubj.forwarded === false, `subject kirim gagal: ${sentSubj.status}`);
    const rows = allSql('SELECT code, score FROM otps WHERE alias = ? ORDER BY rowid ASC', [state.f4.aliasNew]);
    expect(rows.length === 2, `baris otps=${rows.length}`);
    expect(rows[0].code === '246810' && rows[0].score === 60, `body salah: ${JSON.stringify(rows[0])}`);
    expect(rows[1].code === '13579' && rows[1].score === 90, `subject salah: ${JSON.stringify(rows[1])}`);
    return `body=${rows[0].code}/${rows[0].score} subject=${rows[1].code}/${rows[1].score}`;
  });

  await check('F4 email: alias dikenal tanpa parser -> fallback + event mail.unmatched_parser', async () => {
    const before = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.unmatched_parser'")[0].n;
    const sent = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [state.f4.aliasOk2],
      subject: 'Masuk',
      text: 'OTP 778899 ya',
    });
    expect(sent.status === 200 && sent.forwarded === false, `gagal: ${sent.status} ${sent.raw.slice(0, 200)}`);
    const rows = allSql('SELECT code, score FROM otps WHERE alias = ?', [state.f4.aliasOk2]);
    expect(rows.length === 1 && rows[0].code === '778899' && rows[0].score === 60, `otp salah: ${JSON.stringify(rows[0])}`);
    const after = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.unmatched_parser'")[0].n;
    expect(after === before + 1, `event tidak bertambah: ${before} -> ${after}`);
    return `code=${rows[0].code} score=${rows[0].score} event=mail.unmatched_parser`;
  });

  await check('F4 email: recovery alias -> forward FORWARD_TO + event mail.recovery', async () => {
    const before = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.recovery'")[0].n;
    const recovery = state.f4.aliasOk ? allSql('SELECT recovery_alias FROM aliases WHERE alias = ?', [state.f4.aliasOk])[0].recovery_alias : null;
    expect(recovery, 'recovery_alias tidak ada');
    const sent = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [recovery],
      subject: 'Recovery',
      text: 'isinya apa saja',
    }, true);
    expect(sent.status === 200 && sent.forwarded === true, `harus di-forward: ${sent.status} forwarded=${sent.forwarded}`);
    const after = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.recovery'")[0].n;
    expect(after === before + 1, `event mail.recovery tidak bertambah: ${before} -> ${after}`);
    const rows = allSql('SELECT COUNT(*) AS n FROM otps WHERE alias = ?', [recovery]);
    expect(rows[0].n === 0, 'recovery alias tidak boleh menyimpan otp');
    return `recovery=${recovery} forwarded=true event=mail.recovery`;
  });

  await check('F4 email: alias tak dikenal -> forward FORWARD_TO + event mail.unknown_alias', async () => {
    const before = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.unknown_alias'")[0].n;
    const sent = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: ['f04-random@f04-primary.test'],
      subject: 'Asing',
      text: 'tidak dikenal',
    }, true);
    expect(sent.status === 200 && sent.forwarded === true, `harus di-forward: ${sent.status} forwarded=${sent.forwarded}`);
    const after = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'mail.unknown_alias'")[0].n;
    expect(after === before + 1, `event mail.unknown_alias tidak bertambah: ${before} -> ${after}`);
    return `forwarded=true event=mail.unknown_alias`;
  });

  await check('F4 email: penerima = FORWARD_TO -> loop guard, tidak di-forward', async () => {
    const sent = await sendAndLog({
      from: 'noreply@f04-provider.test',
      to: [F4_FORWARD_TO],
      subject: 'Loop',
      text: 'jangan diteruskan',
    });
    expect(sent.status === 200, `status ${sent.status}, body ${sent.raw.slice(0, 200)}`);
    expect(sent.forwarded === false, 'email ke FORWARD_TO diteruskan lagi');
    return `to=${F4_FORWARD_TO} forwarded=false`;
  });

  // ================= Fase 5 — M8 lifecycle & warmup =================
  await postJson('/api/providers', { slug: 'f05-high', name: 'F05 High', status: 'active', score: 90, window_days: 30 });
  await postJson('/api/providers', { slug: 'f05-low', name: 'F05 Low', status: 'active', score: 70, window_days: 30 });
  await patchJson('/api/domains/f04-primary.test', { retired_at: '2026-01-01 00:00:00' });
  const f5Domain = await postJson('/api/domains', { domain: 'f05-primary.test', role: 'primary' });
  expect(f5Domain.status === 201, `domain F5 gagal: ${f5Domain.raw.slice(0, 200)}`);
  markHealthy(['f05-primary.test']);

  const f5Create = await postJson('/api/accounts', {
    alias: 'f05-a@f05-primary.test',
    provider_slug: 'f05-high',
    email: 'f05-a@f05-primary.test',
    health: 'ok',
  });
  expect(f5Create.status === 201, `akun F5 gagal: ${f5Create.raw.slice(0, 200)}`);
  state.f5.a = f5Create.body.account;
  grantToken(state.f5.a.id);

  await check('F5 transisi manual created->verified->onboarded->warm->active + event tiap langkah', async () => {
    const steps = [
      ['verified', 'created', 'verified'],
      ['onboarded', 'verified', 'onboarded'],
      ['warm', 'onboarded', 'warm'],
      ['active', 'warm', 'active'],
    ];
    const seen = [];
    for (const [to, from, expected] of steps) {
      const res = await transition(state.f5.a.id, to, `uji_${to}`);
      expect(res.status === 200, `ke ${to}: ${res.status} ${res.raw.slice(0, 240)}`);
      expect(res.body?.account?.state === expected, `state bukan ${expected}: ${res.raw.slice(0, 200)}`);
      expect(res.body?.from === from && res.body?.to === expected, `from/to salah: ${res.raw.slice(0, 200)}`);
      const ev = allSql("SELECT body FROM events WHERE kind = 'state.changed' AND ref = ? ORDER BY rowid DESC LIMIT 1", ['f05-a@f05-primary.test']);
      expect(ev.length === 1, `event state.changed tidak ada untuk ${to}`);
      const body = JSON.parse(ev[0].body);
      expect(body.from === from && body.to === expected && body.reason === `uji_${to}`, `isi event salah: ${ev[0].body}`);
      seen.push(`${from}->${expected}`);
    }
    const got = await getJson(`/api/accounts/${state.f5.a.id}`);
    expect(got.body?.account?.state === 'active', `state akhir bukan active: ${got.raw.slice(0, 200)}`);
    return seen.join(' ');
  });

  await check('F5 transisi ilegal warm->created -> 409 ILLEGAL_TRANSITION detail {from,to}', async () => {
    // Turunkan dulu ke created lewat akun baru agar from=warm benar-benar diuji.
    const acc = await postJson('/api/accounts', {
      alias: 'f05-illegal@f05-primary.test',
      provider_slug: 'f05-high',
      email: 'f05-illegal@f05-primary.test',
      health: 'ok',
    });
    expect(acc.status === 201, `akun kedua gagal: ${acc.raw.slice(0, 200)}`);
    const id = acc.body.account.id;
    await walkTo(id, ['verified', 'onboarded', 'warm']);
    const res = await transition(id, 'created');
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'ILLEGAL_TRANSITION', `code bukan ILLEGAL_TRANSITION: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.from === 'warm' && res.body?.detail?.to === 'created', `detail salah: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F5 transisi ke state sama -> 409 SAME_STATE detail {from,to}', async () => {
    const res = await transition(state.f5.a.id, 'active');
    expect(res.status === 409, `status ${res.status}, body ${res.raw.slice(0, 200)}`);
    expect(res.body?.code === 'SAME_STATE', `code bukan SAME_STATE: ${res.raw.slice(0, 200)}`);
    expect(res.body?.detail?.from === 'active' && res.body?.detail?.to === 'active', `detail salah: ${res.raw.slice(0, 200)}`);
    return res.raw.trim();
  });

  await check('F5 transisi manual cooling->active, cooling->dormant, dormant->active', async () => {
    const id = state.f5.a.id;
    const seq = [];
    for (const [to, expected] of [['cooling', 'cooling'], ['active', 'active'], ['cooling', 'cooling'], ['dormant', 'dormant'], ['active', 'active']]) {
      const res = await transition(id, to, 'uji_manual');
      expect(res.status === 200, `ke ${to}: ${res.status} ${res.raw.slice(0, 200)}`);
      expect(res.body?.account?.state === expected, `state bukan ${expected}: ${res.raw.slice(0, 200)}`);
      seq.push(expected);
    }
    // Kembalikan ke active untuk uji kuota berikutnya.
    if (seq[seq.length - 1] !== 'active') await transition(id, 'active');
    return seq.join('->');
  });

  await check('F5 PATCH warmup_day/daily_quota/max_concurrency + validasi field', async () => {
    const ok = await patchJson(`/api/accounts/${state.f5.a.id}`, {
      warmup_day: 2,
      daily_quota: 100,
      max_concurrency: 3,
    });
    expect(ok.status === 200, `status ${ok.status}, body ${ok.raw.slice(0, 200)}`);
    expect(ok.body?.account?.warmup_day === 2 && ok.body?.account?.daily_quota === 100 && ok.body?.account?.max_concurrency === 3, `field tidak tersimpan: ${ok.raw.slice(0, 240)}`);
    const bad = await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: 0 });
    expect(bad.status === 422 && bad.body?.code === 'VALIDATION' && bad.body?.detail?.field === 'warmup_day', `validasi salah: ${bad.status} ${bad.raw.slice(0, 200)}`);
    const empty = await patchJson(`/api/accounts/${state.f5.a.id}`, {});
    expect(empty.status === 422 && empty.body?.detail?.field === 'body', `body kosong salah: ${empty.status} ${empty.raw.slice(0, 200)}`);
    return ok.raw.trim();
  });

  await check('F5 warmup quota daily_quota=100 warmup_day 1..8 -> 20,40,60,80,100,100,100,100', async () => {
    const expected = [20, 40, 60, 80, 100, 100, 100, 100];
    const got = [];
    for (let day = 1; day <= 8; day += 1) {
      const patch = await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: day, daily_quota: 100, max_concurrency: 3 });
      expect(patch.status === 200, `PATCH warmup_day=${day} gagal: ${patch.status} ${patch.raw.slice(0, 200)}`);
      const res = await getJson('/api/accounts/eligible?provider=f05-high');
      expect(res.status === 200, `eligible status ${res.status}: ${res.raw.slice(0, 200)}`);
      expect(Array.isArray(res.body), 'eligible bukan array');
      const row = res.body.find((item) => item.id === state.f5.a.id);
      expect(row, `akun tidak eligible pada warmup_day=${day}: ${res.raw.slice(0, 240)}`);
      got.push(row.effective_quota);
      const expConc = day < 3 ? 1 : 3;
      expect(row.effective_concurrency === expConc, `effective_concurrency day=${day} = ${row.effective_concurrency}, harus ${expConc}`);
      const leaked = SECRET_KEYS.filter((key) => key in row);
      expect(leaked.length === 0, `kolom rahasia bocor di eligible: ${leaked.join(',')}`);
    }
    expect(got.join(',') === expected.join(','), `effective_quota = ${got.join(',')}, harus ${expected.join(',')}`);
    return `day1..8 -> ${got.join(',')}`;
  });

  await check('F5 max_concurrency warmup_day=2 -> efektif 1 walau tersimpan 3', async () => {
    await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: 2, daily_quota: 100, max_concurrency: 3 });
    const res = await getJson('/api/accounts/eligible?provider=f05-high');
    const row = res.body?.find?.((item) => item.id === state.f5.a.id);
    expect(row, `akun tidak muncul: ${res.raw.slice(0, 200)}`);
    expect(row.max_concurrency === 3, `stored max_concurrency=${row.max_concurrency}`);
    expect(row.effective_concurrency === 1, `effective_concurrency=${row.effective_concurrency}`);
    return `stored=${row.max_concurrency} effective=${row.effective_concurrency}`;
  });

  await check('F5 daily_quota NULL -> tidak eligible (effective_quota 0)', async () => {
    const patch = await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: 7, daily_quota: null, max_concurrency: 3 });
    expect(patch.status === 200 && patch.body?.account?.daily_quota === null, `daily_quota null gagal: ${patch.raw.slice(0, 200)}`);
    const res = await getJson('/api/accounts/eligible?provider=f05-high');
    expect(res.status === 200, `eligible status ${res.status}`);
    const row = res.body.find((item) => item.id === state.f5.a.id);
    expect(!row, `akun dengan daily_quota NULL masih eligible: ${JSON.stringify(row)}`);
    return `eligible=${res.body.length} akun_absen=true`;
  });

  await check('F5 used_today = effective_quota -> absen; setelah reset-quota muncul lagi', async () => {
    await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: 7, daily_quota: 100, max_concurrency: 3 });
    runSql('UPDATE accounts SET used_today = 100 WHERE id = ?', [state.f5.a.id]);
    const before = await getJson('/api/accounts/eligible?provider=f05-high');
    expect(before.status === 200, `eligible status ${before.status}`);
    const rowAbsent = before.body.find((item) => item.id === state.f5.a.id);
    expect(!rowAbsent, `akun dengan used_today=effective_quota masih eligible: ${JSON.stringify(rowAbsent)}`);
    const reset = await postJson('/api/dev/reset-quota', {});
    expect(reset.status === 200, `reset-quota status ${reset.status}: ${reset.raw.slice(0, 200)}`);
    expect(typeof reset.body?.reset === 'number' && reset.body.reset >= 1, `body reset salah: ${reset.raw.slice(0, 200)}`);
    const after = await getJson('/api/accounts/eligible?provider=f05-high');
    const rowBack = after.body.find((item) => item.id === state.f5.a.id);
    expect(rowBack, `akun tidak muncul lagi setelah reset-quota: ${after.raw.slice(0, 240)}`);
    expect(rowBack.used_today === 0, `used_today bukan 0: ${rowBack.used_today}`);
    return `before=absen reset=${reset.body.reset} after=muncul used_today=0`;
  });

  await check('F5 eligible urut score provider DESC, used_today ASC; provider filter', async () => {
    // Akun pembanding di provider skor lebih rendah.
    const lowAcc = await postJson('/api/accounts', {
      alias: 'f05-low@f05-primary.test',
      provider_slug: 'f05-low',
      email: 'f05-low@f05-primary.test',
      health: 'ok',
    });
    expect(lowAcc.status === 201, `akun low gagal: ${lowAcc.raw.slice(0, 200)}`);
    const id = lowAcc.body.account.id;
    grantToken(id);
    await walkTo(lowAcc.body.account.id, ['verified', 'onboarded', 'warm', 'active']);
    await patchJson(`/api/accounts/${lowAcc.body.account.id}`, { warmup_day: 7, daily_quota: 100, max_concurrency: 3 });
    await patchJson(`/api/accounts/${state.f5.a.id}`, { warmup_day: 7, daily_quota: 100, max_concurrency: 3 });
    await postJson('/api/dev/reset-quota', {});
    const res = await getJson('/api/accounts/eligible?provider=f05-high');
    expect(res.status === 200, `eligible status ${res.status}`);
    const idsHigh = res.body.map((item) => item.id);
    expect(idsHigh.includes(state.f5.a.id), 'akun high tidak ada di filter f05-high');
    expect(!idsHigh.includes(lowAcc.body.account.id), 'akun f05-low bocor ke filter f05-high');
    const all = await getJson('/api/accounts/eligible');
    expect(all.status === 200, `eligible tanpa provider status ${all.status}`);
    const mine = all.body.filter((item) => item.provider_slug.startsWith('f05-'));
    const idxHigh = mine.findIndex((item) => item.provider_slug === 'f05-high');
    const idxLow = mine.findIndex((item) => item.provider_slug === 'f05-low');
    expect(idxHigh >= 0 && idxLow >= 0 && idxHigh < idxLow, `urutan skor salah: ${mine.map((i) => i.provider_slug).join(',')}`);
    return `provider_filter=ok order=${mine.map((i) => i.provider_slug).join(',')}`;
  });

  await check('F5 email OTP pertama -> created->verified->onboarded otomatis + event', async () => {
    const aliasRes = await postJson('/api/alias', { provider: 'f05-high', note: 'F5 email hook' });
    expect(aliasRes.status === 201, `alias F5 gagal: ${aliasRes.status} ${aliasRes.raw.slice(0, 200)}`);
    const alias = aliasRes.body.alias;
    state.f5.emailAlias = alias;
    const accRes = await postJson('/api/accounts', { alias, provider_slug: 'f05-high', email: alias, health: 'ok' });
    expect(accRes.status === 201, `akun email hook gagal: ${accRes.raw.slice(0, 200)}`);
    expect(accRes.body.account.state === 'created', `state awal bukan created: ${accRes.body.account.state}`);
    state.f5.emailAccount = accRes.body.account;
    const sent = await sendAndLog({
      from: 'noreply@f05-provider.test',
      to: [alias],
      subject: 'Kode verifikasi aliasfarm F5',
      text: 'Masukkan kode 654321 untuk verifikasi.',
    });
    expect(sent.status === 200, `email explorer status ${sent.status}: ${sent.raw.slice(0, 200)}`);
    const got = await getJson(`/api/accounts/${state.f5.emailAccount.id}`);
    expect(got.status === 200, `GET akun status ${got.status}`);
    expect(got.body?.account?.state === 'onboarded', `state setelah OTP = ${got.body?.account?.state}, harus onboarded`);
    const evs = allSql("SELECT body FROM events WHERE kind = 'state.changed' AND ref = ? ORDER BY rowid ASC", [alias]);
    expect(evs.length === 2, `jumlah event state.changed = ${evs.length}, harus 2`);
    const b0 = JSON.parse(evs[0].body);
    const b1 = JSON.parse(evs[1].body);
    expect(b0.from === 'created' && b0.to === 'verified', `event 1 salah: ${evs[0].body}`);
    expect(b1.from === 'verified' && b1.to === 'onboarded', `event 2 salah: ${evs[1].body}`);
    return `alias=${alias} state=${got.body.account.state} events=${b0.from}->${b0.to},${b1.from}->${b1.to}`;
  });

  await check('F5 cron onboarded->warm (warmup_day=1) lalu warmup_day>7 -> warm->active', async () => {
    const id = state.f5.emailAccount.id;
    const alias = state.f5.emailAlias;
    // Paksa used_today kembali 0 dan cek tidak ada warmup_day lama.
    const cron1 = await runCron('*/15 * * * *');
    expect(cron1.status === 200, `cron1 status ${cron1.status}: ${cron1.raw.slice(0, 240)}`);
    const after1 = await getJson(`/api/accounts/${id}`);
    expect(after1.body?.account?.state === 'warm', `state setelah cron1 = ${after1.body?.account?.state}, harus warm`);
    expect(after1.body?.account?.warmup_day === 1, `warmup_day setelah cron1 = ${after1.body?.account?.warmup_day}, harus 1`);
    const patch = await patchJson(`/api/accounts/${id}`, { warmup_day: 8 });
    expect(patch.status === 200, `PATCH warmup_day=8 gagal: ${patch.status} ${patch.raw.slice(0, 200)}`);
    const cron2 = await runCron('*/15 * * * *');
    expect(cron2.status === 200, `cron2 status ${cron2.status}: ${cron2.raw.slice(0, 240)}`);
    const after2 = await getJson(`/api/accounts/${id}`);
    expect(after2.body?.account?.state === 'active', `state setelah cron2 = ${after2.body?.account?.state}, harus active`);
    const evs = allSql("SELECT body FROM events WHERE kind = 'state.changed' AND ref = ? ORDER BY rowid ASC", [alias]);
    expect(evs.length === 4, `total event state.changed = ${evs.length}, harus 4 (created->verified->onboarded->warm->active)`);
    const chain = evs.map((e) => { const b = JSON.parse(e.body); return `${b.from}->${b.to}`; }).join(',');
    expect(chain === 'created->verified,verified->onboarded,onboarded->warm,warm->active', `rantai event salah: ${chain}`);
    return `cron ${chain}`;
  });

  await check('F5 dormant->purged mengisi purged_at + event state.changed', async () => {
    const id = state.f5.a.id;
    // Saat ini active (dari uji urutan).
    await walkTo(id, ['cooling', 'dormant']);
    const before = allSql('SELECT purged_at FROM accounts WHERE id = ?', [id])[0];
    expect(before && before.purged_at === null, `purged_at awal bukan null: ${JSON.stringify(before)}`);
    const res = await transition(id, 'purged', 'uji_purge');
    expect(res.status === 200, `purge status ${res.status}: ${res.raw.slice(0, 200)}`);
    expect(res.body?.account?.state === 'purged', `state bukan purged: ${res.raw.slice(0, 200)}`);
    const row = allSql('SELECT state, purged_at FROM accounts WHERE id = ?', [id])[0];
    expect(row && row.purged_at && typeof row.purged_at === 'string' && row.purged_at.length >= 19, `purged_at kosong: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT body FROM events WHERE kind = 'state.changed' AND ref = ? ORDER BY rowid DESC LIMIT 1", ['f05-a@f05-primary.test']);
    const body = JSON.parse(ev[0].body);
    expect(body.from === 'dormant' && body.to === 'purged', `event purge salah: ${ev[0].body}`);
    return `state=${row.state} purged_at=${row.purged_at}`;
  });

  await check('F5 transition akun tak ada -> 404, to tidak dikenal -> 422 VALIDATION', async () => {
    const missing = await transition(999999, 'verified');
    expect(missing.status === 404 && missing.body?.code === 'NOT_FOUND', `missing salah: ${missing.status} ${missing.raw.slice(0, 200)}`);
    const bad = await postJson(`/api/accounts/${state.f5.emailAccount.id}/transition`, { to: 'bogus' });
    expect(bad.status === 422 && bad.body?.code === 'VALIDATION' && bad.body?.detail?.field === 'to', `bad to salah: ${bad.status} ${bad.raw.slice(0, 200)}`);
    return `missing=${missing.status} bad_to=${bad.status}`;
  });

  // ================= Fase 6 — M12 adapter & model map =================

  mockChild = startMock();
  await waitForMock();
  log.push('[smoke] mock provider siap\n');

  await check('F6 mock provider: health 200, UA salah 401, UA benar 200, fail=429 -> 429', async () => {
    const health = await fetch(`${F6_MOCK_BASE}/health`);
    expect(health.status === 200, `health ${health.status}`);
    const bad = await fetch(`${F6_MOCK_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-ua': 'salah' },
      body: '{}',
    });
    expect(bad.status === 401, `UA salah -> ${bad.status}`);
    const ok = await fetch(`${F6_MOCK_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-ua': F6_MOCK_UA },
      body: '{}',
    });
    expect(ok.status === 200, `UA benar -> ${ok.status}`);
    const limited = await fetch(`${F6_MOCK_BASE}/v1/chat/completions?fail=429`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-ua': F6_MOCK_UA },
      body: '{}',
    });
    expect(limited.status === 429, `fail=429 -> ${limited.status}`);
    return `health=${health.status} bad=${bad.status} ok=${ok.status} limited=${limited.status}`;
  });

  await check('F6 POST /api/adapters validasi: auth_style 422, extra_headers bukan json 422, timeout 500 422, http non-loopback 422', async () => {
    const prov = await postJson('/api/providers', { slug: 'f06-mock', name: 'F06 Mock' });
    expect(prov.status === 201, `provider f06-mock gagal: ${prov.status} ${prov.raw.slice(0, 200)}`);
    const base = {
      provider_slug: 'f06-mock',
      base_url: F6_MOCK_BASE,
      auth_style: 'none',
      timeout_ms: 5000,
    };
    const badStyle = await postJson('/api/adapters', { ...base, auth_style: 'basic' });
    expect(badStyle.status === 422 && badStyle.body?.code === 'VALIDATION' && badStyle.body?.detail?.field === 'auth_style', `auth_style salah: ${badStyle.status} ${badStyle.raw.slice(0, 200)}`);
    const badHeaders = await postJson('/api/adapters', { ...base, extra_headers: 'bukan json' });
    expect(badHeaders.status === 422 && badHeaders.body?.detail?.field === 'extra_headers', `extra_headers salah: ${badHeaders.status} ${badHeaders.raw.slice(0, 200)}`);
    const badTimeout = await postJson('/api/adapters', { ...base, timeout_ms: 500 });
    expect(badTimeout.status === 422 && badTimeout.body?.detail?.field === 'timeout_ms', `timeout salah: ${badTimeout.status} ${badTimeout.raw.slice(0, 200)}`);
    const badUrl = await postJson('/api/adapters', { ...base, base_url: 'http://example.com' });
    expect(badUrl.status === 422 && badUrl.body?.detail?.field === 'base_url', `base_url http non-loopback salah: ${badUrl.status} ${badUrl.raw.slice(0, 200)}`);
    const badName = await postJson('/api/adapters', { ...base, auth_style: 'header', auth_name: '' });
    expect(badName.status === 422, `auth_name wajib header: ${badName.status} ${badName.raw.slice(0, 200)}`);
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-h${i}`, 'v']));
    const tooMany = await postJson('/api/adapters', { ...base, extra_headers: JSON.stringify(many) });
    expect(tooMany.status === 422 && tooMany.body?.detail?.field === 'extra_headers', `21 extra_headers harus 422: ${tooMany.status} ${tooMany.raw.slice(0, 200)}`);
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-h${i}`, 'v']));
    const okMany = await postJson('/api/adapters', { ...base, provider_slug: 'f06-twenty', extra_headers: JSON.stringify(twenty) });
    // provider f06-twenty belum ada -> 422 provider_slug; yang diuji 20 pasangan lolos validasi extra_headers
    expect(okMany.status === 422 && okMany.body?.detail?.field === 'provider_slug', `20 pasangan harus lolos validasi extra_headers: ${okMany.status} ${okMany.raw.slice(0, 200)}`);
    return `style=${badStyle.status} headers=${badHeaders.status} timeout=${badTimeout.status} url=${badUrl.status} 21pair=${tooMany.status}`;
  });

  await check('F6 adapter: enabled=1 tanpa test -> 409 NEED_TEST; test tanpa UA -> 401; extra_headers benar -> test 200; enabled=1 -> 200', async () => {
    const created = await postJson('/api/adapters', {
      provider_slug: 'f06-mock',
      base_url: F6_MOCK_BASE,
      auth_style: 'header',
      auth_name: 'x-mock-ua',
      extra_headers: JSON.stringify({ 'x-mock-ua': 'salah' }),
      timeout_ms: 5000,
      notes: 'smoke F6',
    });
    expect(created.status === 201, `buat adapter gagal: ${created.status} ${created.raw.slice(0, 200)}`);
    state.f6.adapterSlug = 'f06-mock';
    expect(created.body?.adapter?.enabled === false, `adapter awal enabled: ${created.raw.slice(0, 200)}`);

    const noTest = await patchJson('/api/adapters/f06-mock', { enabled: true });
    expect(noTest.status === 409 && noTest.body?.code === 'NEED_TEST', `enabled tanpa test: ${noTest.status} ${noTest.raw.slice(0, 200)}`);

    const t1 = await postJson('/api/adapters/f06-mock/test', {});
    expect(t1.status === 200, `test1 http ${t1.status}: ${t1.raw.slice(0, 200)}`);
    expect(t1.body?.status === 401, `test1 status upstream ${t1.body?.status}, body ${t1.raw.slice(0, 200)}`);
    expect(typeof t1.body?.ms === 'number' && typeof t1.body?.snippet === 'string', `bentuk hasil test salah: ${t1.raw.slice(0, 240)}`);
    expect(Buffer.byteLength(t1.body.snippet, 'utf8') <= 200, `snippet > 200 byte: ${Buffer.byteLength(t1.body.snippet, 'utf8')}`);
    const row1 = allSql("SELECT last_test_at, last_test_status FROM adapters WHERE provider_slug = 'f06-mock'")[0];
    expect(row1?.last_test_status === 401 && typeof row1?.last_test_at === 'string', `last_test tidak tercatat: ${JSON.stringify(row1)}`);

    const stillNo = await patchJson('/api/adapters/f06-mock', { enabled: true });
    expect(stillNo.status === 409 && stillNo.body?.code === 'NEED_TEST', `enabled setelah 401: ${stillNo.status} ${stillNo.raw.slice(0, 200)}`);

    const fixHeaders = await patchJson('/api/adapters/f06-mock', { extra_headers: JSON.stringify({ 'x-mock-ua': F6_MOCK_UA }) });
    expect(fixHeaders.status === 200, `PATCH extra_headers gagal: ${fixHeaders.status} ${fixHeaders.raw.slice(0, 200)}`);
    const t2 = await postJson('/api/adapters/f06-mock/test', {});
    expect(t2.status === 200 && t2.body?.status === 200, `test2 harus 200/200: ${t2.raw.slice(0, 240)}`);
    expect(typeof t2.body?.ms === 'number' && Buffer.byteLength(String(t2.body?.snippet ?? ''), 'utf8') <= 200, `bentuk test2 salah: ${t2.raw.slice(0, 240)}`);

    const enabled = await patchJson('/api/adapters/f06-mock', { enabled: true });
    expect(enabled.status === 200 && enabled.body?.adapter?.enabled === true, `enabled=1 gagal: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
    const row2 = allSql("SELECT last_test_at, last_test_status, enabled FROM adapters WHERE provider_slug = 'f06-mock'")[0];
    expect(row2?.last_test_status === 200 && row2?.enabled === 1, `baris akhir salah: ${JSON.stringify(row2)}`);

    // Perbaikan pasca-F6: perubahan base_url/auth_style/auth_name/extra_headers
    // mengosongkan last_test_status; enabled=1 berikutnya wajib tes ulang.
    const changed = await patchJson('/api/adapters/f06-mock', { extra_headers: { 'x-mock-ua': F6_MOCK_UA, 'x-extra': '1' } });
    expect(changed.status === 200, `PATCH extra_headers ubah gagal: ${changed.status} ${changed.raw.slice(0, 200)}`);
    expect(changed.body?.adapter?.last_test_status === null, `last_test_status harus NULL setelah kredensial berubah: ${changed.raw.slice(0, 200)}`);
    const needAgain = await patchJson('/api/adapters/f06-mock', { enabled: true });
    expect(needAgain.status === 409 && needAgain.body?.code === 'NEED_TEST', `enabled=1 setelah perubahan harus 409 NEED_TEST: ${needAgain.status} ${needAgain.raw.slice(0, 200)}`);
    const t3 = await postJson('/api/adapters/f06-mock/test', {});
    expect(t3.status === 200 && t3.body?.status === 200, `tes ulang harus 200: ${t3.raw.slice(0, 240)}`);
    const reEnabled = await patchJson('/api/adapters/f06-mock', { enabled: true });
    expect(reEnabled.status === 200 && reEnabled.body?.adapter?.enabled === true, `enabled ulang gagal: ${reEnabled.status} ${reEnabled.raw.slice(0, 200)}`);
    const snippetBytes = Buffer.byteLength(String(t3.body.snippet), 'utf8');
    expect(snippetBytes <= 200, `snippet > 200 byte: ${snippetBytes}`);
    return `test1=${t1.body.status} test2=${t2.body.status} enabled=1 ms2=${t2.body.ms} after_patch=null need=409 retest=${t3.body.status} snippet_bytes=${snippetBytes}`;
  });

  await check('F6 DELETE /api/adapters/:slug -> 200 lalu GET -> 404', async () => {
    const prov = await postJson('/api/providers', { slug: 'f06-del', name: 'F06 Delete' });
    expect(prov.status === 201, `provider f06-del gagal: ${prov.status} ${prov.raw.slice(0, 200)}`);
    const created = await postJson('/api/adapters', {
      provider_slug: 'f06-del',
      base_url: F6_MOCK_BASE,
      auth_style: 'none',
      timeout_ms: 5000,
    });
    expect(created.status === 201, `adapter f06-del gagal: ${created.status} ${created.raw.slice(0, 200)}`);
    const del = await deleteJson('/api/adapters/f06-del');
    expect(del.status === 200 && del.body?.deleted === true, `DELETE harus 200: ${del.status} ${del.raw.slice(0, 200)}`);
    const after = await getJson('/api/adapters/f06-del');
    expect(after.status === 404 && after.body?.code === 'NOT_FOUND', `GET setelah DELETE harus 404: ${after.status} ${after.raw.slice(0, 200)}`);
    return `delete=${del.status} get_after=${after.status}`;
  });

  await check('F6 POST /api/model_map: 201, duplikat 409, tier invalid 422, alias salah 422', async () => {
    const res = await postJson('/api/model_map', {
      alias: 'f06-mock/m1',
      provider_slug: 'f06-mock',
      upstream_model: 'mock-1',
      tier: 'cheap',
      cache_ttl: 60,
    });
    expect(res.status === 201, `model_map 201 gagal: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(res.body?.model?.alias === 'f06-mock/m1' && res.body?.model?.enabled === true, `bentuk model_map salah: ${res.raw.slice(0, 240)}`);
    const dup = await postJson('/api/model_map', {
      alias: 'f06-mock/m1',
      provider_slug: 'f06-mock',
      upstream_model: 'mock-1',
      tier: 'cheap',
      cache_ttl: 60,
    });
    expect(dup.status === 409 && dup.body?.code === 'CONFLICT', `duplikat harus 409: ${dup.status} ${dup.raw.slice(0, 200)}`);
    const badTier = await postJson('/api/model_map', {
      alias: 'f06-mock/m2',
      provider_slug: 'f06-mock',
      upstream_model: 'mock-1',
      tier: 'murah',
    });
    expect(badTier.status === 422 && badTier.body?.detail?.field === 'tier', `tier invalid harus 422: ${badTier.status} ${badTier.raw.slice(0, 200)}`);
    const badAlias = await postJson('/api/model_map', {
      alias: 'salahformat',
      provider_slug: 'f06-mock',
      upstream_model: 'mock-1',
      tier: 'cheap',
    });
    expect(badAlias.status === 422 && badAlias.body?.detail?.field === 'alias', `alias invalid harus 422: ${badAlias.status} ${badAlias.raw.slice(0, 200)}`);
    const second = await postJson('/api/model_map', {
      alias: 'f06-mock/m-off',
      provider_slug: 'f06-mock',
      upstream_model: 'mock-1',
      tier: 'standard',
      cache_ttl: 0,
    });
    expect(second.status === 201, `model_map kedua gagal: ${second.status} ${second.raw.slice(0, 200)}`);
    runSql("UPDATE model_map SET enabled = 0 WHERE alias = 'f06-mock/m-off'");
    state.f6.alias = 'f06-mock/m1';
    return `alias=${res.body.model.alias} dup=${dup.status} tier=${badTier.status} alias_bad=${badAlias.status}`;
  });

  await check('F6 GET /v1/models saat router_enabled=0 -> 200 hanya alias enabled (OpenAI list)', async () => {
    const before = allSql("SELECT key, value FROM settings WHERE key IN ('router_enabled','purge_enabled','maintenance') ORDER BY key");
    const flag = Object.fromEntries(before.map((r) => [r.key, r.value]));
    expect(flag.router_enabled === '0', `prasyarat router_enabled=0, dapat ${JSON.stringify(flag)}`);
    const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${ROUTER_KEY}` } });
    const raw = await res.text();
    expect(res.status === 200, `status ${res.status}, body ${raw.slice(0, 300)}`);
    const body = parseJson(raw);
    expect(body?.object === 'list' && Array.isArray(body?.data), `bentuk list salah: ${raw.slice(0, 300)}`);
    const ids = body.data.map((m) => m.id);
    expect(ids.includes('f06-mock/m1'), `alias enabled tidak muncul: ${raw.slice(0, 300)}`);
    expect(!ids.includes('f06-mock/m-off'), `alias disabled ikut muncul: ${raw.slice(0, 300)}`);
    expect(body.data.every((m) => m.object === 'model' && typeof m.id === 'string'), `item model tidak valid: ${raw.slice(0, 300)}`);
    const after = allSql("SELECT key, value FROM settings WHERE key IN ('router_enabled','purge_enabled','maintenance') ORDER BY key");
    expect(JSON.stringify(after) === JSON.stringify(before), `settings berubah: ${JSON.stringify(after)}`);
    return `status=${res.status} ids=${ids.join(',')} router_enabled=${flag.router_enabled}`;
  });

  // ================= Fase 7 — M9 probing & anomali =================

  const f7Providers = ['f07-ok', 'f07-cool', 'f07-429', 'f07-401', 'f07-403', 'f07-dorm', 'f07-par'];
  const f7Account = async (provider, suffix, state = 'active') => {
    const created = await postJson('/api/accounts', {
      alias: `f07-${suffix}@f07.test`,
      provider_slug: provider,
      email: `f07-${suffix}@f07.test`,
      state,
    });
    expect(created.status === 201, `buat akun f07-${suffix}: ${created.status} ${created.raw.slice(0, 200)}`);
    return created.body.account.id;
  };

  await check('F7 fixture: 7 provider + adapter enabled + akun uji siap', async () => {
    const defs = [
      ['f07-ok', '/health?code=200', null],
      ['f07-cool', '/health?code=500', null],
      ['f07-429', '/health?code=429', null],
      ['f07-401', '/health?code=401', `${F6_MOCK_BASE}/refresh`],
      ['f07-403', '/health?code=403', null],
      ['f07-dorm', '/health?code=403', null],
      ['f07-par', '/health?delay=400', null],
    ];
    for (const [slug, path, refreshUrl] of defs) {
      const prov = await postJson('/api/providers', {
        slug,
        name: `F07 ${slug}`,
        health_url: `${F6_MOCK_BASE}${path}`,
        ...(refreshUrl ? { refresh_url: refreshUrl } : {}),
      });
      expect(prov.status === 201, `provider ${slug}: ${prov.status} ${prov.raw.slice(0, 200)}`);
      await enableMockAdapter(slug);
    }
    state.f7.okId = await f7Account('f07-ok', 'ok');
    state.f7.coolId = await f7Account('f07-cool', 'cool');
    state.f7.throwId = await f7Account('f07-429', 'throw');
    state.f7.authId = await f7Account('f07-401', 'auth');
    state.f7.misId = await f7Account('f07-403', 'mis');
    state.f7.dormantId = await f7Account('f07-dorm', 'dorm');
    for (let i = 0; i < 5; i += 1) state.f7.parIds.push(await f7Account('f07-par', `par${i}`));
    return `providers=${f7Providers.length} akun=${2 + Object.keys(state.f7).length - 1}`;
  });

  await check('F7 POST /api/accounts/:id/probe code=200 -> health=ok, probe_streak naik, last_checked terisi', async () => {
    const p1 = await postJson(`/api/accounts/${state.f7.okId}/probe`, {});
    expect(p1.status === 200 && p1.body?.status === 200 && typeof p1.body?.ms === 'number', `probe1: ${p1.status} ${p1.raw.slice(0, 200)}`);
    expect(p1.body?.outcome === 'ok', `outcome1: ${p1.raw.slice(0, 200)}`);
    const p2 = await postJson(`/api/accounts/${state.f7.okId}/probe`, {});
    expect(p2.status === 200 && p2.body?.outcome === 'ok', `probe2: ${p2.raw.slice(0, 200)}`);
    const row = allSql('SELECT health, fail_count, probe_streak, last_checked FROM accounts WHERE id = ?', [state.f7.okId])[0];
    expect(row?.health === 'ok' && row?.fail_count === 0 && row?.probe_streak === 2 && typeof row?.last_checked === 'string', `baris setelah 200: ${JSON.stringify(row)}`);
    return `p1=${p1.body.status}/${p1.body.outcome} p2=${p2.body.status}/${p2.body.outcome} health=${row.health} streak=${row.probe_streak}`;
  });

  await check('F7 3x probe code=500 -> cooling, cooling_at & cooldown_until terisi, event probe.cooling, 1 alert warn', async () => {
    runSql('DELETE FROM alerts WHERE ref = ?', ['f07-cool@f07.test']);
    runSql("DELETE FROM events WHERE ref = ? AND kind = 'probe.cooling'", ['f07-cool@f07.test']);
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await postJson(`/api/accounts/${state.f7.coolId}/probe`, {});
      expect(res.status === 200, `probe500 #${i + 1}: ${res.status} ${res.raw.slice(0, 200)}`);
      results.push(`${res.body.status}:${res.body.outcome}`);
    }
    const row = allSql('SELECT state, health, fail_count, probe_streak, cooling_at, cooldown_until FROM accounts WHERE id = ?', [state.f7.coolId])[0];
    // probe_streak naik dulu ke 2 di tes 200 sebelumnya; 500 pertama harus mereset ke 0.
    expect(row?.state === 'cooling', `state harus cooling: ${JSON.stringify(row)}`);
    expect(row?.probe_streak === 0, `probe_streak harus kembali 0 setelah 500: ${JSON.stringify(row)}`);
    expect(typeof row?.cooling_at === 'string' && typeof row?.cooldown_until === 'string', `cooling_at/cooldown_until kosong: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.cooling'", ['f07-cool@f07.test'])[0];
    expect(ev?.n === 1, `event probe.cooling harus 1, dapat ${ev?.n}`);
    const alerts = allSql("SELECT kind, severity FROM alerts WHERE ref = ? AND kind = 'probe.cooling'", ['f07-cool@f07.test']);
    expect(alerts.length === 1 && alerts[0].severity === 'warn', `alert cooling harus 1 warn: ${JSON.stringify(alerts)}`);
    return `${results.join(',')} state=${row.state} cooling_at=${row.cooling_at} cooldown_until=${row.cooldown_until} alerts=${alerts.length}`;
  });

  await check('F7 probe 200 saat cooling -> active, cooling_at NULL, event probe.recovered', async () => {
    await setHealthCode('f07-cool', 200);
    const res = await postJson(`/api/accounts/${state.f7.coolId}/probe`, {});
    expect(res.status === 200 && res.body?.status === 200, `probe recovery: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(res.body?.outcome === 'recovered', `outcome recovery: ${res.raw.slice(0, 200)}`);
    const row = allSql('SELECT state, health, cooling_at, fail_count, probe_streak FROM accounts WHERE id = ?', [state.f7.coolId])[0];
    expect(row?.state === 'active' && row?.cooling_at === null && row?.health === 'ok' && row?.fail_count === 0, `baris recovery: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.recovered'", ['f07-cool@f07.test'])[0];
    expect(ev?.n === 1, `event probe.recovered harus 1: ${ev?.n}`);
    return `outcome=${res.body.outcome} state=${row.state} cooling_at=${row.cooling_at} streak=${row.probe_streak}`;
  });

  await check('F7 probe code=429 -> cooldown_until +15 menit, health tetap ok, fail_count tetap, event probe.throttled', async () => {
    runSql('UPDATE accounts SET fail_count = 2, health = ?, cooldown_until = NULL WHERE id = ?', ['ok', state.f7.throwId]);
    const before429 = allSql('SELECT fail_count FROM accounts WHERE id = ?', [state.f7.throwId])[0];
    const failCountBefore = before429?.fail_count;
    const res = await postJson(`/api/accounts/${state.f7.throwId}/probe`, {});
    expect(res.status === 200 && res.body?.status === 429 && res.body?.outcome === 'throttled', `probe 429: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = allSql('SELECT health, fail_count, cooldown_until FROM accounts WHERE id = ?', [state.f7.throwId])[0];
    const failCountAfter = row?.fail_count;
    console.log(`[F7][PASS 98] fail_count_before=${failCountBefore} fail_count_after=${failCountAfter} (nilai awal 2 sengaja diset fixture di atas untuk membuktikan 429 tidak menaikkan fail_count; 0 pun valid, dipilih 2 agar kenaikan apa pun terlihat)`);
    expect(failCountBefore === 2, `fail_count_before harus 2: ${failCountBefore}`);
    expect(failCountBefore === failCountAfter, `fail_count berubah: before=${failCountBefore} after=${failCountAfter}`);
    expect(row?.health === 'ok' && row?.fail_count === 2 && typeof row?.cooldown_until === 'string', `baris 429: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.throttled'", ['f07-throw@f07.test'])[0];
    expect(ev?.n === 1, `event probe.throttled harus 1: ${ev?.n}`);
    return `cooldown_until=${row.cooldown_until} health=${row.health} fail_count_before=${failCountBefore} fail_count_after=${failCountAfter} event=${ev.n}`;
  });

  await check('F7 probe code=401 -> refresh dipanggil tepat sekali, tetap 401 -> fail_count naik', async () => {
    runSql('UPDATE accounts SET fail_count = 0, health = ?, access_token = ?, refresh_token = ? WHERE id = ?', ['unknown', 'tok-a', 'ref-a', state.f7.authId]);
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const res = await postJson(`/api/accounts/${state.f7.authId}/probe`, {});
    expect(res.status === 200 && res.body?.status === 401, `probe 401: ${res.status} ${res.raw.slice(0, 200)}`);
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(stats.refresh_calls === 1, `refresh harus dipanggil 1x, dapat ${stats.refresh_calls}`);
    const row = allSql('SELECT fail_count, probe_streak, state FROM accounts WHERE id = ?', [state.f7.authId])[0];
    expect(row?.fail_count === 1 && row?.probe_streak === 0 && row?.state === 'active', `baris 401: ${JSON.stringify(row)}`);
    return `status=${res.body.status} outcome=${res.body.outcome} refresh_calls=${stats.refresh_calls} fail_count=${row.fail_count}`;
  });

  await check('F7 probe code=403 -> health=unknown, event probe.misconfig, tidak cooling', async () => {
    runSql('UPDATE accounts SET health = ?, fail_count = 0 WHERE id = ?', ['ok', state.f7.misId]);
    const res = await postJson(`/api/accounts/${state.f7.misId}/probe`, {});
    expect(res.status === 200 && res.body?.status === 403 && res.body?.outcome === 'misconfig', `probe 403: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = allSql('SELECT state, health, fail_count FROM accounts WHERE id = ?', [state.f7.misId])[0];
    expect(row?.health === 'unknown' && row?.state === 'active' && row?.fail_count === 0, `baris 403: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.misconfig'", ['f07-mis@f07.test'])[0];
    expect(ev?.n === 1, `event probe.misconfig harus 1: ${ev?.n}`);
    return `outcome=${res.body.outcome} health=${row.health} state=${row.state} event=${ev.n}`;
  });

  await check('F7 cooling_at = now-8 hari -> cron -> dormant, event probe.dormant, alert crit', async () => {
    const moved = await transition(state.f7.dormantId, 'cooling', 'smoke_f07');
    expect(moved.status === 200, `transisi ke cooling: ${moved.status} ${moved.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET cooling_at = datetime('now', '-8 days'), cooldown_until = datetime('now', '-8 days') WHERE id = ?", [state.f7.dormantId]);
    runSql('DELETE FROM alerts WHERE ref = ?', ['f07-dorm@f07.test']);
    const cron = await runCron('*/15 * * * *');
    expect(cron.status === 200, `cron */15: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const row = allSql('SELECT state, cooling_at FROM accounts WHERE id = ?', [state.f7.dormantId])[0];
    expect(row?.state === 'dormant', `state harus dormant: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.dormant'", ['f07-dorm@f07.test'])[0];
    expect(ev?.n === 1, `event probe.dormant harus 1: ${ev?.n}`);
    const alerts = allSql("SELECT kind, severity FROM alerts WHERE ref = ? AND kind = 'probe.dormant'", ['f07-dorm@f07.test']);
    expect(alerts.length === 1 && alerts[0].severity === 'crit', `alert dormant harus 1 crit: ${JSON.stringify(alerts)}`);
    return `state=${row.state} event=${ev.n} alert=${alerts[0]?.severity}`;
  });

  await check('F7 5 probe paralel lewat cron -> max inflight health per provider <= 3', async () => {
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const cron = await runCron('*/15 * * * *');
    expect(cron.status === 200, `cron paralel: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(stats.max_health_inflight <= 3 && stats.max_health_inflight >= 1, `max inflight ${stats.max_health_inflight} harus <= 3`);
    const rows = allSql("SELECT probe_streak FROM accounts WHERE provider_slug = 'f07-par' ORDER BY id");
    expect(rows.length === 5 && rows.every((r) => r.probe_streak >= 1), `5 akun par harus terprobe: ${JSON.stringify(rows)}`);
    return `health_calls=${stats.health_calls} max_inflight=${stats.max_health_inflight} akun_par=${rows.length}`;
  });

  await check('F7 anomali latensi: >= 20 request 1 jam, p95 > 3x baseline -> 1 alert probe.latency; kosong -> tanpa error', async () => {
    // Provider f07-ok: baseline 7 hari (p95 = 100ms) + 20 request terbaru (p95 = 1000ms).
    for (let i = 0; i < 10; i += 1) {
      runSql(
        "INSERT INTO requests (provider_slug, attempt, status, latency_ms, ts) VALUES ('f07-ok', 1, 200, ?, datetime('now', '-2 days'))",
        [100],
      );
      runSql(
        "INSERT INTO requests (provider_slug, attempt, status, latency_ms, ts) VALUES ('f07-ok', 1, 200, ?, datetime('now', '-10 minutes'))",
        [1000],
      );
      runSql(
        "INSERT INTO requests (provider_slug, attempt, status, latency_ms, ts) VALUES ('f07-ok', 1, 200, ?, datetime('now', '-10 minutes'))",
        [1000],
      );
    }
    runSql("DELETE FROM alerts WHERE dedupe_key = 'probe.latency' AND ref = 'f07-ok'");
    const cron = await runCron('*/15 * * * *');
    expect(cron.status === 200, `cron latensi: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const alerts = allSql("SELECT kind, severity, dedupe_key, ref, body FROM alerts WHERE dedupe_key = 'probe.latency' AND ref = 'f07-ok'");
    expect(alerts.length === 1 && alerts[0].severity === 'warn', `alert latensi: ${JSON.stringify(alerts)}`);
    const body = JSON.parse(alerts[0].body);
    expect(body.p95_ms_1h === 1000 && body.p95_ms_baseline === 100, `body latensi: ${alerts[0].body}`);
    // Tanpa requests untuk provider lain -> cron tetap sukses (dibuktikan status 200 di atas).
    return `alert=${alerts.length} severity=${alerts[0].severity} dedupe=${alerts[0].dedupe_key} p95_1h=${body.p95_ms_1h} p95_base=${body.p95_ms_baseline}`;
  });

  await check('F7 POST /api/accounts/:id/probe akun tak ada -> 404', async () => {
    const res = await postJson('/api/accounts/999999/probe', {});
    expect(res.status === 404 && res.body?.code === 'NOT_FOUND', `probe akun hilang: ${res.status} ${res.raw.slice(0, 200)}`);
    return `status=${res.status}`;
  });

  await check('F7 probe akun state=created -> 409 ILLEGAL_TRANSITION', async () => {
    const created = await postJson('/api/accounts', {
      alias: 'f07-created@f07.test',
      provider_slug: 'f07-ok',
      email: 'f07-created@f07.test',
      state: 'created',
    });
    expect(created.status === 201, `buat akun created: ${created.status} ${created.raw.slice(0, 200)}`);
    const res = await postJson(`/api/accounts/${created.body.account.id}/probe`, {});
    expect(res.status === 409 && res.body?.code === 'ILLEGAL_TRANSITION', `probe created harus 409 ILLEGAL_TRANSITION: ${res.status} ${res.raw.slice(0, 200)}`);
    return `status=${res.status} code=${res.body.code} from=${res.body.detail?.from} to=${res.body.detail?.to}`;
  });

  await check('F7 probe provider health_url NULL -> 200 outcome=skipped, tanpa event probe.run', async () => {
    const prov = await postJson('/api/providers', { slug: 'f07-nohealth', name: 'F07 NoHealth' });
    expect(prov.status === 201, `provider f07-nohealth: ${prov.status} ${prov.raw.slice(0, 200)}`);
    await enableMockAdapter('f07-nohealth');
    const created = await postJson('/api/accounts', {
      alias: 'f07-nohealth@f07.test',
      provider_slug: 'f07-nohealth',
      email: 'f07-nohealth@f07.test',
      state: 'active',
    });
    expect(created.status === 201, `buat akun nohealth: ${created.status} ${created.raw.slice(0, 200)}`);
    const id = created.body.account.id;
    runSql('DELETE FROM events WHERE ref = ?', ['f07-nohealth@f07.test']);
    const res = await postJson(`/api/accounts/${id}/probe`, {});
    expect(res.status === 200 && res.body?.outcome === 'skipped' && res.body?.status === null, `probe skipped: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = allSql('SELECT health, fail_count, probe_streak, last_checked FROM accounts WHERE id = ?', [id])[0];
    expect(row?.health === 'unknown' && row?.fail_count === 0 && row?.probe_streak === 0 && row?.last_checked === null, `baris skipped berubah: ${JSON.stringify(row)}`);
    const ev = allSql("SELECT COUNT(*) AS n FROM events WHERE ref = ? AND kind = 'probe.run'", ['f07-nohealth@f07.test'])[0];
    expect((ev?.n ?? -1) === 0, `event probe.run harus 0, dapat ${ev?.n}`);
    return `outcome=${res.body.outcome} status=${res.body.status} probe_run_events=${ev?.n} health=${row.health}`;
  });

  await check('F7 refresh_url ada tapi balas 500 -> fail_count naik, probe_streak 0, outcome failed', async () => {
    await patchJson('/api/providers/f07-401', { refresh_url: `${F6_MOCK_BASE}/refresh?code=500` });
    runSql('UPDATE accounts SET fail_count = 0, health = ?, access_token = ?, refresh_token = ? WHERE id = ?', ['unknown', 'tok-b', 'ref-b', state.f7.authId]);
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const res = await postJson(`/api/accounts/${state.f7.authId}/probe`, {});
    expect(res.status === 200 && res.body?.status === 401, `probe refresh 500: ${res.status} ${res.raw.slice(0, 200)}`);
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(stats.refresh_calls === 1, `refresh_calls harus 1: ${stats.refresh_calls}`);
    const row = allSql('SELECT fail_count, probe_streak FROM accounts WHERE id = ?', [state.f7.authId])[0];
    expect(row?.fail_count === 1 && row?.probe_streak === 0, `baris refresh 500: ${JSON.stringify(row)}`);
    expect(res.body?.outcome === 'failed', `outcome harus failed: ${res.body?.outcome}`);
    await patchJson('/api/providers/f07-401', { refresh_url: `${F6_MOCK_BASE}/refresh` });
    return `outcome=${res.body.outcome} refresh_calls=${stats.refresh_calls} fail_count=${row.fail_count} probe_streak=${row.probe_streak}`;
  });

  // ================= Fase 8 â€” M13 router inti =================

  const F8_PROVIDER = 'f08-r';
  const F8_ALIAS = 'f08-r/m1';
  const F8_UPSTREAM = 'up-model-1';
  const f8 = {
    settingsBefore: [],
    ids: [],
    tokens: ['code:200', 'code:200', 'code:200'],
    used: [0, 0, 0],
  };
  const f8Reset = () => {
    // Urutan kandidat deterministik: last_used naik menurut indeks akun.
    for (let i = 0; i < f8.ids.length; i += 1) {
      runSql(
        `UPDATE accounts
            SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 2,
                used_today = 0, used_total = 0, inflight = 0, cooldown_until = NULL,
                fail_count = 0, access_token = ?, refresh_token = 'ref-f08',
                last_used = ?
          WHERE id = ?`,
        [f8.tokens[i], `2026-01-01T00:0${i}:00Z`, f8.ids[i]],
      );
    }
    runSql('DELETE FROM sticky WHERE provider_slug = ?', [F8_PROVIDER]);
    runSql('DELETE FROM requests WHERE provider_slug = ?', [F8_PROVIDER]);
  };
  const f8SetToken = (index, token) => {
    f8.tokens[index] = token;
    runSql('UPDATE accounts SET access_token = ? WHERE id = ?', [token, f8.ids[index]]);
  };
  const f8SetRefresh = async (refreshUrl) => {
    const res = await patchJson(`/api/providers/${F8_PROVIDER}`, { refresh_url: refreshUrl });
    expect(res.status === 200, `PATCH refresh_url: ${res.status} ${res.raw.slice(0, 200)}`);
  };
  const f8Chat = async (payload, extra = {}, key = ROUTER_KEY) => {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...extra,
      },
      body: JSON.stringify(payload),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw), headers: res.headers };
  };
  const f8Body = (over = {}) => ({
    model: F8_ALIAS,
    messages: [{ role: 'user', content: 'halo' }],
    ...over,
  });
  const f8AccountRow = (index) =>
    allSql('SELECT used_today, used_total, fail_count, inflight, cooldown_until, access_token, last_used FROM accounts WHERE id = ?', [f8.ids[index]])[0];
  const f8Requests = () =>
    allSql('SELECT attempt, status, account_id, err, prompt_tokens, completion_tokens FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F8_PROVIDER]);

  await check('F8 fixture: provider f08-r + adapter bearer + model_map + 3 akun aktif', async () => {
    const prov = await postJson('/api/providers', {
      slug: F8_PROVIDER,
      name: 'F08 Router',
      refresh_url: `${F6_MOCK_BASE}/refresh?code=200&token=mock-refreshed-token`,
    });
    expect(prov.status === 201, `provider f08-r: ${prov.status} ${prov.raw.slice(0, 200)}`);
    const adapter = await postJson('/api/adapters', {
      provider_slug: F8_PROVIDER,
      base_url: F6_MOCK_BASE,
      auth_style: 'bearer',
      extra_headers: { 'x-mock-ua': F6_MOCK_UA },
      timeout_ms: 5000,
    });
    expect(adapter.status === 201, `adapter f08-r: ${adapter.status} ${adapter.raw.slice(0, 200)}`);
    const tested = await postJson(`/api/adapters/${F8_PROVIDER}/test`, {});
    expect(tested.status === 200 && tested.body?.status === 200, `test adapter f08-r: ${tested.raw.slice(0, 200)}`);
    const enabled = await patchJson(`/api/adapters/${F8_PROVIDER}`, { enabled: true });
    expect(enabled.status === 200, `enable adapter f08-r: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
    const map = await postJson('/api/model_map', {
      alias: F8_ALIAS,
      provider_slug: F8_PROVIDER,
      upstream_model: F8_UPSTREAM,
      tier: 'cheap',
      cache_ttl: 0,
    });
    expect(map.status === 201, `model_map f08-r/m1: ${map.status} ${map.raw.slice(0, 200)}`);
    for (let i = 0; i < 3; i += 1) {
      const created = await postJson('/api/accounts', {
        alias: `f08-a${i + 1}@f08.test`,
        provider_slug: F8_PROVIDER,
        email: `f08-a${i + 1}@f08.test`,
        state: 'active',
        health: 'ok',
        daily_quota: 100,
        max_concurrency: 2,
      });
      expect(created.status === 201, `akun f08-a${i + 1}: ${created.status} ${created.raw.slice(0, 200)}`);
      f8.ids.push(created.body.account.id);
    }
    f8Reset();
    f8.settingsBefore = allSql("SELECT key, value FROM settings WHERE key IN ('router_enabled','maintenance') ORDER BY key");
    runSql("UPDATE settings SET value = '1' WHERE key = 'router_enabled'");
    runSql("UPDATE settings SET value = '0' WHERE key = 'maintenance'");
    return `provider=${F8_PROVIDER} alias=${F8_ALIAS} upstream=${F8_UPSTREAM} accounts=${f8.ids.join(',')}`;
  });

  await check('F8 auth: tanpa ROUTER_KEY -> 401; key salah -> 401; GET /v1/models dengan auth 200, tanpa auth 401', async () => {
    const none = await f8Chat(f8Body(), {}, '');
    expect(none.status === 401 && none.body?.code === 'UNAUTHORIZED', `tanpa key: ${none.status} ${none.raw.slice(0, 200)}`);
    const wrong = await f8Chat(f8Body(), {}, 'salah');
    expect(wrong.status === 401 && wrong.body?.code === 'UNAUTHORIZED', `key salah: ${wrong.status} ${wrong.raw.slice(0, 200)}`);
    const models = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${ROUTER_KEY}` } });
    expect(models.status === 200, `GET /v1/models: ${models.status}`);
    const modelsNoAuth = await fetch(`${BASE}/v1/models`);
    expect(modelsNoAuth.status === 401, `GET /v1/models tanpa auth: ${modelsNoAuth.status}`);
    return `none=${none.status} wrong=${wrong.status} models=${models.status} models_no_auth=${modelsNoAuth.status}`;
  });

  await check('F8 kill switch: router_enabled=0 -> 503 ROUTER_OFF; maintenance=1 -> 503 MAINTENANCE', async () => {
    const before = allSql("SELECT key, value FROM settings WHERE key IN ('router_enabled','maintenance') ORDER BY key");
    try {
      runSql("UPDATE settings SET value = '0' WHERE key = 'router_enabled'");
      const off = await f8Chat(f8Body());
      expect(off.status === 503 && off.body?.code === 'ROUTER_OFF', `router_enabled=0: ${off.status} ${off.raw.slice(0, 200)}`);
      runSql("UPDATE settings SET value = '1' WHERE key = 'router_enabled'");
      runSql("UPDATE settings SET value = '1' WHERE key = 'maintenance'");
      const maint = await f8Chat(f8Body());
      expect(maint.status === 503 && maint.body?.code === 'MAINTENANCE', `maintenance=1: ${maint.status} ${maint.raw.slice(0, 200)}`);
      return `off=${off.body.code} maint=${maint.body.code}`;
    } finally {
      for (const row of before) runSql('UPDATE settings SET value = ? WHERE key = ?', [row.value, row.key]);
    }
  });

  await check('F8 validasi: model tak dikenal -> 404 MODEL_NOT_FOUND; messages kosong -> 422 VALIDATION', async () => {
    const unknown = await f8Chat(f8Body({ model: 'f08-r/tidak-ada' }));
    expect(unknown.status === 404 && unknown.body?.code === 'MODEL_NOT_FOUND', `unknown model: ${unknown.status} ${unknown.raw.slice(0, 200)}`);
    const empty = await f8Chat(f8Body({ messages: [] }));
    expect(empty.status === 422 && empty.body?.code === 'VALIDATION' && empty.body?.detail?.field === 'messages', `messages kosong: ${empty.status} ${empty.raw.slice(0, 200)}`);
    const noModel = await f8Chat({ messages: [{ role: 'user', content: 'x' }] });
    expect(noModel.status === 422 && noModel.body?.detail?.field === 'model', `tanpa model: ${noModel.status} ${noModel.raw.slice(0, 200)}`);
    return `unknown=${unknown.status} empty=${empty.status} no_model=${noModel.status}`;
  });

  await check('F8 sukses akun1: 200, header x-router-*, model mock = upstream_model, used_today++, requests 1 baris', async () => {
    f8Reset();
    f8SetToken(0, 'code:200');
    await f8SetRefresh(`${F6_MOCK_BASE}/refresh?code=200&token=mock-refreshed-token`);
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const res = await f8Chat(f8Body());
    expect(res.status === 200, `chat sukses: ${res.status} ${res.raw.slice(0, 300)}`);
    expect(res.headers.get('x-router-provider') === F8_PROVIDER, `x-router-provider: ${res.headers.get('x-router-provider')}`);
    expect(res.headers.get('x-router-attempts') === '1', `x-router-attempts: ${res.headers.get('x-router-attempts')}`);
    expect(res.headers.get('x-router-account') === String(f8.ids[0]).slice(-4), `x-router-account: ${res.headers.get('x-router-account')} vs ${String(f8.ids[0]).slice(-4)}`);
    const mockModel = res.body?.model;
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(mockModel === F8_UPSTREAM && stats.last_chat_model === F8_UPSTREAM, `model rewrite gagal: resp=${mockModel} mock=${stats.last_chat_model}`);
    const a = f8AccountRow(0);
    expect(a.used_today === 1 && a.used_total === 1 && a.inflight === 0, `stats akun1: ${JSON.stringify(a)}`);
    const reqs = f8Requests();
    expect(reqs.length === 1 && reqs[0].attempt === 1 && reqs[0].status === 200 && reqs[0].account_id === f8.ids[0], `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} provider=${res.headers.get('x-router-provider')} attempts=${res.headers.get('x-router-attempts')} account=${res.headers.get('x-router-account')} model=${mockModel} used_today=${a.used_today} req_rows=${reqs.length}`;
  });

  await check('F8 akun1 code:500 -> 200 via akun2, attempts=2, fail_count akun1++, used_today hanya akun2', async () => {
    f8Reset();
    f8SetToken(0, 'code:500');
    f8SetToken(1, 'code:200');
    const res = await f8Chat(f8Body());
    expect(res.status === 200, `failover 500: ${res.status} ${res.raw.slice(0, 300)}`);
    expect(res.headers.get('x-router-attempts') === '2', `attempts harus 2: ${res.headers.get('x-router-attempts')}`);
    expect(res.headers.get('x-router-account') === String(f8.ids[1]).slice(-4), `account harus akun2: ${res.headers.get('x-router-account')}`);
    const a1 = f8AccountRow(0);
    const a2 = f8AccountRow(1);
    expect(a1.fail_count === 1 && a1.used_today === 0, `akun1: ${JSON.stringify(a1)}`);
    expect(a2.used_today === 1 && a2.inflight === 0, `akun2: ${JSON.stringify(a2)}`);
    const reqs = f8Requests();
    expect(reqs.length === 2 && reqs[0].attempt === 1 && reqs[0].status === 500 && reqs[1].attempt === 2 && reqs[1].status === 200, `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} account=${res.headers.get('x-router-account')} fail_count_a1=${a1.fail_count} used_a1=${a1.used_today} used_a2=${a2.used_today} req_rows=${reqs.length}`;
  });

  await check('F8 akun1 code:429 -> cooldown_until terisi, failover ke akun2 attempts=2', async () => {
    f8Reset();
    f8SetToken(0, 'code:429');
    f8SetToken(1, 'code:200');
    const res = await f8Chat(f8Body());
    expect(res.status === 200 && res.headers.get('x-router-attempts') === '2', `429 failover: ${res.status} ${res.headers.get('x-router-attempts')} ${res.raw.slice(0, 200)}`);
    const a1 = f8AccountRow(0);
    expect(typeof a1.cooldown_until === 'string' && a1.used_today === 0, `cooldown akun1: ${JSON.stringify(a1)}`);
    const reqs = f8Requests();
    expect(reqs.length === 2 && reqs[0].status === 429 && reqs[1].status === 200, `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} cooldown_until=${a1.cooldown_until} account=${res.headers.get('x-router-account')}`;
  });

  await check('F8 akun1 code:401 + refresh_url 200 -> refresh_calls=1, akun sama, attempts=1', async () => {
    f8Reset();
    f8SetToken(0, 'code:401');
    f8SetToken(1, 'code:200');
    await f8SetRefresh(`${F6_MOCK_BASE}/refresh?code=200&token=token-baru-f08`);
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const res = await f8Chat(f8Body());
    expect(res.status === 200, `refresh sukses: ${res.status} ${res.raw.slice(0, 300)}`);
    expect(res.headers.get('x-router-attempts') === '1', `attempts harus 1: ${res.headers.get('x-router-attempts')}`);
    expect(res.headers.get('x-router-account') === String(f8.ids[0]).slice(-4), `harus akun1: ${res.headers.get('x-router-account')}`);
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(stats.refresh_calls === 1, `refresh_calls: ${stats.refresh_calls}`);
    const a1 = f8AccountRow(0);
    expect(a1.access_token === 'token-baru-f08' && a1.used_today === 1 && a1.fail_count === 0, `akun1 setelah refresh: ${JSON.stringify(a1)}`);
    const reqs = f8Requests();
    expect(reqs.length === 1 && reqs[0].attempt === 1 && reqs[0].status === 200, `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} account=${res.headers.get('x-router-account')} refresh_calls=${stats.refresh_calls} token=${a1.access_token}`;
  });

  await check('F8 akun1 code:401 + refresh_url 500 -> fail_count naik, failover akun2 attempts=2', async () => {
    f8Reset();
    f8SetToken(0, 'code:401');
    f8SetToken(1, 'code:200');
    await f8SetRefresh(`${F6_MOCK_BASE}/refresh?code=500`);
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
    const res = await f8Chat(f8Body());
    expect(res.status === 200, `refresh 500: ${res.status} ${res.raw.slice(0, 300)}`);
    expect(res.headers.get('x-router-attempts') === '2', `attempts harus 2: ${res.headers.get('x-router-attempts')}`);
    expect(res.headers.get('x-router-account') === String(f8.ids[1]).slice(-4), `harus akun2: ${res.headers.get('x-router-account')}`);
    const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
    expect(stats.refresh_calls === 1, `refresh_calls: ${stats.refresh_calls}`);
    const a1 = f8AccountRow(0);
    expect(a1.fail_count === 1 && a1.used_today === 0, `akun1: ${JSON.stringify(a1)}`);
    const reqs = f8Requests();
    expect(reqs.length === 2 && reqs[0].status === 401 && reqs[0].err === 'refresh_failed', `requests[0]: ${JSON.stringify(reqs)}`);
    await f8SetRefresh(`${F6_MOCK_BASE}/refresh?code=200&token=mock-refreshed-token`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} account=${res.headers.get('x-router-account')} refresh_calls=${stats.refresh_calls} fail_count_a1=${a1.fail_count}`;
  });

  await check('F8 akun1 code:400 -> client 400, attempts=1, tanpa percobaan kedua', async () => {
    f8Reset();
    f8SetToken(0, 'code:400');
    f8SetToken(1, 'code:200');
    const res = await f8Chat(f8Body());
    expect(res.status === 400, `400 langsung: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(res.headers.get('x-router-attempts') === '1', `attempts harus 1: ${res.headers.get('x-router-attempts')}`);
    const reqs = f8Requests();
    const a2 = f8AccountRow(1);
    expect(reqs.length === 1 && reqs[0].status === 400 && a2.used_today === 0, `requests=${JSON.stringify(reqs)} a2=${JSON.stringify(a2)}`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} req_rows=${reqs.length} a2_used=${a2.used_today}`;
  });

  await check('F8 semua akun 429 -> 503 NO_ACCOUNT, Retry-After >= 30', async () => {
    f8Reset();
    for (let i = 0; i < 3; i += 1) f8SetToken(i, 'code:429');
    const res = await f8Chat(f8Body());
    expect(res.status === 503 && res.body?.code === 'NO_ACCOUNT', `semua 429: ${res.status} ${res.raw.slice(0, 200)}`);
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter) && retryAfter >= 30, `Retry-After: ${res.headers.get('retry-after')}`);
    const reqs = f8Requests();
    expect(reqs.length === 3 && reqs.every((r) => r.status === 429), `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} code=${res.body.code} retry_after=${retryAfter} req_rows=${reqs.length}`;
  });

  await check('F8 stream: chunk diteruskan bertahap (bukan satu blok), 5 chunk + [DONE], model = upstream_model', async () => {
    f8Reset();
    f8SetToken(0, 'code:200');
    const started = Date.now();
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ROUTER_KEY}` },
      body: JSON.stringify(f8Body({ stream: true })),
    });
    expect(res.status === 200, `stream status: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const arrivals = [];
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (value && value.byteLength > 0) {
        // Hitung kedatangan tiap event SSE `data:` sebagai penanda progresif.
        const events = (text.match(/^data: /gm) ?? []).length;
        while (arrivals.length < events) arrivals.push(Date.now() - started);
      }
    }
    const dataEvents = text.split('\n').filter((line) => line.startsWith('data: '));
    const delta = arrivals[arrivals.length - 1] - arrivals[0];
    expect(dataEvents.length === 6, `jumlah data event harus 6 (5 chunk + DONE): ${dataEvents.length}`);
    expect(text.includes('data: [DONE]'), 'tanpa [DONE]');
    expect(dataEvents[0].includes(F8_UPSTREAM), `chunk pertama bukan upstream_model: ${dataEvents[0].slice(0, 160)}`);
    expect(delta >= 600, `chunk tampak dibuffer, span=${delta}ms arrivals=${arrivals.join(',')}`);
    const a1 = f8AccountRow(0);
    expect(a1.used_today === 1 && a1.inflight === 0, `akun1 setelah stream: ${JSON.stringify(a1)}`);
    return `events=${dataEvents.length} span_ms=${delta} arrivals=${arrivals.join(',')} used_today=${a1.used_today} inflight=${a1.inflight}`;
  });

  await check('F8 sticky: dua request x-session-id sama -> x-router-account identik', async () => {
    f8Reset();
    f8SetToken(0, 'code:500');
    f8SetToken(1, 'code:200');
    f8SetToken(2, 'code:200');
    const sessionId = 'f08-session-sticky-1';
    const first = await f8Chat(f8Body(), { 'x-session-id': sessionId });
    expect(first.status === 200 && first.headers.get('x-router-account') === String(f8.ids[1]).slice(-4), `pertama: ${first.status} ${first.headers.get('x-router-account')} ${first.raw.slice(0, 200)}`);
    // Sekarang akun1 sehat lagi (urutan normal akan memilih akun1), sticky harus tetap ke akun2.
    f8SetToken(0, 'code:200');
    const second = await f8Chat(f8Body(), { 'x-session-id': sessionId });
    expect(second.status === 200, `kedua: ${second.status} ${second.raw.slice(0, 200)}`);
    expect(second.headers.get('x-router-account') === first.headers.get('x-router-account'), `tidak sticky: ${first.headers.get('x-router-account')} vs ${second.headers.get('x-router-account')}`);
    expect(second.headers.get('x-router-attempts') === '1', `attempts kedua: ${second.headers.get('x-router-attempts')}`);
    const rows = allSql('SELECT account_id, provider_slug, expires_at FROM sticky WHERE provider_slug = ?', [F8_PROVIDER]);
    expect(rows.length === 1 && rows[0].account_id === f8.ids[1], `baris sticky: ${JSON.stringify(rows)}`);
    return `first=${first.headers.get('x-router-account')} second=${second.headers.get('x-router-account')} sticky_rows=${rows.length} expires=${rows[0].expires_at}`;
  });

  await check('F8 timeout akun1 -> failover akun2, inflight semua akun kembali 0, fail_count naik', async () => {
    f8Reset();
    const t = await patchJson(`/api/adapters/${F8_PROVIDER}`, { timeout_ms: 1000 });
    expect(t.status === 200, `PATCH timeout_ms: ${t.status} ${t.raw.slice(0, 200)}`);
    f8SetToken(0, 'code:200;delay=3000');
    f8SetToken(1, 'code:200');
    const res = await f8Chat(f8Body());
    await patchJson(`/api/adapters/${F8_PROVIDER}`, { timeout_ms: 5000 });
    expect(res.status === 200 && res.headers.get('x-router-attempts') === '2', `timeout failover: ${res.status} ${res.headers.get('x-router-attempts')} ${res.raw.slice(0, 200)}`);
    expect(res.headers.get('x-router-account') === String(f8.ids[1]).slice(-4), `harus akun2: ${res.headers.get('x-router-account')}`);
    const a1 = f8AccountRow(0);
    expect(a1.fail_count === 1, `fail_count akun1: ${JSON.stringify(a1)}`);
    const inflight = allSql("SELECT COALESCE(SUM(inflight),0) AS n FROM accounts WHERE provider_slug = ?", [F8_PROVIDER])[0];
    expect(inflight.n === 0, `inflight tidak nol setelah timeout: ${JSON.stringify(inflight)}`);
    const reqs = f8Requests();
    expect(reqs.length === 2 && reqs[0].status === null && reqs[0].err === 'timeout', `requests: ${JSON.stringify(reqs)}`);
    return `status=${res.status} attempts=${res.headers.get('x-router-attempts')} account=${res.headers.get('x-router-account')} fail_count_a1=${a1.fail_count} inflight_sum=${inflight.n} req_err0=${reqs[0].err}`;
  });

  await check('F8 inflight: selama request berjalan akun1 inflight=1, selesai kembali 0', async () => {
    f8Reset();
    f8SetToken(0, 'code:200;delay=600');
    const pending = f8Chat(f8Body());
    await sleep(250);
    const during = allSql('SELECT COALESCE(SUM(inflight),0) AS n FROM accounts WHERE provider_slug = ?', [F8_PROVIDER])[0];
    const res = await pending;
    const after = allSql('SELECT COALESCE(SUM(inflight),0) AS n FROM accounts WHERE provider_slug = ?', [F8_PROVIDER])[0];
    expect(res.status === 200, `inflight request: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(during.n === 1 && after.n === 0, `inflight during=${during.n} after=${after.n}`);
    for (const row of f8.settingsBefore) runSql('UPDATE settings SET value = ? WHERE key = ?', [row.value, row.key]);
    return `inflight_during=${during.n} inflight_after=${after.n} settings_dipulihkan=true`;
  });

  // ================= Fase 9 — circuit breaker & cache =================

  const F9_PROVIDER = 'f09-r';
  const F9_ALIAS = 'f09-r/m1';
  const F9_UPSTREAM = 'up-f09';
  const f9 = {
    settingsBefore: [],
    ids: [],
    tokens: ['code:200', 'code:200'],
    refreshBefore: null,
  };
  const f9Reset = () => {
    for (let i = 0; i < f9.ids.length; i += 1) {
      runSql(
        `UPDATE accounts
            SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 2,
                used_today = 0, used_total = 0, inflight = 0, cooldown_until = NULL,
                fail_count = 0, access_token = ?, refresh_token = 'ref-f09',
                last_used = ?
          WHERE id = ?`,
        [f9.tokens[i], `2026-01-01T00:0${i}:00Z`, f9.ids[i]],
      );
    }
    runSql('DELETE FROM sticky WHERE provider_slug = ?', [F9_PROVIDER]);
    runSql('DELETE FROM requests WHERE provider_slug = ?', [F9_PROVIDER]);
  };
  const f9SetToken = (index, token) => {
    f9.tokens[index] = token;
    runSql('UPDATE accounts SET access_token = ? WHERE id = ?', [token, f9.ids[index]]);
  };
  const f9SetHealth = (index, health) => {
    runSql('UPDATE accounts SET health = ? WHERE id = ?', [health, f9.ids[index]]);
  };
  const f9SetRefresh = async (refreshUrl) => {
    const res = await patchJson(`/api/providers/${F9_PROVIDER}`, { refresh_url: refreshUrl });
    expect(res.status === 200, `PATCH refresh_url f09: ${res.status} ${res.raw.slice(0, 200)}`);
  };
  const f9Chat = async (payload, extra = {}) => {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ROUTER_KEY}`,
        ...extra,
      },
      body: JSON.stringify(payload),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw), headers: res.headers };
  };
  const f9Body = (over = {}) => ({
    model: F9_ALIAS,
    messages: [{ role: 'user', content: 'halo' }],
    ...over,
  });
  const f9CircuitRow = () =>
    allSql('SELECT provider_slug, state, fails, opened_at, probe_at FROM circuits WHERE provider_slug = ?', [F9_PROVIDER])[0] ?? null;
  const f9CircuitApi = async () => {
    const res = await getJson('/api/circuits');
    expect(res.status === 200, `GET /api/circuits: ${res.status} ${res.raw.slice(0, 200)}`);
    return { res, row: res.body?.circuits?.find((row) => row.provider_slug === F9_PROVIDER) ?? null };
  };
  const f9ResetCircuit = async () => {
    const res = await postJson(`/api/circuits/${F9_PROVIDER}/reset`, {});
    expect(res.status === 200 && res.body?.circuit?.state === 'closed', `reset circuit: ${res.status} ${res.raw.slice(0, 200)}`);
    return res;
  };
  const f9Ttl = (ttl) => runSql('UPDATE model_map SET cache_ttl = ? WHERE alias = ?', [ttl, F9_ALIAS]);
  const f9Stats = async () => (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
  const f9ResetStats = async () => {
    await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
  };
  const f9CacheRows = () =>
    allSql('SELECT key, hits, expires_at, length(body) AS len FROM cache WHERE provider_slug = ?', [F9_PROVIDER]);
  const f9LiveCache = () =>
    allSql("SELECT COUNT(*) AS n FROM cache WHERE provider_slug = ? AND expires_at > datetime('now')", [F9_PROVIDER])[0].n;
  const f9ClearCacheRows = () => runSql('DELETE FROM cache WHERE provider_slug = ?', [F9_PROVIDER]);
  const f9EventCount = (kind, ref) =>
    allSql('SELECT COUNT(*) AS n FROM events WHERE kind = ? AND ref = ?', [kind, ref])[0].n;
  const f9AccountRow = (index) =>
    allSql('SELECT used_today, used_total, fail_count, inflight, cooldown_until, access_token FROM accounts WHERE id = ?', [f9.ids[index]])[0];
  const f9Requests = () =>
    allSql('SELECT attempt, status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F9_PROVIDER]);
  const f9PatchAdapter = async (extraHeaders) => {
    const res = await patchJson(`/api/adapters/${F9_PROVIDER}`, { extra_headers: extraHeaders });
    expect(res.status === 200, `PATCH extra_headers f09: ${res.status} ${res.raw.slice(0, 200)}`);
    const tested = await postJson(`/api/adapters/${F9_PROVIDER}/test`, {});
    expect(tested.status === 200 && tested.body?.status === 200, `test adapter f09: ${tested.raw.slice(0, 200)}`);
    const enabled = await patchJson(`/api/adapters/${F9_PROVIDER}`, { enabled: true });
    expect(enabled.status === 200, `enable adapter f09: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
  };

  await check('F9 fixture: provider f09-r + adapter + model_map + 2 akun; GET /api/circuits', async () => {
    const prov = await postJson('/api/providers', {
      slug: F9_PROVIDER,
      name: 'F09 Circuit Cache',
      refresh_url: `${F6_MOCK_BASE}/refresh?code=200&token=mock-refreshed-token`,
    });
    expect(prov.status === 201, `provider f09-r: ${prov.status} ${prov.raw.slice(0, 200)}`);
    f9.refreshBefore = prov.body.provider.refresh_url;
    const adapter = await postJson('/api/adapters', {
      provider_slug: F9_PROVIDER,
      base_url: F6_MOCK_BASE,
      auth_style: 'bearer',
      extra_headers: { 'x-mock-ua': F6_MOCK_UA },
      timeout_ms: 5000,
    });
    expect(adapter.status === 201, `adapter f09-r: ${adapter.status} ${adapter.raw.slice(0, 200)}`);
    const tested = await postJson(`/api/adapters/${F9_PROVIDER}/test`, {});
    expect(tested.status === 200 && tested.body?.status === 200, `test adapter f09-r: ${tested.raw.slice(0, 200)}`);
    const enabled = await patchJson(`/api/adapters/${F9_PROVIDER}`, { enabled: true });
    expect(enabled.status === 200, `enable adapter f09-r: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
    const map = await postJson('/api/model_map', {
      alias: F9_ALIAS,
      provider_slug: F9_PROVIDER,
      upstream_model: F9_UPSTREAM,
      tier: 'cheap',
      cache_ttl: 0,
    });
    expect(map.status === 201, `model_map f09-r/m1: ${map.status} ${map.raw.slice(0, 200)}`);
    for (let i = 0; i < 2; i += 1) {
      const created = await postJson('/api/accounts', {
        alias: `f09-a${i + 1}@f09.test`,
        provider_slug: F9_PROVIDER,
        email: `f09-a${i + 1}@f09.test`,
        state: 'active',
        health: 'ok',
        daily_quota: 100,
        max_concurrency: 2,
      });
      expect(created.status === 201, `akun f09-a${i + 1}: ${created.status} ${created.raw.slice(0, 200)}`);
      f9.ids.push(created.body.account.id);
    }
    f9Reset();
    await f9ResetCircuit();
    f9.settingsBefore = allSql("SELECT key, value FROM settings WHERE key IN ('router_enabled','maintenance') ORDER BY key");
    runSql("UPDATE settings SET value = '1' WHERE key = 'router_enabled'");
    runSql("UPDATE settings SET value = '0' WHERE key = 'maintenance'");
    const api = await f9CircuitApi();
    expect(api.res.body.count >= 1 && api.row && api.row.state === 'closed' && api.row.fails === 0 && api.row.opened_at === null,
      `circuits awal: ${api.res.raw.slice(0, 200)}`);
    return `provider=${F9_PROVIDER} alias=${F9_ALIAS} accounts=${f9.ids.join(',')} circuits_count=${api.res.body.count} state=${api.row.state}`;
  });

  await check('F9 circuit: 5 gagal (500) dalam 60 detik -> open, fails++, opened_at, event circuit.fail/open, alert warn', async () => {
    f9Reset();
    runSql('DELETE FROM alerts WHERE ref = ?', [F9_PROVIDER]);
    runSql('DELETE FROM events WHERE ref = ?', [F9_PROVIDER]);
    await f9ResetCircuit();
    runSql("UPDATE circuits SET fails = 0 WHERE provider_slug = ?", [F9_PROVIDER]);
    runSql('DELETE FROM events WHERE ref = ?', [F9_PROVIDER]);
    f9SetToken(0, 'code:500');
    f9SetToken(1, 'code:500');
    await f9ResetStats();
    const r1 = await f9Chat(f9Body());
    expect(r1.status === 502 && r1.body?.code === 'ALL_FAILED', `request1: ${r1.status} ${r1.raw.slice(0, 200)}`);
    const r2 = await f9Chat(f9Body());
    expect(r2.status === 502 && r2.body?.code === 'ALL_FAILED', `request2: ${r2.status} ${r2.raw.slice(0, 200)}`);
    let row = f9CircuitRow();
    expect(row.state === 'closed' && row.fails === 4, `setelah 4 gagal: ${JSON.stringify(row)}`);
    const r3 = await f9Chat(f9Body());
    expect(r3.status === 503 && r3.body?.code === 'NO_ACCOUNT' && r3.body?.detail?.reason === 'circuit_open',
      `request3: ${r3.status} ${r3.raw.slice(0, 200)}`);
    row = f9CircuitRow();
    expect(row.state === 'open' && row.fails >= 5 && typeof row.opened_at === 'string', `setelah 5 gagal: ${JSON.stringify(row)}`);
    const failEvents = f9EventCount('circuit.fail', F9_PROVIDER);
    const openEvents = f9EventCount('circuit.open', F9_PROVIDER);
    const alerts = allSql("SELECT kind, severity, ref FROM alerts WHERE ref = ? AND kind = 'circuit.open'", [F9_PROVIDER]);
    const reqs = f9Requests();
    expect(failEvents >= 5, `event circuit.fail: ${failEvents}`);
    expect(openEvents === 1, `event circuit.open harus 1: ${openEvents}`);
    expect(alerts.length === 1 && alerts[0].severity === 'warn', `alert circuit.open: ${JSON.stringify(alerts)}`);
    expect(reqs.length === 5 && reqs.every((r) => r.status === 500), `requests rows: ${JSON.stringify(reqs)}`);
    const api = await f9CircuitApi();
    expect(api.row && api.row.state === 'open' && api.row.fails === row.fails && api.row.opened_at === row.opened_at,
      `GET /api/circuits: ${api.res.raw.slice(0, 240)}`);
    return `r1=${r1.status} r2=${r2.status} r3=${r3.status}/${r3.body.detail.reason} state=${row.state} fails=${row.fails} opened_at=${row.opened_at} fail_events=${failEvents} open_events=${openEvents} alert=${alerts[0].severity} req_rows=${reqs.length}`;
  });

  await check('F9 circuit open: provider hilang dari kandidat -> 503 NO_ACCOUNT, tanpa panggilan upstream', async () => {
    await f9ResetStats();
    const reqsBefore = f9Requests().length;
    const res = await f9Chat(f9Body());
    const stats = await f9Stats();
    const reqsAfter = f9Requests().length;
    expect(res.status === 503 && res.body?.code === 'NO_ACCOUNT' && res.body?.detail?.reason === 'circuit_open',
      `saat open: ${res.status} ${res.raw.slice(0, 200)}`);
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 30, `Retry-After: ${res.headers.get('retry-after')}`);
    expect(stats.upstream_calls === 0, `upstream_calls harus 0: ${stats.upstream_calls}`);
    expect(reqsAfter === reqsBefore, `requests bertambah: ${reqsBefore} -> ${reqsAfter}`);
    return `status=${res.status} code=${res.body.code} reason=${res.body.detail.reason} retry_after=${retryAfter} upstream_calls=${stats.upstream_calls} req_rows=${reqsAfter}`;
  });

  await check('F9 half_open: setelah 30 detik 1 probe diizinkan; sukses -> closed, fails=0, event circuit.close', async () => {
    f9Reset();
    f9SetHealth(1, 'unknown');
    f9SetToken(0, 'code:200;delay=800');
    runSql("UPDATE circuits SET state = 'open', opened_at = datetime('now', '-31 seconds'), probe_at = NULL WHERE provider_slug = ?", [F9_PROVIDER]);
    await f9ResetStats();
    const pending = f9Chat(f9Body());
    await sleep(250);
    const during = f9CircuitRow();
    expect(during.state === 'half_open', `saat probe: ${JSON.stringify(during)}`);
    const second = await f9Chat(f9Body());
    expect(second.status === 503 && second.body?.code === 'NO_ACCOUNT' && second.body?.detail?.reason === 'circuit_open',
      `probe kedua saat half_open: ${second.status} ${second.raw.slice(0, 200)}`);
    const res = await pending;
    expect(res.status === 200 && res.headers.get('x-router-attempts') === '1', `probe sukses: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = f9CircuitRow();
    const stats = await f9Stats();
    expect(row.state === 'closed' && row.fails === 0 && row.opened_at === null, `setelah sukses: ${JSON.stringify(row)}`);
    expect(f9EventCount('circuit.close', F9_PROVIDER) === 1, `event circuit.close: ${f9EventCount('circuit.close', F9_PROVIDER)}`);
    expect(stats.upstream_calls === 1, `upstream_calls harus 1 (probe kedua ditolak): ${stats.upstream_calls}`);
    f9SetToken(0, 'code:200');
    return `during=${during.state} second=${second.status}/${second.body.detail.reason} probe=${res.status} state=${row.state} fails=${row.fails} close_events=1 upstream_calls=${stats.upstream_calls}`;
  });

  await check('F9 half_open gagal -> open lagi, opened_at diperbarui, event circuit.open bertambah', async () => {
    f9Reset();
    f9SetHealth(1, 'unknown');
    f9SetToken(0, 'code:500');
    await f9ResetCircuit();
    runSql("UPDATE circuits SET state = 'open', opened_at = datetime('now', '-31 seconds'), probe_at = NULL WHERE provider_slug = ?", [F9_PROVIDER]);
    const before = f9CircuitRow();
    const openBefore = f9EventCount('circuit.open', F9_PROVIDER);
    const res = await f9Chat(f9Body());
    const row = f9CircuitRow();
    expect(res.status === 503 && res.body?.code === 'NO_ACCOUNT' && res.body?.detail?.reason === 'circuit_open',
      `probe gagal: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(row.state === 'open' && typeof row.opened_at === 'string' && row.opened_at !== before.opened_at,
      `opened_at harus baru: before=${before.opened_at} after=${row.opened_at}`);
    expect(f9EventCount('circuit.open', F9_PROVIDER) === openBefore + 1, `event circuit.open: ${openBefore} -> ${f9EventCount('circuit.open', F9_PROVIDER)}`);
    f9SetToken(0, 'code:200');
    return `status=${res.status} code=${res.body.code} state=${row.state} opened_before=${before.opened_at} opened_after=${row.opened_at} open_events=${openBefore + 1}`;
  });

  await check('F9 manual reset POST /api/circuits/:slug/reset -> closed, fails=0, event circuit.reset, chat jalan lagi', async () => {
    f9Reset();
    const resetEventsBefore = f9EventCount('circuit.reset', F9_PROVIDER);
    const res = await f9ResetCircuit();
    const row = f9CircuitRow();
    expect(row.state === 'closed' && row.fails === 0 && row.opened_at === null, `setelah reset: ${JSON.stringify(row)}`);
    expect(f9EventCount('circuit.reset', F9_PROVIDER) === resetEventsBefore + 1, `event circuit.reset: ${f9EventCount('circuit.reset', F9_PROVIDER)}`);
    expect(res.body.circuit.state === 'closed' && res.body.circuit.fails === 0 && res.body.circuit.opened_at === null,
      `respons reset: ${res.raw.slice(0, 200)}`);
    const chat = await f9Chat(f9Body());
    expect(chat.status === 200, `chat setelah reset: ${chat.status} ${chat.raw.slice(0, 200)}`);
    return `state=${row.state} fails=${row.fails} opened_at=${row.opened_at} reset_events=${resetEventsBefore + 1} chat=${chat.status}`;
  });

  await check('F9 circuit tidak dihitung untuk 401/429/4xx (429->401 refresh 500, lalu 400)', async () => {
    f9Reset();
    await f9ResetCircuit();
    runSql('DELETE FROM events WHERE ref = ?', [F9_PROVIDER]);
    f9SetToken(0, 'code:429');
    f9SetToken(1, 'code:401');
    await f9SetRefresh(`${F6_MOCK_BASE}/refresh?code=500`);
    const r1 = await f9Chat(f9Body());
    let row = f9CircuitRow();
    expect(r1.status === 502 && r1.body?.code === 'ALL_FAILED', `429+401: ${r1.status} ${r1.raw.slice(0, 200)}`);
    expect(row.state === 'closed' && row.fails === 0 && f9EventCount('circuit.fail', F9_PROVIDER) === 0,
      `circuit setelah 429/401: ${JSON.stringify(row)} fail_events=${f9EventCount('circuit.fail', F9_PROVIDER)}`);
    await f9SetRefresh(`${F6_MOCK_BASE}/refresh?code=200&token=mock-refreshed-token`);
    f9Reset();
    await f9ResetCircuit();
    runSql('DELETE FROM events WHERE ref = ?', [F9_PROVIDER]);
    f9SetToken(0, 'code:400');
    const r2 = await f9Chat(f9Body());
    row = f9CircuitRow();
    expect(r2.status === 400 && row.state === 'closed' && row.fails === 0 && f9EventCount('circuit.fail', F9_PROVIDER) === 0,
      `circuit setelah 400: ${r2.status} ${JSON.stringify(row)}`);
    f9SetToken(0, 'code:200');
    return `r1=${r1.status} fails_after_429_401=${0} r2=${r2.status} state=${row.state} fails=${row.fails} fail_events=0`;
  });

  await check('F9 cache: 2 request identik + x-cache:on -> hit kedua, x-cache: hit, upstream_calls=1, used_today tetap', async () => {
    f9Reset();
    await f9ResetCircuit();
    f9SetHealth(1, 'unknown');
    f9Ttl(60);
    f9ClearCacheRows();
    await f9ResetStats();
    const r1 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const afterFirst = await f9Stats();
    const r2 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const afterSecond = await f9Stats();
    const a1 = f9AccountRow(0);
    const cache = f9CacheRows();
    const reqs = f9Requests();
    expect(r1.status === 200 && r1.headers.get('x-cache') === null, `miss pertama: ${r1.status} x-cache=${r1.headers.get('x-cache')}`);
    expect(r2.status === 200 && r2.headers.get('x-cache') === 'hit', `hit kedua: ${r2.status} x-cache=${r2.headers.get('x-cache')} ${r2.raw.slice(0, 200)}`);
    expect(r2.raw === r1.raw, 'body hit harus sama dengan body tersimpan');
    expect(afterFirst.upstream_calls === 1 && afterSecond.upstream_calls === 1, `upstream_calls: ${afterFirst.upstream_calls} -> ${afterSecond.upstream_calls}`);
    expect(a1.used_today === 1 && a1.used_total === 1, `used_today tidak boleh naik saat hit: ${JSON.stringify(a1)}`);
    expect(cache.length === 1 && cache[0].hits === 1, `cache rows: ${JSON.stringify(cache)}`);
    expect(reqs.length === 1, `requests rows: ${reqs.length}`);
    expect(f9EventCount('cache.hit', F9_ALIAS) === 1, `event cache.hit: ${f9EventCount('cache.hit', F9_ALIAS)}`);
    return `miss=${r1.status} hit=${r2.status} x_cache=${r2.headers.get('x-cache')} upstream_calls=${afterSecond.upstream_calls} used_today=${a1.used_today} hits=${cache[0].hits} cache_events=1`;
  });

  await check('F9 cache key: temperature berbeda -> miss (key berbeda)', async () => {
    await f9ResetStats();
    const r = await f9Chat(f9Body({ temperature: 0.5 }), { 'x-cache': 'on' });
    const stats = await f9Stats();
    const cache = f9CacheRows();
    expect(r.status === 200 && r.headers.get('x-cache') === null && stats.upstream_calls === 1 && cache.length === 2,
      `temperature beda: ${r.status} upstream=${stats.upstream_calls} cache=${cache.length}`);
    return `status=${r.status} x_cache=${r.headers.get('x-cache') ?? 'none'} upstream_calls=${stats.upstream_calls} cache_rows=${cache.length}`;
  });

  await check('F9 cache TTL habis -> miss lagi (upstream dipanggil, baris ditulis ulang)', async () => {
    runSql("UPDATE cache SET expires_at = datetime('now', '-1 seconds') WHERE provider_slug = ?", [F9_PROVIDER]);
    await f9ResetStats();
    const r = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const stats = await f9Stats();
    const live = f9LiveCache();
    expect(r.status === 200 && r.headers.get('x-cache') === null && stats.upstream_calls === 1 && live === 1,
      `TTL habis: ${r.status} x-cache=${r.headers.get('x-cache')} upstream=${stats.upstream_calls} live=${live}`);
    return `status=${r.status} x_cache=${r.headers.get('x-cache') ?? 'none'} upstream_calls=${stats.upstream_calls} live_rows=${live}`;
  });

  await check('F9 cache_ttl=0 -> tidak cache walau x-cache:on', async () => {
    f9Ttl(0);
    f9ClearCacheRows();
    await f9ResetStats();
    const r1 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const r2 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const stats = await f9Stats();
    expect(r1.status === 200 && r2.status === 200 && r2.headers.get('x-cache') === null, `cache_ttl=0: ${r1.status}/${r2.status} x-cache=${r2.headers.get('x-cache')}`);
    expect(stats.upstream_calls === 2 && f9CacheRows().length === 0, `cache_ttl=0 upstream=${stats.upstream_calls} rows=${f9CacheRows().length}`);
    return `status=${r1.status}/${r2.status} x_cache=${r2.headers.get('x-cache') ?? 'none'} upstream_calls=${stats.upstream_calls} cache_rows=0`;
  });

  await check('F9 tanpa header x-cache -> tidak cache', async () => {
    f9Ttl(60);
    f9ClearCacheRows();
    await f9ResetStats();
    const r1 = await f9Chat(f9Body());
    const r2 = await f9Chat(f9Body());
    const stats = await f9Stats();
    expect(r1.status === 200 && r2.status === 200 && r2.headers.get('x-cache') === null && stats.upstream_calls === 2 && f9CacheRows().length === 0,
      `tanpa x-cache: ${r1.status}/${r2.status} upstream=${stats.upstream_calls} rows=${f9CacheRows().length}`);
    return `status=${r1.status}/${r2.status} x_cache=${r2.headers.get('x-cache') ?? 'none'} upstream_calls=${stats.upstream_calls} cache_rows=0`;
  });

  await check('F9 stream=true -> tidak cache walau x-cache:on', async () => {
    f9Ttl(60);
    f9ClearCacheRows();
    await f9ResetStats();
    const r = await f9Chat(f9Body({ stream: true }), { 'x-cache': 'on' });
    const stats = await f9Stats();
    const events = (r.raw.match(/^data: /gm) ?? []).length;
    expect(r.status === 200 && events === 6 && r.headers.get('x-cache') === null, `stream: ${r.status} events=${events} x-cache=${r.headers.get('x-cache')}`);
    expect(stats.upstream_calls === 1 && f9CacheRows().length === 0, `stream upstream=${stats.upstream_calls} rows=${f9CacheRows().length}`);
    return `status=${r.status} sse_events=${events} x_cache=${r.headers.get('x-cache') ?? 'none'} upstream_calls=${stats.upstream_calls} cache_rows=0`;
  });

  await check('F9 500 tidak disimpan ke cache', async () => {
    f9Reset();
    await f9ResetCircuit();
    f9SetHealth(1, 'unknown');
    f9Ttl(60);
    f9ClearCacheRows();
    f9SetToken(0, 'code:500');
    await f9ResetStats();
    const r = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const stats = await f9Stats();
    expect(r.status === 502 && r.body?.code === 'ALL_FAILED', `500: ${r.status} ${r.raw.slice(0, 200)}`);
    expect(f9CacheRows().length === 0 && stats.upstream_calls === 1, `500 tersimpan? rows=${f9CacheRows().length} upstream=${stats.upstream_calls}`);
    f9SetToken(0, 'code:200');
    await f9ResetCircuit();
    return `status=${r.status} upstream_calls=${stats.upstream_calls} cache_rows=0`;
  });

  await check('F9 x-cache: refresh -> lewati baca (ke upstream), tetap tulis; hit berikutnya kena', async () => {
    f9Reset();
    await f9ResetCircuit();
    f9SetHealth(1, 'unknown');
    f9Ttl(60);
    f9ClearCacheRows();
    await f9ResetStats();
    const r1 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const r2 = await f9Chat(f9Body(), { 'x-cache': 'refresh' });
    const s2 = await f9Stats();
    const r3 = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const s3 = await f9Stats();
    const a1 = f9AccountRow(0);
    expect(r1.status === 200 && r1.headers.get('x-cache') === null, `awal: ${r1.status}`);
    expect(r2.status === 200 && r2.headers.get('x-cache') === null && s2.upstream_calls === 2, `refresh: ${r2.status} x-cache=${r2.headers.get('x-cache')} upstream=${s2.upstream_calls}`);
    expect(f9CacheRows().length === 1 && f9LiveCache() === 1, `tulis ulang: rows=${f9CacheRows().length}`);
    expect(r3.status === 200 && r3.headers.get('x-cache') === 'hit' && s3.upstream_calls === 2, `hit sesudah refresh: ${r3.status} x-cache=${r3.headers.get('x-cache')} upstream=${s3.upstream_calls}`);
    expect(a1.used_today === 2, `used_today harus 2 (dua miss, satu hit): ${a1.used_today}`);
    return `refresh=${r2.status} x_cache_refresh=${r2.headers.get('x-cache') ?? 'none'} upstream_after_refresh=${s2.upstream_calls} hit_berikut=${r3.headers.get('x-cache')} upstream_final=${s3.upstream_calls} used_today=${a1.used_today}`;
  });

  await check('F9 body > 256 KB tidak disimpan ke cache', async () => {
    f9Reset();
    await f9ResetCircuit();
    f9SetHealth(1, 'unknown');
    f9Ttl(60);
    f9ClearCacheRows();
    await f9PatchAdapter({ 'x-mock-ua': F6_MOCK_UA, 'x-mock-pad': '270000' });
    await f9ResetStats();
    const r = await f9Chat(f9Body(), { 'x-cache': 'on' });
    const stats = await f9Stats();
    const bytes = new TextEncoder().encode(r.raw).byteLength;
    expect(r.status === 200 && bytes > 262144, `body besar: ${r.status} bytes=${bytes} ${r.raw.slice(0, 120)}`);
    expect(f9CacheRows().length === 0 && stats.upstream_calls === 1, `body besar tersimpan? rows=${f9CacheRows().length} upstream=${stats.upstream_calls}`);
    await f9PatchAdapter({ 'x-mock-ua': F6_MOCK_UA });
    return `status=${r.status} bytes=${bytes} upstream_calls=${stats.upstream_calls} cache_rows=0`;
  });

  await check('F9 DELETE /api/cache membersihkan semua; cron 0 * * * * hapus baris kedaluwarsa', async () => {
    f9Reset();
    await f9ResetCircuit();
    f9SetHealth(1, 'unknown');
    f9Ttl(60);
    f9ClearCacheRows();
    const warm = await f9Chat(f9Body(), { 'x-cache': 'on' });
    expect(warm.status === 200 && f9CacheRows().length === 1, `pemanasan cache: ${warm.status} rows=${f9CacheRows().length}`);
    const deleted = await deleteJson('/api/cache');
    expect(deleted.status === 200 && typeof deleted.body?.deleted === 'number' && deleted.body.deleted >= 1, `DELETE /api/cache: ${deleted.status} ${deleted.raw.slice(0, 200)}`);
    const rowsAfterDelete = allSql('SELECT COUNT(*) AS n FROM cache')[0].n;
    expect(rowsAfterDelete === 0 && f9CacheRows().length === 0, `baris cache masih ada setelah DELETE: ${rowsAfterDelete}`);
    // Dua baris buatan: satu live, satu kedaluwarsa; cron '0 * * * *' hanya menghapus yang kedaluwarsa.
    runSql(
      "INSERT INTO cache (key, provider_slug, body, status, expires_at, hits) VALUES (?, ?, ?, 200, datetime('now', '+1 hour'), 0)",
      ['f09-cron-live', F9_PROVIDER, '{"ok":true}'],
    );
    runSql(
      "INSERT INTO cache (key, provider_slug, body, status, expires_at, hits) VALUES (?, ?, ?, 200, datetime('now', '-10 seconds'), 0)",
      ['f09-cron-expired', F9_PROVIDER, '{"ok":true}'],
    );
    const cron = await runCron('0 * * * *');
    const liveExists = allSql("SELECT key FROM cache WHERE key IN ('f09-cron-live','f09-cron-expired') ORDER BY key");
    const cacheNow = allSql("SELECT COUNT(*) AS n FROM cache WHERE key IN ('f09-cron-live','f09-cron-expired')")[0].n;
    expect(cron.status === 200, `cron 0 * * * *: ${cron.status} ${cron.raw.slice(0, 200)}`);
    expect(liveExists.length === 1 && liveExists[0].key === 'f09-cron-live' && cacheNow === 1,
      `sisa setelah cron: ${JSON.stringify(liveExists)}`);
    runSql("DELETE FROM cache WHERE key IN ('f09-cron-live','f09-cron-expired')");
    // Pulihkan settings router ke nilai sebelum blok F9.
    for (const row of f9.settingsBefore) runSql('UPDATE settings SET value = ? WHERE key = ?', [row.value, row.key]);
    return `deleted=${deleted.body.deleted} rows_after_delete=${rowsAfterDelete} cron_status=${cron.status} sisa_cron=${liveExists.map((r) => r.key).join(',')} expired_dihapus=true settings_dipulihkan=true`;
  });

  await check('F6 GET /api/adapters memuat last_test_at & last_test_status; envelope error konsisten (error boolean, message string)', async () => {
    const list = await getJson('/api/adapters');
    expect(list.status === 200, `GET adapters ${list.status}: ${list.raw.slice(0, 200)}`);
    const found = list.body?.adapters?.find((a) => a.provider_slug === 'f06-mock');
    expect(found, `adapter f06-mock tidak ada di daftar: ${list.raw.slice(0, 240)}`);
    expect(found.enabled === true && found.last_test_status === 200 && typeof found.last_test_at === 'string', `adapter publik salah: ${JSON.stringify(found)}`);
    const samples = [
      ['NOT_FOUND', (await getJson('/api/tidak-ada')).body],
      ['UNAUTHORIZED', (await getJson('/api/adapters', { noKey: true })).body],
      ['VALIDATION', (await postJson('/api/adapters', { provider_slug: 'f06-mock', base_url: F6_MOCK_BASE, auth_style: 'bogus', timeout_ms: 5000 })).body],
      ['CONFLICT', (await postJson('/api/model_map', { alias: 'f06-mock/m1', provider_slug: 'f06-mock', upstream_model: 'mock-1', tier: 'cheap' })).body],
    ];
    for (const [code, body] of samples) {
      expect(body && typeof body.error === 'boolean' && body.error === true, `envelope ${code} error bukan boolean: ${JSON.stringify(body)}`);
      expect(typeof body.message === 'string' && body.message.length > 0, `envelope ${code} message bukan string: ${JSON.stringify(body)}`);
      expect(body.code === code, `kode envelope ${code} salah: ${JSON.stringify(body)}`);
    }
    return `last_test_status=${found.last_test_status} envelope=${samples.map(([c]) => c).join(',')}`;
  });

} catch (error) {
  results.push({ name: 'harness', ok: false, detail: error?.message ?? String(error) });
} finally {
  stopMock(mockChild);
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

  // ================= Fase 10 — rotasi kunci, error handling, body guard =================

  const F10_PROVIDER = 'f10-r';
  const F10_DOMAIN = 'f10.test';
  const f10 = { ids: [] };

  await check('F10 unit: timingSafeEqual 4 kasus (sama / beda 1 karakter di akhir / panjang beda / tanpa kebocoran posisi)', async () => {
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'unit-secure.mjs')], { encoding: 'utf8' });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    expect(r.status === 0, `unit-secure exit=${r.status}:\n${out}`);
    const passCount = (out.match(/^PASS \[unit\]/gm) || []).length;
    expect(passCount === 4, `jumlah kasus PASS=${passCount} (harus 4):\n${out}`);
    const summary = out.split('\n').find((l) => l.startsWith('unit:')) || '';
    return summary || '4 kasus PASS';
  });

  // F10 butuh server sendiri: server utama sudah dimatikan di finally (stopDev
  // di atas) supaya file sqlite bisa dibaca utk cek F2. Spawn ulang di sini dan
  // matikan lagi sebelum purgeFixtures. waitForHealth bisa throw, jadi dibungkus
  // try/catch agar report tetap tercetak walau server gagal start.
  try {
    child = startDev();
    await waitForHealth();
  } catch (error) {
    log.push(`[smoke] F10: server gagal start: ${error?.message ?? String(error)}\n`);
  }

  await check('F10 fixture: provider f10-r + 100 akun (key_version=1)', async () => {
    const dom = await postJson('/api/domains', { domain: F10_DOMAIN });
    expect(dom.status === 201 || dom.status === 409, `domain f10: ${dom.status} ${dom.raw.slice(0, 200)}`);
    const prov = await postJson('/api/providers', { slug: F10_PROVIDER, name: 'F10 Rotate' });
    expect(prov.status === 201 || prov.status === 409, `provider f10-r: ${prov.status} ${prov.raw.slice(0, 200)}`);
    for (let i = 1; i <= 100; i += 1) {
      const acc = await postJson('/api/accounts', {
        alias: `f10-${String(i).padStart(3, '0')}@${F10_DOMAIN}`,
        provider_slug: F10_PROVIDER,
        email: `f10-${String(i).padStart(3, '0')}@${F10_DOMAIN}`,
        with_password: true,
        with_totp: true,
      });
      expect(acc.status === 201, `akun f10 #${i}: ${acc.status} ${acc.raw.slice(0, 200)}`);
      f10.ids.push(acc.body.account.id);
    }
    const rows = allSql('SELECT id, key_version FROM accounts WHERE alias LIKE ?', ['f10-%']);
    expect(rows.length >= 100 && rows.every((r) => r.key_version === 1), `key_version awal: ${JSON.stringify(rows.slice(0, 3))}`);
    return `akun=${rows.length} key_version_semua=1`;
  });

  // Tulis baris VAULT_KEY/VAULT_KEYS di .dev.vars; kembalikan isi asli saat finally.
  function setDevVarsRing(assignment) {
    const devVarsPath = join(ROOT, '.dev.vars');
    const original = readFileSync(devVarsPath, 'utf8');
    let next;
    if (/^VAULT_KEYS=.*$/m.test(original)) {
      next = original.replace(/^VAULT_KEYS=.*$/m, assignment);
    } else if (/^VAULT_KEY=.*$/m.test(original)) {
      // Ganti VAULT_KEY tunggal dengan baris VAULT_KEYS (ring versi).
      next = original.replace(/^VAULT_KEY=.*$/m, assignment);
    } else {
      next = `${original.replace(/\s*$/, '')}\n${assignment}\n`;
    }
    writeFileSync(devVarsPath, next);
    return { devVarsPath, original };
  }
  // Tunggu port benar-benar dilepas supaya server baru tidak gagal bind
  // dan waitForHealth tidak kena "server zombie" dari run sebelumnya.
  async function waitForPortFree(timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await fetch(`${BASE}/api/health`);
      } catch {
        return true; // port sudah bebas
      }
      await sleep(300);
    }
    return false;
  }
  function restartWith(original, devVarsPath) {
    writeFileSync(devVarsPath, original);
    stopDev(child);
    return waitForPortFree().then(() => {
      child = startDev();
      return waitForHealth();
    });
  }
  // Restart lalu pastikan ring yang baru benar-benar termuat:
  // GET /api/vault/rotate (read-only) melaporkan versi target = versi tertinggi ring.
  async function restartAndProbe(expectedVersion) {
    stopDev(child);
    await waitForPortFree();
    child = startDev();
    await waitForHealth();
    await sleep(800);
    expect(child.exitCode === null, `server baru tidak berjalan (exit=${child.exitCode})`);
    const probe = await getJson('/api/vault/rotate');
    expect(probe.status === 200 && probe.body?.version === expectedVersion,
      `ring belum termuat (expected version=${expectedVersion}): ${probe.status} ${probe.raw.slice(0, 200)}`);
  }

  await check('F10 POST /api/vault/rotate -> migrasi bertahap 100 baris/panggilan sampai remaining=0', async () => {
    // Set VAULT_KEYS ring dengan versi 2 di .dev.vars (simulasi ring multi-versi).
    const ringJson = JSON.stringify({ '1': '00000000000000000000000000000000000000000000000000000000000000ff', '2': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const { devVarsPath, original } = setDevVarsRing(`VAULT_KEYS=${ringJson}`);
    try {
      // Restart + pastikan ring {1,2} benar-benar termuat di server baru.
      await restartAndProbe(2);

      // Bukti sebelum rotasi: password_ct akun #100 + plaintext hasil reveal.
      const beforeCt = allSql('SELECT password_ct FROM accounts WHERE id = ?', [f10.ids[99]])[0]?.password_ct;
      expect(typeof beforeCt === 'string' && beforeCt.length > 0, `password_ct sebelum rotate hilang: ${beforeCt}`);
      const revealBefore = await postJson(`/api/accounts/${f10.ids[99]}/reveal?field=password`, {});
      expect(revealBefore.status === 200 && typeof revealBefore.body.password === 'string',
        `reveal sebelum rotate: ${revealBefore.status} ${revealBefore.raw.slice(0, 200)}`);
      const plaintextBefore = revealBefore.body.password;

      // Rotasi bertahap: panggil berulang sampai remaining=0 (batch 100 baris/panggilan).
      // Jumlah akun di DB bisa > 100 (fixture fase lain), jadi butuh lebih dari satu panggilan.
      let last = null;
      let calls = 0;
      for (; calls < 6; calls += 1) {
        last = await postJson('/api/vault/rotate', {});
        expect(last.status === 200 && typeof last.body.remaining === 'number' && typeof last.body.version === 'number',
          `rotate call ${calls + 1}: ${last.status} ${last.raw.slice(0, 200)}`);
        if (last.body.remaining === 0) break;
      }
      expect(last.body.remaining === 0, `rotate tidak selesai dalam 6 panggilan: remaining=${last.body.remaining}`);
      expect(last.body.version === 2, `version target harus 2: ${last.body.version}`);
      const rows = allSql('SELECT id, key_version FROM accounts WHERE alias LIKE ?', ['f10-%']);
      expect(rows.length >= 100 && rows.every((r) => r.key_version === 2), `key_version setelah rotate: ${JSON.stringify(rows.slice(0, 3))}`);
      // Bukti sesudah rotasi: ciphertext berubah (rotasi nyata), reveal tetap plaintext yang sama.
      const afterCt = allSql('SELECT password_ct FROM accounts WHERE id = ?', [f10.ids[99]])[0]?.password_ct;
      expect(typeof afterCt === 'string' && afterCt.length > 0, `password_ct sesudah rotate hilang: ${afterCt}`);
      expect(beforeCt !== afterCt, `password_ct tidak berubah setelah rotate: ${beforeCt}`);
      const reveal = await postJson(`/api/accounts/${f10.ids[99]}/reveal?field=password`, {});
      expect(reveal.status === 200 && typeof reveal.body.password === 'string', `reveal setelah rotate: ${reveal.status} ${reveal.raw.slice(0, 200)}`);
      expect(reveal.body.password === plaintextBefore, `plaintext berubah setelah rotate: ${reveal.body.password} !== ${plaintextBefore}`);
      return `calls=${calls} remaining=0 version=2 rows_v2=${rows.length} ct_before=${beforeCt} ct_after=${afterCt} reveal_same=true`;
    } finally {
      // Pulihkan .dev.vars dan restart bahkan bila assertion gagal.
      await restartWith(original, devVarsPath);
    }
  });

  await check('F10 rollback: hapus kunci versi 2 dari ring -> 503 KEY_MISSING; baris versi 1 tetap terbaca', async () => {
    // Ring hanya versi 1 (versi 2 dihapus dari ring = rollback di tengah rotasi).
    const ringJson = JSON.stringify({ '1': '00000000000000000000000000000000000000000000000000000000000000ff' });
    const { devVarsPath, original } = setDevVarsRing(`VAULT_KEYS=${ringJson}`);
    try {
      // Restart + pastikan ring hanya {1} (versi 2 hilang).
      await restartAndProbe(1);

      // Simulasikan rotasi sedang berjalan: target versi 2 tapi ring hanya punya v1.
      // rotate_progress ditulis langsung supaya rotate menarget v2 yang hilang -> KEY_MISSING.
      runSql('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['rotate_progress', JSON.stringify({ version: 2, before: 50 })]);

      const rot = await postJson('/api/vault/rotate', {});
      expect(rot.status === 503 && rot.body?.code === 'KEY_MISSING', `rotate rollback: ${rot.status} ${rot.raw.slice(0, 200)}`);

      // Akun baru di-seal dengan versi 1 (ring hanya v1) dan tetap terbaca.
      const acc = await postJson('/api/accounts', {
        alias: `f10-rollback@${F10_DOMAIN}`,
        provider_slug: F10_PROVIDER,
        email: `f10-rollback@${F10_DOMAIN}`,
        with_password: true,
      });
      expect(acc.status === 201, `akun rollback: ${acc.status} ${acc.raw.slice(0, 200)}`);
      const reveal = await postJson(`/api/accounts/${acc.body.account.id}/reveal?field=password`, {});
      expect(reveal.status === 200 && typeof reveal.body.password === 'string', `reveal baris v1: ${reveal.status} ${reveal.raw.slice(0, 200)}`);

      // Ring state saat rollback (apa adanya) + bukti setelah ring {1,2} dipulihkan
      // dan re-rotate: seluruh baris f10-* tetap versi 2.
      const ringAfter145 = ringJson;
      const rollbackAccountId = acc.body.account.id;
      runSql('DELETE FROM accounts WHERE id = ?', [rollbackAccountId]);
      const ringBoth = JSON.stringify({ '1': '00000000000000000000000000000000000000000000000000000000000000ff', '2': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      writeFileSync(devVarsPath, readFileSync(devVarsPath, 'utf8').replace(/^VAULT_KEYS=.*$/m, `VAULT_KEYS=${ringBoth}`));
      await restartAndProbe(2);
      const rerotate = await postJson('/api/vault/rotate', {});
      expect(rerotate.status === 200 && rerotate.body?.remaining === 0 && rerotate.body?.version === 2,
        `re-rotate: ${rerotate.status} ${rerotate.raw.slice(0, 200)}`);
      const rowsAfter = allSql('SELECT id, key_version FROM accounts WHERE alias LIKE ?', ['f10-%']);
      expect(rowsAfter.length >= 100 && rowsAfter.every((r) => r.key_version === 2),
        `key_version setelah re-rotate: ${JSON.stringify(rowsAfter.slice(0, 3))}`);
      return `rollback_key_missing=true v1_readable=true ring_after_145=${ringAfter145} rerotate_version=2 rows_v2_after_rerotate=${rowsAfter.length} all_v2=true`;
    } finally {
      await restartWith(original, devVarsPath);
      runSql('DELETE FROM accounts WHERE alias = ?', [`f10-rollback@${F10_DOMAIN}`]);
      runSql("DELETE FROM settings WHERE key = 'rotate_progress'");
    }
  });

  await check('F10 POST /api/keys/rotate-router -> kunci baru; kunci lama 200 sebelum 24h; setelah back-date -> 401', async () => {
    const oldKey = ROUTER_KEY;
    const rot = await postJson('/api/keys/rotate-router', {});
    expect(rot.status === 200 && typeof rot.body.router_key === 'string', `rotate-router: ${rot.status} ${rot.raw.slice(0, 200)}`);
    const newKey = rot.body.router_key;
    expect(newKey !== oldKey, `kunci baru sama dengan lama: ${newKey}`);
    // Kunci baru works: /v1/models dengan ROUTER_KEY wajib 200 (bukan sekadar != 401).
    const healthNew = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${newKey}` },
    });
    expect(healthNew.status === 200, `kunci baru harus 200: ${healthNew.status}`);
    // Kunci lama masih valid (24h grace) -> 200.
    const healthOld = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${oldKey}` },
    });
    expect(healthOld.status === 200, `kunci lama harus 200 dalam grace: ${healthOld.status}`);
    // Back-date expiration ke masa lalu -> kunci lama 401.
    runSql("UPDATE settings SET value = datetime('now', '-1 second') WHERE key = 'router_key_prev_expires'");
    const healthExpired = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: `Bearer ${oldKey}` },
    });
    expect(healthExpired.status === 401, `kunci lama setelah expired: ${healthExpired.status}`);
    // Pulihkan ROUTER_KEY di settings supaya test lain tidak terpengaruh.
    runSql("DELETE FROM settings WHERE key IN ('router_key', 'router_key_prev', 'router_key_prev_expires')");
    return `new_key=200 old_key_grace=200 old_key_expired=401 advanced_setting=settings.router_key_prev_expires`;
  });

  await check('F10 forced throw -> 500 INTERNAL tanpa stack/nama internal', async () => {
    const res = await postJson('/api/internal/probe-500', {});
    expect(res.status === 500 && res.body?.code === 'INTERNAL' && res.body?.message === 'internal error',
      `probe-500: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(!res.raw.includes('InternalSecretError') && !res.raw.includes('admin.ts'), `bocoran internal: ${res.raw.slice(0, 200)}`);
    return `status=${res.status} code=${res.body.code} message=${res.body.message}`;
  });

  await check('F10 chunked body tanpa Content-Length 2 MB -> 413 (satu percobaan, sisa stream dihabiskan)', async () => {
    // Body sebagai ReadableStream -> undici memakai Transfer-Encoding: chunked
    // (tanpa Content-Length). Guard membaca bertahap, menandai kelebihan 1 MB,
    // lalu menghabiskan sisa stream sampai `done` sebelum mengirim 413.
    // Fase 24 (akar masalah [148]): stream yang dihabiskan sebelum release
    // membuat respons 413 terkirim utuh dalam SATU percobaan (tanpa retry dan
    // tanpa "terminated").
    let res = null;
    let raw = '';
    try {
      res = await fetch(`${BASE}/api/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024));
            controller.enqueue(new Uint8Array(1024 * 1024));
            controller.close();
          },
        }),
        duplex: 'half',
      });
      raw = await res.text();
    } catch (error) {
      throw new Error(`chunked 2MB terminated: ${error instanceof Error ? error.message : String(error)}`);
    }
    expect(res.status === 413, `chunked 2MB: ${res.status} ${raw.slice(0, 200)}`);
    const body = parseJson(raw);
    expect(body?.code === 'PAYLOAD_TOO_LARGE', `code: ${raw.slice(0, 200)}`);
    return `status=${res.status} code=${body?.code} retried=false`;
  });

  await check('F10 grep: tidak ada nilai kunci asli di wrangler.jsonc atau src/', async () => {
    const wranglerText = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');
    const leaked = [];
    if (wranglerText.includes(API_KEY)) leaked.push('API_KEY di wrangler.jsonc');
    if (wranglerText.includes(ROUTER_KEY)) leaked.push('ROUTER_KEY di wrangler.jsonc');
    // Cek src/ tidak hardcode nilai kunci (kecuali .dev.vars.example).
    const srcFiles = ['src/index.ts', 'src/env.ts', 'src/lib/secure.ts', 'src/modules/router-key.ts'];
    for (const file of srcFiles) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      if (text.includes(API_KEY) || text.includes(ROUTER_KEY)) leaked.push(`${file} mengandung nilai kunci`);
    }
    expect(leaked.length === 0, `bocoran: ${leaked.join('; ')}`);
    return `wrangler_jsonc_bersih=true src_bersih=true`;
  });

  // ================= Fase 11 — M14 client key & pagar =================

  mockChild = startMock();
  await waitForMock();

  const F11_PROVIDER = 'f11-r';
  const F11_CAP_PROVIDER = 'f11-cap';
  const F11_ALIAS_1 = 'f11-r/m1';
  const F11_ALIAS_2 = 'f11-r/m2';
  const F11_CAP_ALIAS = 'f11-cap/m1';
  const f11 = {};
  const f11Chat = async (payload, key) => {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw), headers: res.headers };
  };
  const f11Body = (model) => ({ model, messages: [{ role: 'user', content: 'halo f11' }] });
  const f11CreateKey = async (payload) => {
    const res = await postJson('/api/client_keys', payload);
    expect(res.status === 201, `POST client_keys: ${res.status} ${res.raw.slice(0, 240)}`);
    expect(typeof res.body?.key === 'string' && res.body.key.startsWith('af_'), `key bukan af_: ${res.raw.slice(0, 200)}`);
    return res.body.key;
  };
  const f11SetupProvider = async (slug, aliases) => {
    const prov = await postJson('/api/providers', { slug, name: slug });
    expect(prov.status === 201 || prov.status === 409, `provider ${slug}: ${prov.status} ${prov.raw.slice(0, 200)}`);
    await enableMockAdapter(slug);
    for (const alias of aliases) {
      const map = await postJson('/api/model_map', {
        alias,
        provider_slug: slug,
        upstream_model: 'mock-1',
        tier: 'cheap',
        cache_ttl: 0,
      });
      expect(map.status === 201 || map.status === 409, `model_map ${alias}: ${map.status} ${map.raw.slice(0, 200)}`);
    }
    const acc = await postJson('/api/accounts', {
      alias: `${slug}-a1@f11.test`,
      provider_slug: slug,
      email: `${slug}-a1@f11.test`,
      state: 'active',
      health: 'ok',
      daily_quota: 100,
      max_concurrency: 2,
    });
    expect(acc.status === 201, `akun ${slug}: ${acc.status} ${acc.raw.slice(0, 200)}`);
    const id = acc.body.account.id;
    runSql(
      "UPDATE accounts SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 2, access_token = 'f11-token', refresh_token = 'f11-ref', used_today = 0, used_total = 0, fail_count = 0, inflight = 0, cooldown_until = NULL WHERE id = ?",
      [id],
    );
    runSql("UPDATE settings SET value = '1' WHERE key = 'router_enabled'");
    runSql("UPDATE settings SET value = '0' WHERE key = 'maintenance'");
    return id;
  };

  await check('F11 fixture: provider f11-r (2 alias) + f11-cap, adapter mock, akun aktif', async () => {
    f11.account = await f11SetupProvider(F11_PROVIDER, [F11_ALIAS_1, F11_ALIAS_2]);
    f11.capAccount = await f11SetupProvider(F11_CAP_PROVIDER, [F11_CAP_ALIAS]);
    return `aliases=${F11_ALIAS_1},${F11_ALIAS_2},${F11_CAP_ALIAS}`;
  });

  await check('F11 POST /api/client_keys validation: scopes kosong/bogus, alias tak dikenal, daily_cap 0/100001 -> 422', async () => {
    const cases = [
      [{ label: 'x', scopes: [], model_allow: ['*'], daily_cap: 5 }, 'scopes'],
      [{ label: 'x', scopes: ['bogus'], model_allow: ['*'], daily_cap: 5 }, 'scopes'],
      [{ label: 'x', scopes: ['chat'], model_allow: ['f11-r/tidak-ada'], daily_cap: 5 }, 'model_allow'],
      [{ label: 'x', scopes: ['chat'], model_allow: ['*'], daily_cap: 0 }, 'daily_cap'],
      [{ label: 'x', scopes: ['chat'], model_allow: ['*'], daily_cap: 100001 }, 'daily_cap'],
    ];
    const got = [];
    for (const [payload, field] of cases) {
      const res = await postJson('/api/client_keys', payload);
      expect(
        res.status === 422 && res.body?.code === 'VALIDATION' && res.body?.detail?.field === field,
        `validasi ${field}: ${res.status} ${res.raw.slice(0, 200)}`,
      );
      got.push(field);
    }
    return `422_fields=${got.join(',')}`;
  });

  await check('F11 POST /api/client_keys -> 201 key sekali (af_ + base32 32 byte), key_masked 6 akhir, GET tanpa bocor', async () => {
    const res = await postJson('/api/client_keys', {
      label: 'f11-full',
      scopes: ['chat', 'models'],
      model_allow: ['*'],
      daily_cap: 5,
    });
    expect(res.status === 201, `POST client_keys: ${res.status} ${res.raw.slice(0, 240)}`);
    f11.full = res.body.key;
    expect(/^af_[A-Z2-7]{52}$/.test(f11.full), `format key salah: ${f11.full}`);
    const ck = res.body.client_key;
    expect(ck?.key_masked === `af_...${f11.full.slice(-6)}`, `mask salah: ${ck?.key_masked}`);
    expect(
      ck?.revoked === false && Array.isArray(ck?.scopes) && ck.scopes.includes('chat') && ck.scopes.includes('models'),
      `public client_key salah: ${JSON.stringify(ck)}`,
    );
    const list = await getJson('/api/client_keys');
    expect(list.status === 200 && Array.isArray(list.body?.client_keys), `list: ${list.status} ${list.raw.slice(0, 200)}`);
    const item = list.body.client_keys.find((k) => k.label === 'f11-full');
    expect(item && item.key_masked === ck.key_masked && !('key' in item), `item list salah: ${JSON.stringify(item)}`);
    expect(!list.raw.includes(f11.full), `nilai penuh bocor di GET: ${list.raw.slice(0, 300)}`);
    return `key_prefix=af_ len=${f11.full.length} masked=${ck.key_masked} list_no_full=true`;
  });

  await check('F11 path separation: client key di /api/* 401; API_KEY di /v1/* 401; scope models/chat ditegakkan (403)', async () => {
    f11.modelsOnly = await f11CreateKey({ label: 'f11-models', scopes: ['models'], model_allow: ['*'], daily_cap: 10 });
    f11.chatOnly = await f11CreateKey({ label: 'f11-chatonly', scopes: ['chat'], model_allow: ['*'], daily_cap: 10 });
    const apiWithClient = await fetch(`${BASE}/api/accounts`, { headers: { authorization: `Bearer ${f11.full}` } });
    expect(apiWithClient.status === 401, `client key di /api: ${apiWithClient.status}`);
    const v1WithApi = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${API_KEY}` } });
    expect(v1WithApi.status === 401, `API_KEY di /v1/models: ${v1WithApi.status}`);
    const chatWithApi = await f11Chat(f11Body(F11_ALIAS_1), API_KEY);
    expect(chatWithApi.status === 401, `API_KEY di completions: ${chatWithApi.status}`);
    const listModels = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${f11.modelsOnly}` } });
    expect(listModels.status === 200, `client key models scope: ${listModels.status}`);
    const chatNoChat = await f11Chat(f11Body(F11_ALIAS_1), f11.modelsOnly);
    expect(
      chatNoChat.status === 403 && chatNoChat.body?.code === 'FORBIDDEN',
      `tanpa scope chat: ${chatNoChat.status} ${chatNoChat.raw.slice(0, 200)}`,
    );
    const modelsNoModels = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${f11.chatOnly}` } });
    expect(modelsNoModels.status === 403, `tanpa scope models: ${modelsNoModels.status}`);
    return `api_client=${apiWithClient.status} v1_apikey=${v1WithApi.status} completions_apikey=${chatWithApi.status} models_ok=${listModels.status} no_chat_scope=${chatNoChat.status} no_models_scope=${modelsNoModels.status}`;
  });

  await check('F11 key baru bisa dipakai chat completions -> 200 via mock upstream', async () => {
    const res = await f11Chat(f11Body(F11_ALIAS_1), f11.full);
    expect(res.status === 200, `chat full key: ${res.status} ${res.raw.slice(0, 240)}`);
    return `status=${res.status} provider=${res.headers.get('x-router-provider')}`;
  });

  await check('F11 token bucket daily_cap=2: req 1-2 200, req 3 429 BUDGET + Retry-After numerik; refill -> 200', async () => {
    const key = await f11CreateKey({ label: 'f11-budget', scopes: ['chat'], model_allow: ['*'], daily_cap: 2 });
    f11.budget = key;
    const r1 = await f11Chat(f11Body(F11_ALIAS_1), key);
    const r2 = await f11Chat(f11Body(F11_ALIAS_1), key);
    expect(r1.status === 200 && r2.status === 200, `req 1-2: ${r1.status}/${r2.status} ${r1.raw.slice(0, 160)} ${r2.raw.slice(0, 160)}`);
    const r3 = await f11Chat(f11Body(F11_ALIAS_1), key);
    const retry = r3.headers.get('retry-after');
    expect(r3.status === 429 && r3.body?.code === 'BUDGET', `req 3: ${r3.status} ${r3.raw.slice(0, 200)}`);
    expect(retry !== null && /^\d+$/.test(retry) && Number(retry) > 0, `Retry-After harus detik numerik: ${retry}`);
    runSql("UPDATE client_keys SET refilled_at = datetime('now', '-1 day') WHERE key = ?", [key]);
    const r4 = await f11Chat(f11Body(F11_ALIAS_1), key);
    expect(r4.status === 200, `setelah refill: ${r4.status} ${r4.raw.slice(0, 200)}`);
    return `r1=${r1.status} r2=${r2.status} r3=${r3.status} code=${r3.body.code} retry_after=${retry} r4=${r4.status}`;
  });

  await check('F11 model_allow ["f11-r/m1"]: m1 200, m2 -> 403 FORBIDDEN reason=model_not_allowed', async () => {
    const key = await f11CreateKey({ label: 'f11-allow', scopes: ['chat'], model_allow: [F11_ALIAS_1], daily_cap: 10 });
    f11.allow = key;
    const ok = await f11Chat(f11Body(F11_ALIAS_1), key);
    expect(ok.status === 200, `m1 diizinkan: ${ok.status} ${ok.raw.slice(0, 200)}`);
    const denied = await f11Chat(f11Body(F11_ALIAS_2), key);
    expect(
      denied.status === 403 && denied.body?.code === 'FORBIDDEN' && denied.body?.detail?.reason === 'model_not_allowed',
      `m2 ditolak: ${denied.status} ${denied.raw.slice(0, 240)}`,
    );
    return `m1=${ok.status} m2=${denied.status} reason=${denied.body.detail.reason}`;
  });

  await check('F11 provider daily_cap: cap tercapai -> 503 NO_ACCOUNT reason=provider_cap', async () => {
    const patched = await patchJson(`/api/providers/${F11_CAP_PROVIDER}`, { daily_cap: 1 });
    expect(patched.status === 200, `patch daily_cap: ${patched.status} ${patched.raw.slice(0, 200)}`);
    const key = await f11CreateKey({ label: 'f11-cap', scopes: ['chat'], model_allow: [F11_CAP_ALIAS], daily_cap: 100 });
    f11.cap = key;
    const first = await f11Chat(f11Body(F11_CAP_ALIAS), key);
    expect(first.status === 200, `cap req 1: ${first.status} ${first.raw.slice(0, 200)}`);
    const second = await f11Chat(f11Body(F11_CAP_ALIAS), key);
    expect(
      second.status === 503 && second.body?.code === 'NO_ACCOUNT' && second.body?.detail?.reason === 'provider_cap',
      `cap req 2: ${second.status} ${second.raw.slice(0, 240)}`,
    );
    return `req1=${first.status} req2=${second.status} reason=${second.body.detail.reason}`;
  });

  await check('F11 ROUTER_KEY tetap kena providers.daily_cap -> 503 NO_ACCOUNT reason=provider_cap', async () => {
    // Provider f11-cap masih di cap (daily_cap=1, used_today=1) dari tes sebelumnya.
    const res = await f11Chat(f11Body(F11_CAP_ALIAS), ROUTER_KEY);
    expect(
      res.status === 503 && res.body?.code === 'NO_ACCOUNT' && res.body?.detail?.reason === 'provider_cap',
      `ROUTER_KEY di cap: ${res.status} ${res.raw.slice(0, 240)}`,
    );
    return `status=${res.status} code=${res.body.code} reason=${res.body.detail.reason}`;
  });

  await check('F11 GET /v1/models tidak memakai token bucket (tokens & used_today tetap, integer)', async () => {
    const key = await f11CreateKey({ label: 'f11-models-bucket', scopes: ['models'], model_allow: ['*'], daily_cap: 2 });
    const before = allSql("SELECT tokens, used_today, typeof(tokens) AS ttype, refilled_at FROM client_keys WHERE key = ?", [key])[0];
    expect(before && before.ttype === 'integer' && before.tokens === 2 && before.used_today === 0, `awal: ${JSON.stringify(before)}`);
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
      expect(res.status === 200, `GET /v1/models #${i + 1}: ${res.status}`);
    }
    const after = allSql("SELECT tokens, used_today, typeof(tokens) AS ttype, refilled_at FROM client_keys WHERE key = ?", [key])[0];
    expect(
      after &&
        after.tokens === before.tokens &&
        after.used_today === before.used_today &&
        after.ttype === 'integer' &&
        after.refilled_at === before.refilled_at,
      `berubah setelah /v1/models: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
    );
    return `before={tokens:${before.tokens},used_today:${before.used_today},type:${before.ttype}} after={tokens:${after.tokens},used_today:${after.used_today},type:${after.ttype}} refilled_at_sama=true`;
  });

  await check('F11 token bucket selalu integer (floor) tanpa drift pecahan', async () => {
    const key = await f11CreateKey({ label: 'f11-floor', scopes: ['chat'], model_allow: ['*'], daily_cap: 3 });
    // daily_cap=3 => rate 3/86400 per detik. 12 jam lalu => raw = 1.5 token.
    runSql("UPDATE client_keys SET tokens = 0, used_today = 0, refilled_at = datetime('now', '-12 hours') WHERE key = ?", [key]);
    const ok = await f11Chat(f11Body(F11_ALIAS_1), key);
    expect(ok.status === 200, `floor req 1: ${ok.status} ${ok.raw.slice(0, 200)}`);
    const row = allSql(
      "SELECT tokens, used_today, typeof(tokens) AS ttype, refilled_at, (julianday('now') - julianday(refilled_at)) * 86400 AS elapsed FROM client_keys WHERE key = ?",
      [key],
    )[0];
    expect(
      row && row.ttype === 'integer' && Number.isInteger(Number(row.tokens)) && Number(row.tokens) === 0 && row.used_today === 1,
      `setelah consume 1.5: ${JSON.stringify(row)}`,
    );
    // Sisa 0.5 token disimpan sebagai waktu mulai (refilled_at mundur ~14400 dtk), bukan pecahan.
    expect(row.elapsed > 14000 && row.elapsed < 15000, `refilled_at tidak membawa sisa 0.5 token: elapsed=${row.elapsed}`);

    // raw = 0.125 (<1) => 429 BUDGET; tokens tetap integer 0.
    runSql("UPDATE client_keys SET tokens = 0, used_today = 0, refilled_at = datetime('now', '-1 hour') WHERE key = ?", [key]);
    const denied = await f11Chat(f11Body(F11_ALIAS_1), key);
    const retry = denied.headers.get('retry-after');
    expect(denied.status === 429 && denied.body?.code === 'BUDGET', `floor req 2: ${denied.status} ${denied.raw.slice(0, 200)}`);
    expect(retry !== null && /^\d+$/.test(retry) && Number(retry) > 0, `Retry-After: ${retry}`);
    const row2 = allSql("SELECT tokens, used_today, typeof(tokens) AS ttype FROM client_keys WHERE key = ?", [key])[0];
    expect(
      row2 && row2.ttype === 'integer' && Number.isInteger(Number(row2.tokens)) && Number(row2.tokens) === 0 && row2.used_today === 0,
      `setelah 429: ${JSON.stringify(row2)}`,
    );
    return `consume1.5->tokens=${row.tokens}(type=${row.ttype}) elapsed_sisa=${Math.round(row.elapsed)} 429={tokens:${row2.tokens},type:${row2.ttype},retry:${retry}}`;
  });

  await check('F11 cron 0 0 * * * reset token ke min(daily_cap,5) + used_today=0', async () => {
    runSql('UPDATE client_keys SET tokens = 0, used_today = 7, refilled_at = ? WHERE key = ?', ['2026-01-01 00:00:00', f11.budget]);
    const cron = await runCron('0 0 * * *');
    expect(cron.status === 200, `cron 0 0: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const row = allSql('SELECT tokens, used_today FROM client_keys WHERE key = ?', [f11.budget])[0];
    expect(row && Number(row.tokens) === 2 && row.used_today === 0, `setelah cron: ${JSON.stringify(row)}`);
    const accRows = allSql('SELECT used_today FROM accounts WHERE provider_slug = ?', [F11_PROVIDER]);
    expect(accRows.every((r) => r.used_today === 0), `accounts used_today tidak reset: ${JSON.stringify(accRows)}`);
    return `tokens=${row.tokens} used_today=${row.used_today} accounts_reset=true`;
  });

  await check('F11 DELETE /api/client_keys/:key -> revoked=1, berlaku instan (401)', async () => {
    const del = await deleteJson(`/api/client_keys/${encodeURIComponent(f11.modelsOnly)}`);
    expect(
      del.status === 200 && del.body?.revoked === true && del.body?.client_key?.revoked === true,
      `DELETE: ${del.status} ${del.raw.slice(0, 200)}`,
    );
    const row = allSql('SELECT revoked FROM client_keys WHERE key = ?', [f11.modelsOnly])[0];
    expect(row && row.revoked === 1, `DB revoked: ${JSON.stringify(row)}`);
    const after = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${f11.modelsOnly}` } });
    expect(after.status === 401, `setelah revoke: ${after.status}`);
    return `delete=${del.status} revoked_db=${row.revoked} after=${after.status}`;
  });

  // ================= Fase 12 — M15 dashboard =================

  const F12_PROVIDER = 'f12-p';
  const F12_ALIAS = 'f12-p/m1';
  const f12 = {};

  const readSetCookies = (res) => {
    if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
    const raw = res.headers.get('set-cookie') || '';
    return raw.split(/,(?=\s*(?:af_session|af_csrf)=)/);
  };
  const f12Mutate = async (path, method, payload) => {
    const headers = { cookie: f12.cookieHeader, 'x-csrf': f12.csrf };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw) };
  };
  const f12Get = async (path) => {
    const res = await fetch(`${BASE}${path}`, { headers: { cookie: f12.sessionPair } });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw) };
  };
  const openSse = async (cookie) => {
    const controller = new AbortController();
    const res = await fetch(`${BASE}/api/stream`, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const st = {
      res,
      events: [],
      ended: false,
      error: null,
      controller,
      abort() {
        controller.abort();
      },
    };
    let buf = '';
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            const data = [];
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7).trim();
              else if (line.startsWith('data: ')) data.push(line.slice(6));
              else if (line.startsWith(':')) st.events.push({ event: '__comment', data: line.slice(1).trim() });
            }
            st.events.push({ event, data: data.join('\n') });
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) st.error = String(err);
      }
      st.ended = true;
    })();
    return st;
  };
  const waitSse = async (pred, timeoutMs = 8000, label = 'SSE') => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await sleep(50);
    }
    throw new Error(`timeout ${label}`);
  };

  await check('F12 POST /api/login: key salah -> 401; benar -> cookie sesi HttpOnly SameSite=Strict Secure 12 jam + cookie CSRF', async () => {
    const bad = await postJson('/api/login', { key: 'kunci-salah' }, { noKey: true });
    expect(bad.status === 401 && bad.body?.code === 'UNAUTHORIZED', `key salah: ${bad.status} ${bad.raw.slice(0, 200)}`);
    const res = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: API_KEY }),
    });
    const raw = await res.text();
    expect(res.status === 200, `login benar: ${res.status} ${raw.slice(0, 200)}`);
    const cookies = readSetCookies(res);
    const sessionSet = cookies.find((c) => c.startsWith('af_session='));
    const csrfSet = cookies.find((c) => c.startsWith('af_csrf='));
    expect(sessionSet && csrfSet, `Set-Cookie tidak lengkap: ${JSON.stringify(cookies)}`);
    expect(
      sessionSet.includes('HttpOnly') &&
        sessionSet.includes('SameSite=Strict') &&
        sessionSet.includes('Secure') &&
        sessionSet.includes('Max-Age=43200'),
      `atribut cookie sesi salah: ${sessionSet}`,
    );
    expect(!csrfSet.includes('HttpOnly') && csrfSet.includes('SameSite=Strict'), `cookie CSRF salah: ${csrfSet}`);
    f12.sessionPair = sessionSet.split(';')[0].trim();
    f12.csrfPair = csrfSet.split(';')[0].trim();
    f12.csrf = decodeURIComponent(f12.csrfPair.slice('af_csrf='.length));
    f12.cookieHeader = `${f12.sessionPair}; ${f12.csrfPair}`;
    const token = decodeURIComponent(f12.sessionPair.slice('af_session='.length));
    expect(/^\d+\.[0-9a-f]{64}$/.test(token), `format token sesi: ${token}`);
    return `salah=${bad.status} benar=${res.status} session_attrs=HttpOnly;SameSite=Strict;Secure;Max-Age=43200 csrf_httponly=false token=<ts>.<hmac64>`;
  });

  await check('F12 throttle login: 3 gagal cepat (<1000ms); attempt ke-4 gagal >=1000ms; attempt ke-5 sukses >=1000ms + cookie terpasang', async () => {
    const attempt = async (key) => {
      const t0 = Date.now();
      const res = await fetch(`${BASE}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
      });
      const raw = await res.text();
      return { status: res.status, raw, elapsed: Date.now() - t0, setCookie: res.headers.get('set-cookie') ?? '' };
    };
    const a1 = await attempt('kunci-salah-1');
    const a2 = await attempt('kunci-salah-2');
    const a3 = await attempt('kunci-salah-3');
    expect(a1.status === 401 && a2.status === 401 && a3.status === 401, `3 gagal: ${a1.status}/${a2.status}/${a3.status}`);
    expect(a1.elapsed < 1000 && a2.elapsed < 1000 && a3.elapsed < 1000, `attempt 1-3 harus tanpa delay: ${a1.elapsed}/${a2.elapsed}/${a3.elapsed}ms`);
    const a4 = await attempt('kunci-salah-4');
    expect(a4.status === 401 && a4.elapsed >= 1000, `attempt ke-4: ${a4.status} elapsed=${a4.elapsed}ms (harus >= 1000)`);
    const a5 = await attempt(API_KEY);
    expect(a5.status === 200 && a5.elapsed >= 1000, `attempt ke-5 sukses: ${a5.status} elapsed=${a5.elapsed}ms (harus >= 1000)`);
    expect(a5.setCookie.includes('af_session='), `cookie sesi tidak terpasang: ${a5.setCookie.slice(0, 120)}`);
    return `elapsed=${a1.elapsed}/${a2.elapsed}/${a3.elapsed}/${a4.elapsed}/${a5.elapsed}ms statuses=401,401,401,401,200`;
  });

  await check('F12 /monitor tanpa cookie -> 302 /login; dengan cookie -> 200 HTML; /login -> 200', async () => {
    const no = await fetch(`${BASE}/monitor`, { redirect: 'manual' });
    expect(no.status === 302 && no.headers.get('location') === '/login', `tanpa cookie: ${no.status} ${no.headers.get('location')}`);
    const login = await fetch(`${BASE}/login`);
    const loginHtml = await login.text();
    expect(login.status === 200 && loginHtml.includes('login-form'), `GET /login: ${login.status}`);
    const yes = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
    const html = await yes.text();
    expect(
      yes.status === 200 && html.includes('aliasfarm monitor') && html.includes("EventSource('/api/stream')"),
      `dengan cookie: ${yes.status} len=${html.length}`,
    );
    return `no_cookie=${no.status} location=${no.headers.get('location')} with_cookie=${yes.status} htmllen=${html.length} login=${login.status}`;
  });

  await check('F12 fixture: provider f12-p (2 akun: aktif+cooling), f12-mm, client key, 10 request + 2 failover terkendali', async () => {
    f11.account = await f11SetupProvider(F12_PROVIDER, [F12_ALIAS]);
    const activeRow = allSql("SELECT id FROM accounts WHERE provider_slug = ? AND state = 'active' AND alias LIKE ?", [
      F12_PROVIDER,
      'f12-p-a1%',
    ])[0];
    expect(activeRow, 'akun aktif f12-p tidak ada');
    f12.accountId = activeRow.id;
    runSql(
      'UPDATE accounts SET daily_quota = 20, used_today = 5, used_total = 5, cooldown_until = NULL WHERE id = ?',
      [f12.accountId],
    );

    const cooling = await postJson('/api/accounts', {
      alias: 'f12-p-a2@f12.test',
      provider_slug: F12_PROVIDER,
      email: 'f12-p-a2@f12.test',
      state: 'created',
      health: 'ok',
    });
    expect(cooling.status === 201, `akun cooling: ${cooling.status} ${cooling.raw.slice(0, 200)}`);
    f12.coolingId = cooling.body.account.id;
    runSql(
      "UPDATE accounts SET state = 'cooling', health = 'ok', daily_quota = 10, max_concurrency = 1, used_today = 0, used_total = 0, cooldown_until = datetime('now', '+10 minutes'), access_token = 'f12-token', refresh_token = 'f12-ref' WHERE id = ?",
      [f12.coolingId],
    );

    const mmProv = await postJson('/api/providers', { slug: 'f12-mm', name: 'f12-mm' });
    expect(mmProv.status === 201 || mmProv.status === 409, `provider f12-mm: ${mmProv.status} ${mmProv.raw.slice(0, 200)}`);
    const keyRes = await postJson('/api/client_keys', {
      label: 'f12-key',
      scopes: ['chat', 'models'],
      model_allow: ['*'],
      daily_cap: 100,
    });
    expect(keyRes.status === 201, `client key f12: ${keyRes.status} ${keyRes.raw.slice(0, 200)}`);
    f12.key = keyRes.body.key;

    // 10 request terkendali (1 jam terakhir): latency 10..100 ms, 1 error (status 500), token 150/baris.
    for (let i = 1; i <= 10; i += 1) {
      const status = i === 10 ? 500 : 200;
      runSql(
        "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f12-smoke', ?, ?, ?, 1, ?, ?, 100, 50, 0, ?, datetime('now', '-10 minutes'))",
        [F12_ALIAS, F12_PROVIDER, f12.accountId, status, i * 10, status === 500 ? 'err' : ''],
      );
    }
    // Dua baris failover berurutan (attempt 1 -> 2) hari ini.
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f12-smoke', 'f12-fa/m1', 'f12-fa', NULL, 1, 200, 5, 0, 0, 0, '', datetime('now'))",
    );
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f12-smoke', 'f12-fb/m1', 'f12-fb', NULL, 2, 200, 7, 0, 0, 0, '', datetime('now'))",
    );
    return `active_id=${f12.accountId} cooling_id=${f12.coolingId} rows=10 failover_rows=2 key_af=true`;
  });

  await check('F12 kartu provider cocok dengan query manual (p50/p95/error/cooling/sisa kuota) + failover + token 30 hari', async () => {
    const res = await f12Get('/api/dashboard/overview');
    expect(res.status === 200, `overview: ${res.status} ${res.raw.slice(0, 240)}`);
    const ov = res.body;
    const card = ov.providers.find((p) => p.provider_slug === F12_PROVIDER);
    expect(card, `kartu ${F12_PROVIDER} tidak ada: ${JSON.stringify(ov.providers)}`);

    const agg = allSql(
      "SELECT COUNT(*) AS n, SUM(CASE WHEN status IS NULL OR status >= 400 THEN 1 ELSE 0 END) AS errs FROM requests WHERE provider_slug = ? AND ts >= datetime('now', '-1 hour')",
      [F12_PROVIDER],
    )[0];
    const lat = allSql(
      "SELECT latency_ms FROM requests WHERE provider_slug = ? AND ts >= datetime('now', '-1 hour') ORDER BY latency_ms ASC",
      [F12_PROVIDER],
    ).map((r) => Number(r.latency_ms));
    const pct = (arr, p) => (arr.length === 0 ? null : arr[Math.max(0, Math.ceil(p * arr.length) - 1)]);
    const manualP50 = pct(lat, 0.5);
    const manualP95 = pct(lat, 0.95);
    const manualN = Number(agg.n);
    const manualErrs = Number(agg.errs);
    const manualRate = manualN === 0 ? 0 : manualErrs / manualN;
    const cooling = allSql("SELECT COUNT(*) AS n FROM accounts WHERE provider_slug = ? AND state = 'cooling'", [F12_PROVIDER])[0];
    const quota = allSql(
      'SELECT COALESCE(SUM(MAX(daily_quota - used_today, 0)), 0) AS remaining, COALESCE(SUM(daily_quota), 0) AS total FROM accounts WHERE provider_slug = ?',
      [F12_PROVIDER],
    )[0];

    const cardStr = `{p50:${card.p50_ms},p95:${card.p95_ms},err:${card.errors_1h}/${card.requests_1h},rate:${card.error_rate},cooling:${card.cooling},quota:${card.quota_remaining}/${card.quota_total}}`;
    const manualStr = `{p50:${manualP50},p95:${manualP95},err:${manualErrs}/${manualN},rate:${manualRate},cooling:${Number(cooling.n)},quota:${Number(quota.remaining)}/${Number(quota.total)}}`;
    expect(card.requests_1h === manualN && card.errors_1h === manualErrs, `jumlah/error beda: card=${cardStr} manual=${manualStr}`);
    expect(card.p50_ms === manualP50 && card.p95_ms === manualP95, `persentil beda: card=${cardStr} manual=${manualStr}`);
    expect(Math.abs(card.error_rate - manualRate) < 1e-12, `error_rate beda: card=${cardStr} manual=${manualStr}`);
    expect(card.cooling === Number(cooling.n) && card.cooling === 1, `cooling beda: card=${cardStr} manual=${manualStr}`);
    expect(
      card.quota_remaining === Number(quota.remaining) &&
        card.quota_total === Number(quota.total) &&
        card.quota_remaining === 25 &&
        card.quota_total === 30,
      `kuota beda: card=${cardStr} manual=${manualStr}`,
    );
    expect(manualP50 === 50 && manualP95 === 100 && manualN === 10 && manualErrs === 1, `nilai manual tak terduga: ${manualStr}`);

    const pair = ov.failover.find((f) => f.from === 'f12-fa' && f.to === 'f12-fb');
    expect(pair && pair.count === 1, `failover f12-fa->f12-fb tidak cocok: ${JSON.stringify(ov.failover)}`);

    expect(Array.isArray(ov.tokens_daily) && ov.tokens_daily.length === 30, `tokens_daily len=${ov.tokens_daily?.length}`);
    const todayManual = allSql(
      "SELECT COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) AS tokens, COUNT(*) AS reqs FROM requests WHERE date(ts) = date('now')",
    )[0];
    const todayCard = ov.tokens_daily[ov.tokens_daily.length - 1];
    expect(
      todayCard.tokens === Number(todayManual.tokens) && todayCard.requests === Number(todayManual.reqs),
      `token hari ini beda: card=${JSON.stringify(todayCard)} manual=${JSON.stringify(todayManual)}`,
    );
    expect(Array.isArray(ov.incidents) && ov.incidents.length === 0, `incident banner harus kosong: ${JSON.stringify(ov.incidents)}`);
    return `card=${cardStr} manual=${manualStr} | failover=${pair.from}->${pair.to}:${pair.count} | tokens_hari_ini card=${todayCard.tokens}/${todayCard.requests} manual=${todayManual.tokens}/${todayManual.reqs} days=${ov.tokens_daily.length} incidents=0`;
  });

  await check('F12 CSRF: mutasi dengan cookie tanpa x-csrf -> 403; x-csrf salah -> 403; cocok -> 200', async () => {
    const no = await fetch(`${BASE}/api/dashboard/flags`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: f12.cookieHeader },
      body: JSON.stringify({ maintenance: false }),
    });
    const noRaw = await no.text();
    expect(no.status === 403 && parseJson(noRaw)?.code === 'FORBIDDEN', `tanpa x-csrf: ${no.status} ${noRaw.slice(0, 200)}`);
    const bad = await fetch(`${BASE}/api/dashboard/flags`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: f12.cookieHeader, 'x-csrf': 'token-salah' },
      body: JSON.stringify({ maintenance: false }),
    });
    const badRaw = await bad.text();
    expect(bad.status === 403 && parseJson(badRaw)?.code === 'FORBIDDEN', `x-csrf salah: ${bad.status} ${badRaw.slice(0, 200)}`);
    const ok = await f12Mutate('/api/dashboard/flags', 'PATCH', { maintenance: false });
    expect(ok.status === 200 && ok.body?.flags?.maintenance === false, `dengan x-csrf: ${ok.status} ${ok.raw.slice(0, 200)}`);
    return `tanpa=${no.status} salah=${bad.status} cocok=${ok.status} flags=${JSON.stringify(ok.body.flags)}`;
  });

  await check('F12 route split: cookie valid tanpa x-api-key -> 200 di rute dashboard; cookie saja -> 401 di rute mesin; x-api-key -> 200', async () => {
    // Rute dashboard: cookie sesi saja, tanpa x-api-key/Bearer -> harus 200.
    const dash = await fetch(`${BASE}/api/dashboard/accounts`, { headers: { cookie: f12.sessionPair } });
    const dashRaw = await dash.text();
    expect(dash.status === 200 && Array.isArray(parseJson(dashRaw)?.accounts), `dashboard tanpa api-key: ${dash.status} ${dashRaw.slice(0, 200)}`);
    // Rute mesin: cookie sesi saja (tanpa x-api-key) -> harus 401.
    const machineNoKey = await fetch(`${BASE}/api/accounts`, { headers: { cookie: f12.sessionPair } });
    const machineNoKeyRaw = await machineNoKey.text();
    expect(machineNoKey.status === 401 && parseJson(machineNoKeyRaw)?.code === 'UNAUTHORIZED', `mesin dengan cookie saja: ${machineNoKey.status} ${machineNoKeyRaw.slice(0, 200)}`);
    // Rute mesin dengan x-api-key -> 200.
    const machineKey = await fetch(`${BASE}/api/accounts`, { headers: { 'x-api-key': API_KEY } });
    const machineKeyRaw = await machineKey.text();
    expect(machineKey.status === 200 && Array.isArray(parseJson(machineKeyRaw)?.accounts), `mesin dengan x-api-key: ${machineKey.status} ${machineKeyRaw.slice(0, 200)}`);
    // Bearer juga tetap diterima di rute mesin.
    const machineBearer = await fetch(`${BASE}/api/accounts`, { headers: { authorization: `Bearer ${API_KEY}` } });
    expect(machineBearer.status === 200, `mesin dengan Bearer: ${machineBearer.status}`);
    return `dashboard=${dash.status} mesin_cookie=${machineNoKey.status} mesin_key=${machineKey.status} mesin_bearer=${machineBearer.status}`;
  });

  await check('F12 closure proof (1): cookie valid TANPA x-api-key -> 200 di /monitor, /api/stream, dan satu mutasi dashboard (CSRF)', async () => {
    // /monitor: hanya cookie sesi.
    const mon = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
    const monHtml = await mon.text();
    expect(mon.status === 200 && monHtml.includes('aliasfarm monitor'), `/monitor cookie-only: ${mon.status}`);
    // /api/stream: hanya cookie sesi (tanpa x-api-key/Bearer).
    const s = await openSse(f12.sessionPair);
    expect(
      s.res.status === 200 && (s.res.headers.get('content-type') || '').includes('text/event-stream'),
      `/api/stream cookie-only: ${s.res.status} ${s.res.headers.get('content-type')}`,
    );
    s.abort();
    // Mutasi dashboard: cookie + CSRF, tanpa x-api-key/Bearer.
    const mut = await fetch(`${BASE}/api/dashboard/flags`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: f12.cookieHeader, 'x-csrf': f12.csrf },
      body: JSON.stringify({ maintenance: false }),
    });
    const mutRaw = await mut.text();
    const mutBody = parseJson(mutRaw);
    expect(mut.status === 200 && mutBody?.flags?.maintenance === false, `mutasi cookie-only: ${mut.status} ${mutRaw.slice(0, 200)}`);
    return `monitor=${mon.status} html_len=${monHtml.length} stream=${s.res.status} content_type=${s.res.headers.get('content-type')} mutation=${mut.status} flags.maintenance=${mutBody.flags.maintenance} header_auth=x-api-key:absent`;
  });

  await check('F12 editor model_map: buat via sesi+CSRF -> tampil /v1/models; disable -> hilang; tombol test adapter -> 200', async () => {
    const created = await f12Mutate('/api/dashboard/model_map', 'POST', {
      alias: 'f12-mm/m1',
      provider_slug: 'f12-mm',
      upstream_model: 'mock-1',
      tier: 'cheap',
      cache_ttl: 0,
    });
    expect(created.status === 201, `buat model_map: ${created.status} ${created.raw.slice(0, 200)}`);
    const list = async () => {
      const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${f12.key}` } });
      const body = parseJson(await res.text());
      return { status: res.status, ids: (body?.data ?? []).map((m) => m.id) };
    };
    const before = await list();
    expect(before.status === 200 && before.ids.includes('f12-mm/m1'), `sebelum disable: ${JSON.stringify(before)}`);
    const disabled = await f12Mutate('/api/dashboard/model_map/f12-mm/m1', 'PATCH', { enabled: false });
    expect(
      disabled.status === 200 && disabled.body?.model?.enabled === false && disabled.body.model.alias === 'f12-mm/m1',
      `disable: ${disabled.status} ${disabled.raw.slice(0, 200)}`,
    );
    const after = await list();
    expect(after.status === 200 && !after.ids.includes('f12-mm/m1'), `setelah disable masih tampil: ${JSON.stringify(after)}`);
    const apiList = await f12Get('/api/dashboard/model_map');
    const mm = apiList.body?.models?.find((m) => m.alias === 'f12-mm/m1');
    expect(mm && mm.enabled === false, `daftar model_map: ${JSON.stringify(mm)}`);
    const tested = await f12Mutate('/api/dashboard/adapters/f12-p/test', 'POST', {});
    expect(tested.status === 200 && tested.body?.status === 200, `test adapter: ${tested.status} ${tested.raw.slice(0, 200)}`);
    return `create=${created.status} before_models=${before.ids.includes('f12-mm/m1')} disable=${disabled.status} after_models=${after.ids.includes('f12-mm/m1')} adapter_test=${tested.body.status} ms=${tested.body.ms}`;
  });

  await check('F12 daftar akun tanpa password di list; reveal tombol (sesi+CSRF) mengembalikan password', async () => {
    const list = await f12Get('/api/dashboard/accounts');
    expect(list.status === 200, `GET accounts: ${list.status}`);
    const acc = list.body?.accounts?.find((a) => a.id === f12.accountId);
    expect(acc, 'akun f12-p aktif tidak dalam list');
    expect(!('password' in acc) && !('password_ct' in acc) && !list.raw.includes('password_ct'), 'password bocor di list');
    const rev = await f12Mutate(`/api/dashboard/accounts/${f12.accountId}/reveal?field=password`, 'POST', {});
    expect(
      rev.status === 200 && typeof rev.body?.password === 'string' && rev.body.password.length > 0,
      `reveal: ${rev.status} ${rev.raw.slice(0, 200)}`,
    );
    expect(!list.raw.includes(rev.body.password), 'password hasil reveal ada di list');
    return `accounts=${list.body.accounts.length} password_in_list=false reveal_len=${rev.body.password.length}`;
  });

  await check('F12 kill switch router_enabled via dashboard -> /v1 503 ROUTER_OFF < 1 detik; hidup lagi -> 200', async () => {
    const on = await f12Mutate('/api/dashboard/flags', 'PATCH', { router_enabled: true });
    expect(on.status === 200 && on.body?.flags?.router_enabled === true, `nyalakan: ${on.status} ${on.raw.slice(0, 200)}`);
    const t0 = Date.now();
    const off = await f12Mutate('/api/dashboard/flags', 'PATCH', { router_enabled: false });
    expect(off.status === 200 && off.body?.flags?.router_enabled === false, `matikan: ${off.status} ${off.raw.slice(0, 200)}`);
    const res = await f11Chat(f11Body(F11_ALIAS_1), ROUTER_KEY);
    const elapsed = Date.now() - t0;
    expect(res.status === 503 && res.body?.code === 'ROUTER_OFF', `setelah kill switch: ${res.status} ${res.raw.slice(0, 240)}`);
    expect(elapsed < 1000, `terlalu lama: ${elapsed}ms`);
    const back = await f12Mutate('/api/dashboard/flags', 'PATCH', { router_enabled: true });
    expect(back.status === 200 && back.body?.flags?.router_enabled === true, `hidupkan lagi: ${back.status} ${back.raw.slice(0, 200)}`);
    const after = await f11Chat(f11Body(F11_ALIAS_1), ROUTER_KEY);
    expect(after.status === 200, `setelah hidup lagi: ${after.status} ${after.raw.slice(0, 200)}`);
    return `off=${res.status} code=${res.body.code} elapsed_ms=${elapsed} reenable=${back.status} after=${after.status}`;
  });

  await check('F12 SSE /api/stream: 50 request historis lalu 1 baris live; koneksi kedua memutus yang pertama', async () => {
    const s1 = await openSse(f12.sessionPair);
    expect(
      s1.res.status === 200 && (s1.res.headers.get('content-type') || '').includes('text/event-stream'),
      `sse1: ${s1.res.status} ${s1.res.headers.get('content-type')}`,
    );
    await waitSse(() => s1.events.filter((e) => e.event === 'request').length >= 50, 8000, 'histori sse1');
    const hist = s1.events.filter((e) => e.event === 'request');
    expect(hist.length === 50, `histori=${hist.length} (harus 50)`);
    const maxHistRid = Math.max(...hist.map((e) => parseJson(e.data)?.rid ?? 0));

    const live = await f11Chat(f11Body(F11_ALIAS_1), ROUTER_KEY);
    expect(live.status === 200, `live chat: ${live.status} ${live.raw.slice(0, 200)}`);
    await waitSse(
      () => s1.events.some((e) => e.event === 'request' && (parseJson(e.data)?.rid ?? 0) > maxHistRid),
      8000,
      'baris live',
    );
    const liveEv = s1.events
      .map((e) => ({ e, json: parseJson(e.data) }))
      .find((x) => x.e.event === 'request' && (x.json?.rid ?? 0) > maxHistRid);
    expect(liveEv && liveEv.json.provider_slug === F11_PROVIDER, `live event salah: ${JSON.stringify(liveEv)}`);

    const s2 = await openSse(f12.sessionPair);
    expect(s2.res.status === 200, `sse2 status=${s2.res.status}`);
    await waitSse(() => s1.events.some((e) => e.event === 'replaced') && s1.ended, 5000, 'sse1 replaced');
    await waitSse(() => s2.events.filter((e) => e.event === 'request').length >= 50, 8000, 'histori sse2');
    const s2Hist = s2.events.filter((e) => e.event === 'request').length;
    expect(s2Hist === 50, `histori sse2=${s2Hist}`);
    s1.abort();
    s2.abort();
    return `hist=${hist.length} max_rid=${maxHistRid} live_rid=${liveEv.json.rid} live_provider=${liveEv.json.provider_slug} s1_replaced=true s1_ended=true s2_hist=${s2Hist}`;
  });

  await check('F12 heartbeat SSE: koneksi bertahan 20 detik, >=1 baris ": heartbeat", koneksi tetap hidup', async () => {
    const s = await openSse(f12.sessionPair);
    expect(
      s.res.status === 200 && (s.res.headers.get('content-type') || '').includes('text/event-stream'),
      `sse heartbeat: ${s.res.status} ${s.res.headers.get('content-type')}`,
    );
    await sleep(20000);
    const hb = s.events.filter((e) => e.event === '__comment' && e.data === 'heartbeat');
    expect(hb.length >= 1, `heartbeat count=${hb.length} (harus >= 1 dalam 20 detik)`);
    expect(!s.ended && !s.error, `koneksi harus tetap hidup: ended=${s.ended} error=${s.error}`);
    s.abort();
    return `heartbeat=${hb.length} alive=true waited_ms=20000 interval=15000`;
  });

  // ================= Fase 13 — M11 purge & arsip =================

  const f13 = {};
  const F13_PROVIDER = 'f13-t';
  const F13_DURABLE = 'f13-d';
  const F13_DOMAIN = 'f05-primary.test';
  const F13_EXPIRED_ALIAS = `f13-exp@${F13_DOMAIN}`;
  const F13_KEEP_ALIAS = `f13-keep@${F13_DOMAIN}`;

  await check('F13 fixture: provider throwaway f13-t + durable f13-d, domain sehat, alias kedaluwarsa, akun dormant 100 hari, akun aktif', async () => {
    const dom = await postJson('/api/domains', { domain: F13_DOMAIN, role: 'primary' });
    expect(dom.status === 201 || dom.status === 409, `domain f13: ${dom.status} ${dom.raw.slice(0, 200)}`);
    runSql("UPDATE domains SET retired_at = NULL, health = 'ok', mx_ok = 1, last_ok = datetime('now') WHERE domain = ?", [F13_DOMAIN]);
    const p1 = await postJson('/api/providers', { slug: F13_PROVIDER, name: 'F13 Throwaway', trial_kind: 'throwaway', status: 'active', score: 80, window_days: 2 });
    expect(p1.status === 201 || p1.status === 409, `provider f13-t: ${p1.status} ${p1.raw.slice(0, 200)}`);
    if (p1.status === 409) {
      const up = await patchJson(`/api/providers/${F13_PROVIDER}`, { trial_kind: 'throwaway', status: 'active', score: 80, window_days: 2 });
      expect(up.status === 200, `update f13-t: ${up.status} ${up.raw.slice(0, 200)}`);
    }
    const p2 = await postJson('/api/providers', { slug: F13_DURABLE, name: 'F13 Durable', trial_kind: 'durable', status: 'active', score: 80, window_days: 2 });
    expect(p2.status === 201 || p2.status === 409, `provider f13-d: ${p2.status} ${p2.raw.slice(0, 200)}`);
    if (p2.status === 409) {
      const up = await patchJson(`/api/providers/${F13_DURABLE}`, { trial_kind: 'durable', status: 'active', score: 80, window_days: 2 });
      expect(up.status === 200, `update f13-d: ${up.status} ${up.raw.slice(0, 200)}`);
    }
    const exp = await postJson('/api/alias', { provider: F13_PROVIDER, alias: F13_EXPIRED_ALIAS });
    expect(exp.status === 201 && exp.body?.alias === F13_EXPIRED_ALIAS, `alias kedaluwarsa: ${exp.status} ${exp.raw.slice(0, 200)}`);
    runSql("UPDATE aliases SET expires_at = datetime('now', '-1 hour') WHERE alias = ?", [F13_EXPIRED_ALIAS]);
    const keep = await postJson('/api/alias', { provider: F13_PROVIDER, alias: F13_KEEP_ALIAS });
    expect(keep.status === 201 && keep.body?.alias === F13_KEEP_ALIAS, `alias keep: ${keep.status} ${keep.raw.slice(0, 200)}`);
    const aThrow = await postJson('/api/accounts', {
      alias: 'f13-acc-throw@f13.test',
      provider_slug: F13_PROVIDER,
      email: 'f13-acc-throw@f13.test',
      health: 'unknown',
    });
    expect(aThrow.status === 201, `akun throwaway: ${aThrow.status} ${aThrow.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-100 days') WHERE id = ?", [aThrow.body.account.id]);
    f13.throwId = aThrow.body.account.id;
    // Orphan yang harus ikut terhapus dalam transaksi yang sama dengan akun.
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f13-smoke', 'f13-m/m1', ?, ?, 1, 200, 12, 10, 5, 0, '', datetime('now'))",
      [F13_PROVIDER, f13.throwId],
    );
    runSql(
      "INSERT INTO otps (alias, provider_slug, code, subject, raw, score, received_at) VALUES ('f13-acc-throw@f13.test', ?, '123456', 'f13 otp', 'raw f13 otp', 90, datetime('now'))",
      [F13_PROVIDER],
    );
    const aDurable = await postJson('/api/accounts', {
      alias: 'f13-acc-durable@f13.test',
      provider_slug: F13_DURABLE,
      email: 'f13-acc-durable@f13.test',
      health: 'unknown',
    });
    expect(aDurable.status === 201, `akun durable: ${aDurable.status} ${aDurable.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-100 days') WHERE id = ?", [aDurable.body.account.id]);
    f13.durableId = aDurable.body.account.id;
    // Penjaga: baris milik akun durable tidak boleh ikut terhapus.
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f13-smoke', 'f13-m/m1', ?, ?, 1, 200, 12, 10, 5, 0, '', datetime('now'))",
      [F13_DURABLE, f13.durableId],
    );
    runSql(
      "INSERT INTO otps (alias, provider_slug, code, subject, raw, score, received_at) VALUES ('f13-keep@f05-primary.test', ?, '654321', 'f13 keep otp', 'raw f13 keep otp', 90, datetime('now'))",
      [F13_PROVIDER],
    );
    const aActive = await postJson('/api/accounts', {
      alias: F13_EXPIRED_ALIAS,
      provider_slug: F13_PROVIDER,
      email: F13_EXPIRED_ALIAS,
      health: 'ok',
    });
    expect(aActive.status === 201, `akun aktif: ${aActive.status} ${aActive.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'active', health = 'ok', daily_quota = 20, access_token = 'f13-token' WHERE id = ?", [aActive.body.account.id]);
    f13.activeId = aActive.body.account.id;
    const aRecent = await postJson('/api/accounts', {
      alias: 'f13-acc-recent@f13.test',
      provider_slug: F13_PROVIDER,
      email: 'f13-acc-recent@f13.test',
      health: 'unknown',
    });
    expect(aRecent.status === 201, `akun recent: ${aRecent.status} ${aRecent.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-10 days') WHERE id = ?", [aRecent.body.account.id]);
    f13.recentId = aRecent.body.account.id;
    runSql("UPDATE settings SET value = '0' WHERE key = 'purge_enabled'");
    runSql("INSERT INTO settings (key, value) VALUES ('purge_once', '0') ON CONFLICT(key) DO UPDATE SET value = '0'");
    return `throw_id=${f13.throwId} durable_id=${f13.durableId} active_id=${f13.activeId} recent_id=${f13.recentId} expired_alias=${F13_EXPIRED_ALIAS} orphan_requests=1 orphan_otps=1`;
  });

  await check('F13 dry-run POST /api/purge: kandidat benar (alias kedaluwarsa + akun throwaway dormant >90h), D1 & R2 tidak berubah', async () => {
    const before = allSql("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM aliases) AS aliases, (SELECT COUNT(*) FROM tombstones) AS tombstones, (SELECT COUNT(*) FROM events) AS events")[0];
    const res = await postJson('/api/purge', {});
    expect(res.status === 200, `dry-run: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(res.body?.alias_candidates === 1, `alias_candidates: ${res.raw.slice(0, 240)}`);
    expect(res.body?.account_candidates === 1, `account_candidates: ${res.raw.slice(0, 240)}`);
    expect(typeof res.body?.bytes_estimate === 'number' && res.body.bytes_estimate > 0, `bytes_estimate: ${res.raw.slice(0, 240)}`);
    const after = allSql("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM aliases) AS aliases, (SELECT COUNT(*) FROM tombstones) AS tombstones, (SELECT COUNT(*) FROM events) AS events")[0];
    expect(JSON.stringify(before) === JSON.stringify(after), `D1 berubah: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    const date = new Date().toISOString().slice(0, 10);
    f13.expectKey = `archive/${date}/account-${f13.throwId}.json`;
    const r2 = await getJson(`/api/internal/r2-check?key=${encodeURIComponent(f13.expectKey)}`);
    expect(r2.status === 200 && r2.body?.exists === false, `R2 sudah ada setelah dry-run: ${r2.status} ${r2.raw.slice(0, 200)}`);
    f13.bytesEstimate = res.body.bytes_estimate;
    return `alias_candidates=${res.body.alias_candidates} account_candidates=${res.body.account_candidates} bytes_estimate=${res.body.bytes_estimate} d1_sama=true r2_ada=false`;
  });

  await check('F13 alias manual: format salah -> 422 VALIDATION; sudah ada -> 409 CONFLICT; (tombstoned diuji terpisah) 409 ALIAS_TOMBSTONED', async () => {
    const bad = await postJson('/api/alias', { provider: F13_PROVIDER, alias: 'bukan alias' });
    expect(bad.status === 422 && bad.body?.code === 'VALIDATION' && bad.body?.detail?.field === 'alias', `format salah: ${bad.status} ${bad.raw.slice(0, 200)}`);
    const dup = await postJson('/api/alias', { provider: F13_PROVIDER, alias: F13_KEEP_ALIAS });
    expect(dup.status === 409 && dup.body?.code === 'CONFLICT' && dup.body?.detail?.field === 'alias', `sudah ada: ${dup.status} ${dup.raw.slice(0, 200)}`);
    const before = allSql('SELECT COUNT(*) AS n FROM aliases WHERE alias = ?', [F13_KEEP_ALIAS])[0].n;
    expect(before === 1, `alias duplikat berubah: ${before}`);
    return `bad_format=${bad.status}/${bad.body.code}/field=${bad.body.detail.field} already_exists=${dup.status}/${dup.body.code}/field=${dup.body.detail.field} aliases=${before}`;
  });

  await check('F13 cron 03:30 purge_enabled=0, purge_once=0: hanya menulis purge.report, tidak menghapus apa pun', async () => {
    const before = allSql("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM aliases) AS aliases, (SELECT COUNT(*) FROM tombstones) AS tombstones")[0];
    const beforeDone = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    const res = await runCron('30 3 * * *');
    expect(res.status === 200, `cron 03:30: ${res.status} ${res.raw.slice(0, 200)}`);
    const reports = allSql("SELECT body FROM events WHERE kind = 'purge.report' ORDER BY rowid DESC LIMIT 1");
    expect(reports.length === 1, 'event purge.report tidak ada');
    const body = parseJson(reports[0].body);
    expect(body?.alias_candidates === 1 && body?.account_candidates === 1 && body?.purge_enabled === false && body?.purge_once === false, `report: ${reports[0].body}`);
    const after = allSql("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM aliases) AS aliases, (SELECT COUNT(*) FROM tombstones) AS tombstones")[0];
    expect(JSON.stringify(before) === JSON.stringify(after), `baris berubah: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    const afterDone = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    expect(afterDone === beforeDone, `purge.done tidak boleh bertambah: ${beforeDone} -> ${afterDone}`);
    return `report=${reports[0].body} baris_sama=true purge_done_sama=true`;
  });

  await check('F13 apply POST /api/purge?apply=1: arsip R2 + sha256 cocok, akun throwaway terhapus, durable/aktif/recent bertahan, alias kedaluwarsa terhapus, tombstone+archive_key', async () => {
    const res = await postJson('/api/purge?apply=1', {});
    expect(res.status === 200 && res.body?.applied === true, `apply: ${res.status} ${res.raw.slice(0, 240)}`);
    expect(res.body?.accounts_purged === 1 && res.body?.aliases_purged === 1, `hitungan apply: ${res.raw.slice(0, 300)}`);
    expect(Array.isArray(res.body?.failed) && res.body.failed.length === 0, `failed: ${res.raw.slice(0, 300)}`);
    expect(res.body?.requests_deleted === 1 && res.body?.otps_deleted === 1, `orphan deleted: ${res.raw.slice(0, 300)}`);
    const arch = res.body?.archived?.find((a) => a.id === f13.throwId);
    expect(arch && /^archive\/\d{4}-\d{2}-\d{2}\/account-\d+\.json$/.test(arch.archive_key), `archived: ${JSON.stringify(res.body?.archived)}`);
    expect(arch.requests_deleted === 1 && arch.otps_deleted === 1, `archived orphan counts: ${JSON.stringify(arch)}`);
    const r2 = await getJson(`/api/internal/r2-check?key=${encodeURIComponent(arch.archive_key)}`);
    expect(r2.status === 200 && r2.body?.exists === true, `r2-check: ${r2.status} ${r2.raw.slice(0, 200)}`);
    expect(r2.body.sha256 === arch.sha256 && r2.body.metadata_sha256 === arch.sha256, `sha256 beda: apply=${arch.sha256} r2=${r2.body.sha256} meta=${r2.body.metadata_sha256}`);
    expect(r2.body.bytes === f13.bytesEstimate, `bytes arsip=${r2.body.bytes} estimate=${f13.bytesEstimate}`);
    expect(r2.body.row && r2.body.row.id === f13.throwId && r2.body.row.state === 'dormant', `row arsip: ${JSON.stringify(r2.body.row)?.slice(0, 200)}`);
    expect(Boolean(r2.body.row.password_ct) && Boolean(r2.body.row.password_iv) && !('password' in r2.body.row), `ciphertext arsip: ${JSON.stringify(r2.body.row)?.slice(0, 300)}`);
    const accIds = allSql('SELECT id, state FROM accounts WHERE id IN (?, ?, ?, ?)', [f13.throwId, f13.durableId, f13.activeId, f13.recentId]);
    const byId = Object.fromEntries(accIds.map((r) => [r.id, r]));
    expect(!byId[f13.throwId], 'akun throwaway masih ada');
    expect(byId[f13.durableId]?.state === 'dormant', `durable harus bertahan: ${JSON.stringify(byId[f13.durableId])}`);
    expect(byId[f13.activeId]?.state === 'active', `akun aktif harus bertahan: ${JSON.stringify(byId[f13.activeId])}`);
    expect(byId[f13.recentId]?.state === 'dormant', `dormant recent harus bertahan: ${JSON.stringify(byId[f13.recentId])}`);
    const aliasRows = allSql('SELECT alias FROM aliases WHERE alias IN (?, ?)', [F13_EXPIRED_ALIAS, F13_KEEP_ALIAS]).map((r) => r.alias);
    expect(!aliasRows.includes(F13_EXPIRED_ALIAS) && aliasRows.includes(F13_KEEP_ALIAS), `alias tersisa: ${JSON.stringify(aliasRows)}`);
    const tAccount = allSql('SELECT alias, provider_slug, reason, archive_key, deleted_at FROM tombstones WHERE alias = ? ORDER BY id DESC LIMIT 1', ['f13-acc-throw@f13.test'])[0];
    expect(tAccount && tAccount.archive_key === arch.archive_key && tAccount.provider_slug === F13_PROVIDER && tAccount.reason === 'account_dormant_90d', `tombstone akun: ${JSON.stringify(tAccount)}`);
    const tAlias = allSql('SELECT alias, provider_slug, reason, archive_key, deleted_at FROM tombstones WHERE alias = ? ORDER BY id DESC LIMIT 1', [F13_EXPIRED_ALIAS])[0];
    expect(tAlias && tAlias.reason === 'alias_expired' && tAlias.provider_slug === F13_PROVIDER && tAlias.archive_key === null, `tombstone alias: ${JSON.stringify(tAlias)}`);
    const done = allSql("SELECT body FROM events WHERE kind = 'purge.done' ORDER BY rowid DESC LIMIT 1")[0];
    const doneBody = parseJson(done?.body);
    expect(doneBody?.accounts_purged === 1 && doneBody?.aliases_purged === 1 && doneBody?.failed === 0, `purge.done: ${done?.body}`);
    expect(doneBody?.requests_deleted === 1 && doneBody?.otps_deleted === 1, `purge.done orphan: ${done?.body}`);
    // Orphan milik akun terhapus harus 0; milik akun durable tetap utuh.
    const orphanReq = allSql('SELECT COUNT(*) AS n FROM requests WHERE account_id = ?', [f13.throwId])[0].n;
    const orphanOtp = allSql('SELECT COUNT(*) AS n FROM otps WHERE alias = ?', ['f13-acc-throw@f13.test'])[0].n;
    const keepReq = allSql('SELECT COUNT(*) AS n FROM requests WHERE account_id = ?', [f13.durableId])[0].n;
    const keepOtp = allSql('SELECT COUNT(*) AS n FROM otps WHERE alias = ?', [F13_KEEP_ALIAS])[0].n;
    expect(orphanReq === 0 && orphanOtp === 0, `orphan tersisa: requests=${orphanReq} otps=${orphanOtp}`);
    expect(keepReq === 1 && keepOtp === 1, `baris akun durable ikut terhapus: requests=${keepReq} otps=${keepOtp}`);
    f13.archiveKey = arch.archive_key;
    f13.archiveSha = arch.sha256;
    return `accounts_purged=${res.body.accounts_purged} aliases_purged=${res.body.aliases_purged} archive_key=${arch.archive_key} sha256_match=true bytes=${r2.body.bytes} requests_deleted=${res.body.requests_deleted} otps_deleted=${res.body.otps_deleted} orphan_requests_sisa=${orphanReq} orphan_otps_sisa=${orphanOtp} keep_rows=1/1 durable=ada active=ada recent=ada tombstone_archive_key=ada`;
  });

  await check('F13 R2 write gagal (mock): apply -> akun tetap ada, masuk failed[], tidak ada tombstone, orphan tetap utuh', async () => {
    const failAlias = 'f13-acc-fail@f13.test';
    const ac = await postJson('/api/accounts', { alias: failAlias, provider_slug: F13_PROVIDER, email: failAlias, health: 'unknown' });
    expect(ac.status === 201, `akun fail: ${ac.status} ${ac.raw.slice(0, 200)}`);
    const failId = ac.body.account.id;
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-100 days') WHERE id = ?", [failId]);
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f13-fail', 'f13-m/m1', ?, ?, 1, 200, 12, 10, 5, 0, '', datetime('now'))",
      [F13_PROVIDER, failId],
    );
    runSql(
      "INSERT INTO otps (alias, provider_slug, code, subject, raw, score, received_at) VALUES (?, ?, '777777', 'f13 fail otp', 'raw f13 fail otp', 90, datetime('now'))",
      [failAlias, F13_PROVIDER],
    );
    const tombBefore = allSql('SELECT COUNT(*) AS n FROM tombstones WHERE alias = ?', [failAlias])[0].n;
    const res = await postJson('/api/internal/purge-apply-r2-fail', {});
    expect(res.status === 200 && res.body?.applied === true, `apply gagal-r2: ${res.status} ${res.raw.slice(0, 240)}`);
    expect(res.body?.accounts_purged === 0 && res.body?.failed?.length === 1, `hitungan gagal-r2: ${res.raw.slice(0, 300)}`);
    expect(res.body.failed[0].id === failId && String(res.body.failed[0].error).includes('simulated R2'), `failed entry: ${JSON.stringify(res.body.failed)}`);
    const accAfter = allSql('SELECT id, state FROM accounts WHERE id = ?', [failId]);
    expect(accAfter.length === 1 && accAfter[0].state === 'dormant', `akun harus tetap ada: ${JSON.stringify(accAfter)}`);
    const tombAfter = allSql('SELECT COUNT(*) AS n FROM tombstones WHERE alias = ?', [failAlias])[0].n;
    expect(tombAfter === tombBefore, `tombstone tidak boleh bertambah: ${tombBefore} -> ${tombAfter}`);
    const reqLeft = allSql('SELECT COUNT(*) AS n FROM requests WHERE account_id = ?', [failId])[0].n;
    const otpLeft = allSql('SELECT COUNT(*) AS n FROM otps WHERE alias = ?', [failAlias])[0].n;
    expect(reqLeft === 1 && otpLeft === 1, `orphan harus utuh saat R2 gagal: requests=${reqLeft} otps=${otpLeft}`);
    // Bersihkan fixture manual (bukan bagian purge).
    runSql('DELETE FROM requests WHERE account_id = ?', [failId]);
    runSql('DELETE FROM otps WHERE alias = ?', [failAlias]);
    runSql('DELETE FROM accounts WHERE id = ?', [failId]);
    return `failed=${res.body.failed.length} failed_id=${res.body.failed[0].id} err="${res.body.failed[0].error}" akun_tetap=true tombstone_tetap=${tombAfter} orphan_utuh=${reqLeft}/${otpLeft}`;
  });

  await check('F13 tombstone alias: 409 ALIAS_TOMBSTONED dalam 30 hari; back-date 31 hari -> 201 alias sama', async () => {
    const blocked = await postJson('/api/alias', { provider: F13_PROVIDER, alias: F13_EXPIRED_ALIAS });
    expect(blocked.status === 409 && blocked.body?.code === 'ALIAS_TOMBSTONED', `blokir: ${blocked.status} ${blocked.raw.slice(0, 200)}`);
    expect(blocked.body?.detail?.field === 'alias', `detail: ${blocked.raw.slice(0, 200)}`);
    runSql("UPDATE tombstones SET deleted_at = datetime('now', '-31 days') WHERE alias = ?", [F13_EXPIRED_ALIAS]);
    const ok = await postJson('/api/alias', { provider: F13_PROVIDER, alias: F13_EXPIRED_ALIAS });
    expect(ok.status === 201 && ok.body?.alias === F13_EXPIRED_ALIAS, `setelah back-date: ${ok.status} ${ok.raw.slice(0, 200)}`);
    const exists = allSql('SELECT 1 AS x FROM aliases WHERE alias = ?', [F13_EXPIRED_ALIAS]);
    expect(exists.length === 1, 'alias baru tidak tersimpan');
    return `blocked=${blocked.status}/${blocked.body.code} after_backdate=${ok.status} alias=${ok.body.alias}`;
  });

  await check('F13 cron 03:30 purge_once=1: apply sekali lalu purge_once=0; purge_enabled tidak disentuh. purge_enabled=1: tetap 1 sesudah apply', async () => {
    const exp2 = `f13-exp2@${F13_DOMAIN}`;
    const al = await postJson('/api/alias', { provider: F13_PROVIDER, alias: exp2 });
    expect(al.status === 201, `alias exp2: ${al.status} ${al.raw.slice(0, 200)}`);
    runSql("UPDATE aliases SET expires_at = datetime('now', '-1 hour') WHERE alias = ?", [exp2]);
    const ac = await postJson('/api/accounts', { alias: 'f13-acc-throw2@f13.test', provider_slug: F13_PROVIDER, email: 'f13-acc-throw2@f13.test' });
    expect(ac.status === 201, `akun throw2: ${ac.status} ${ac.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-100 days') WHERE id = ?", [ac.body.account.id]);

    // (a) purge_once=1, purge_enabled=0 -> apply sekali; purge_once kembali 0; purge_enabled tetap 0.
    runSql("UPDATE settings SET value = '0' WHERE key = 'purge_enabled'");
    runSql("UPDATE settings SET value = '1' WHERE key = 'purge_once'");
    const beforeDone = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    const res = await runCron('30 3 * * *');
    expect(res.status === 200, `cron once: ${res.status} ${res.raw.slice(0, 200)}`);
    const afterDone = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    expect(afterDone === beforeDone + 1, `purge.done bertambah: ${beforeDone} -> ${afterDone}`);
    const done = allSql("SELECT body FROM events WHERE kind = 'purge.done' ORDER BY rowid DESC LIMIT 1")[0];
    const body = parseJson(done?.body);
    expect(body?.accounts_purged === 1 && body?.aliases_purged === 1, `purge.done body: ${done?.body}`);
    expect(allSql('SELECT 1 AS x FROM aliases WHERE alias = ?', [exp2]).length === 0, 'alias exp2 masih ada');
    expect(allSql('SELECT 1 AS x FROM accounts WHERE id = ?', [ac.body.account.id]).length === 0, 'akun throw2 masih ada');
    const onceAfter = allSql("SELECT value FROM settings WHERE key = 'purge_once'")[0]?.value;
    const enabledAfterOnce = allSql("SELECT value FROM settings WHERE key = 'purge_enabled'")[0]?.value;
    expect(onceAfter === '0', `purge_once harus dikonsumsi: ${onceAfter}`);
    expect(enabledAfterOnce === '0', `purge_enabled tidak boleh berubah: ${enabledAfterOnce}`);

    // (b) purge_enabled=1, purge_once=0 -> apply; purge_enabled TETAP 1 (tidak direset).
    const exp3 = `f13-exp3@${F13_DOMAIN}`;
    const al3 = await postJson('/api/alias', { provider: F13_PROVIDER, alias: exp3 });
    expect(al3.status === 201, `alias exp3: ${al3.status} ${al3.raw.slice(0, 200)}`);
    runSql("UPDATE aliases SET expires_at = datetime('now', '-1 hour') WHERE alias = ?", [exp3]);
    const ac3 = await postJson('/api/accounts', { alias: 'f13-acc-throw3@f13.test', provider_slug: F13_PROVIDER, email: 'f13-acc-throw3@f13.test' });
    expect(ac3.status === 201, `akun throw3: ${ac3.status} ${ac3.raw.slice(0, 200)}`);
    runSql("UPDATE accounts SET state = 'dormant', dormant_at = datetime('now', '-100 days') WHERE id = ?", [ac3.body.account.id]);
    runSql("UPDATE settings SET value = '0' WHERE key = 'purge_once'");
    runSql("UPDATE settings SET value = '1' WHERE key = 'purge_enabled'");
    const beforeDone2 = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    const res2 = await runCron('30 3 * * *');
    expect(res2.status === 200, `cron enabled: ${res2.status} ${res2.raw.slice(0, 200)}`);
    const afterDone2 = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'purge.done'")[0].n;
    expect(afterDone2 === beforeDone2 + 1, `purge.done bertambah (2): ${beforeDone2} -> ${afterDone2}`);
    const enabledAfter = allSql("SELECT value FROM settings WHERE key = 'purge_enabled'")[0]?.value;
    expect(enabledAfter === '1', `purge_enabled tidak boleh direset: ${enabledAfter}`);
    expect(allSql('SELECT 1 AS x FROM aliases WHERE alias = ?', [exp3]).length === 0, 'alias exp3 masih ada');
    expect(allSql('SELECT 1 AS x FROM accounts WHERE id = ?', [ac3.body.account.id]).length === 0, 'akun throw3 masih ada');
    // Kembalikan fixture global ke nonaktif untuk kebersihan run berikut.
    runSql("UPDATE settings SET value = '0' WHERE key = 'purge_enabled'");
    runSql("UPDATE settings SET value = '0' WHERE key = 'purge_once'");
    return `once_trigger: accounts_purged=${body.accounts_purged} aliases_purged=${body.aliases_purged} purge_once_after=${onceAfter} purge_enabled_after=${enabledAfterOnce} | enabled_trigger: purge_enabled_after=${enabledAfter} (tidak direset)`;
  });

  // ================= Fase 14 — M18 backup & DR =================

  const f14 = {};
  const F14_PROVIDER = 'f14-t';
  const F14_ALIAS = 'f14-alias@f05-primary.test';
  const F14_ACC_ALIAS = 'f14-acc@f14.test';
  const F14_STATE_IMPORT = join(ROOT, '.wrangler', 'f14-import-state');
  const F14_STATE_RESTORE = join(ROOT, '.wrangler', 'f14-restore-state');
  const F14_SQL_TMP = join(ROOT, '.wrangler', 'f14-restore.sql');
  const F14_AUX_IMPORT_PORT = 8790;
  const F14_AUX_RESTORE_PORT = 8791;

  async function fetchExportAt(base) {
    const res = await fetch(`${base}/api/export`, { headers: authHeaders() });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      res,
      buf,
      checksum: res.headers.get('x-checksum') ?? '',
      encrypted: res.headers.get('x-export-encrypted') ?? '',
      contentType: res.headers.get('content-type') ?? '',
    };
  }

  async function importAt(base, bytes, checksum) {
    const res = await fetch(`${base}/api/import`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/octet-stream', 'x-checksum': checksum }),
      body: bytes,
    });
    const raw = await res.text();
    return { status: res.status, raw, body: parseJson(raw) };
  }

  function countDiffs(a, b) {
    const diffs = [];
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (Number(a[key] ?? 0) !== Number(b[key] ?? 0)) {
        diffs.push(`${key}:${a[key] ?? 0}!=${b[key] ?? 0}`);
      }
    }
    return diffs;
  }

  await check('F14 fixture: provider f14-t + alias + akun dengan secret vault; ciphertext tersimpan', async () => {
    const p = await postJson('/api/providers', { slug: F14_PROVIDER, name: 'F14 Backup', trial_kind: 'durable', status: 'active', score: 80, window_days: 2 });
    expect(p.status === 201 || p.status === 409, `provider f14: ${p.status} ${p.raw.slice(0, 200)}`);
    if (p.status === 409) {
      const up = await patchJson(`/api/providers/${F14_PROVIDER}`, { status: 'active', score: 80, window_days: 2 });
      expect(up.status === 200, `update f14: ${up.status} ${up.raw.slice(0, 200)}`);
    }
    const al = await postJson('/api/alias', { provider: F14_PROVIDER, alias: F14_ALIAS });
    expect(al.status === 201 && al.body?.alias === F14_ALIAS, `alias f14: ${al.status} ${al.raw.slice(0, 200)}`);
    const acc = await postJson('/api/accounts', { alias: F14_ACC_ALIAS, provider_slug: F14_PROVIDER, email: F14_ACC_ALIAS });
    expect(acc.status === 201 && acc.body?.account?.id, `akun f14: ${acc.status} ${acc.raw.slice(0, 200)}`);
    f14.accountId = acc.body.account.id;
    f14.secrets = acc.body.secrets;
    const row = allSql('SELECT password_ct, totp_secret_ct FROM accounts WHERE id = ?', [f14.accountId])[0];
    expect(row?.password_ct && row.password_ct !== f14.secrets.password && row.totp_secret_ct !== f14.secrets.totp_secret, 'ciphertext vault tidak tersimpan');
    runSql(
      "INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts) VALUES ('f14-smoke', 'f14-m/m1', ?, ?, 1, 200, 11, 10, 5, 0, '', datetime('now'))",
      [F14_PROVIDER, f14.accountId],
    );
    return `provider=${F14_PROVIDER} alias=${F14_ALIAS} account_id=${f14.accountId} password_ct_len=${row.password_ct.length} ciphertext_ok=true`;
  });

  await check('F14 cron tiap jam: objek inc/YYYY-MM-DDTHH.sql + manifest JSON, sha256 manifest = sha256 object = sha256 row', async () => {
    const res = await runCron('0 * * * *');
    expect(res.status === 200, `cron inc: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = allSql("SELECT key, size, sha256, created_at, kind, drill_at FROM backups WHERE kind = 'inc' ORDER BY created_at DESC, key DESC LIMIT 1")[0];
    expect(row && /^inc\/\d{4}-\d{2}-\d{2}T\d{2}\.sql$/.test(row.key), `row inc: ${JSON.stringify(row)}`);
    const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(row.key)}`);
    expect(obj.status === 200 && obj.body?.exists === true, `objek inc tidak ada: ${obj.raw.slice(0, 240)}`);
    expect(obj.body.sha256 === row.sha256 && obj.body.metadata_sha256 === row.sha256 && obj.body.bytes === row.size, `sha/ukuran objek beda: ${JSON.stringify({ obj: obj.body, row })}`);
    expect(obj.body.encrypted === true && typeof obj.body.text === 'string' && obj.body.text.includes('INSERT INTO "accounts"'), `payload inc harus terenkripsi & terdekripsi saat dibaca: ${obj.raw.slice(0, 200)}`);
    const incPlainBytes = Buffer.byteLength(obj.body.text, 'utf8');
    expect(row.size === incPlainBytes + 48, `ukuran ciphertext != plaintext+magic+salt+nonce+tag: ${row.size} vs ${incPlainBytes + 48}`);
    const man = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(`${row.key}.manifest.json`)}`);
    expect(man.status === 200 && man.body?.exists === true && man.body?.json, `manifest tidak ada: ${man.raw.slice(0, 240)}`);
    const m = man.body.json;
    expect(m.format === 'aliasfarm-backup-manifest/v2' && m.kind === 'inc' && m.key === row.key, `manifest header: ${man.raw.slice(0, 240)}`);
    expect(m.encrypted === true && m.crypto === 'aes-256-gcm' && m.nonce_bytes === 12, `manifest enkripsi: ${JSON.stringify({ encrypted: m.encrypted, crypto: m.crypto, nonce_bytes: m.nonce_bytes })}`);
    expect(Array.isArray(m.files) && m.files.length === 1 && m.files[0].key === row.key && m.files[0].sha256 === row.sha256 && m.files[0].size === row.size, `manifest files: ${JSON.stringify(m.files)}`);
    expect(m.total_files === 1 && m.total_bytes === row.size && man.body.sha256 === man.body.metadata_sha256, `manifest total: ${JSON.stringify({ total_files: m.total_files, total_bytes: m.total_bytes, size: row.size })}`);
    expect(typeof m.tables === 'number' && m.tables === 31 && m.row_counts && Object.keys(m.row_counts).length === 31, `manifest tables: ${m.tables}/${Object.keys(m.row_counts ?? {}).length}`);
    f14.incKey = row.key;
    return `key=${row.key} kind=${row.kind} size=${row.size} sha256=${row.sha256.slice(0, 16)}… encrypted=true plain_plus_48=true object_sha_match=true manifest_sha_match=true manifest_kind=${m.kind} manifest_tables=${m.tables} total_bytes=${m.total_bytes}`;
  });

  await check('F14 cron 04:00: objek backup/YYYY-MM-DD.sql kind=full + manifest, sha256 cocok', async () => {
    const res = await runCron('0 4 * * *');
    expect(res.status === 200, `cron full: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = allSql("SELECT key, size, sha256, created_at, kind, drill_at FROM backups WHERE kind = 'full' ORDER BY created_at DESC, key DESC LIMIT 1")[0];
    expect(row && /^backup\/\d{4}-\d{2}-\d{2}\.sql$/.test(row.key), `row full: ${JSON.stringify(row)}`);
    expect(row.kind === 'full', `kind harus full: ${row.kind}`);
    const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(row.key)}`);
    expect(obj.status === 200 && obj.body?.exists === true, `objek full tidak ada: ${obj.raw.slice(0, 240)}`);
    expect(obj.body.sha256 === row.sha256 && obj.body.metadata_sha256 === row.sha256 && obj.body.bytes === row.size, `sha/ukuran full beda`);
    expect(obj.body.encrypted === true && typeof obj.body.text === 'string' && obj.body.text.includes('INSERT INTO "accounts"'), 'payload full harus terenkripsi');
    const fullPlainBytes = Buffer.byteLength(obj.body.text, 'utf8');
    expect(row.size === fullPlainBytes + 48, `ukuran ciphertext full != plaintext+48: ${row.size} vs ${fullPlainBytes + 48}`);
    const man = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(`${row.key}.manifest.json`)}`);
    const m = man.body?.json;
    expect(man.status === 200 && man.body?.exists === true && m?.kind === 'full' && m?.key === row.key, `manifest full: ${man.raw.slice(0, 240)}`);
    expect(m.format === 'aliasfarm-backup-manifest/v2' && m.encrypted === true && m.crypto === 'aes-256-gcm' && m.nonce_bytes === 12, `manifest full enkripsi: ${JSON.stringify({ format: m.format, encrypted: m.encrypted })}`);
    expect(m.files?.length === 1 && m.files[0].sha256 === row.sha256 && m.files[0].size === row.size && m.total_bytes === row.size, `manifest full files: ${JSON.stringify(m.files)}`);
    f14.fullKey = row.key;
    return `key=${row.key} kind=${row.kind} size=${row.size} sha256=${row.sha256.slice(0, 16)}… encrypted=true plain_plus_48=true manifest_kind=${m.kind} manifest_tables=${m.tables} sha_match=true`;
  });

  await check('F14 GET /api/export: payload AES-GCM 31 tabel, x-checksum SHA-256 ciphertext, row_counts = hitungan DB', async () => {
    const exp = await fetchExportAt(BASE);
    expect(exp.res.status === 200, `export status: ${exp.res.status}`);
    expect(exp.contentType.includes('application/octet-stream') && exp.encrypted === 'aes-256-gcm', `header export: ${exp.contentType} encrypted=${exp.encrypted}`);
    expect(/^[0-9a-f]{64}$/.test(exp.checksum), `x-checksum tidak valid: ${exp.checksum}`);
    const computed = createHash('sha256').update(exp.buf).digest('hex');
    expect(computed === exp.checksum, `x-checksum tidak sama dengan SHA-256 ciphertext: ${computed} != ${exp.checksum}`);
    expect(!exp.buf.includes(f14.secrets.password), 'plaintext password bocor di body export terenkripsi');
    const decoded = decryptBackupBytes(exp.buf).toString('utf8');
    const payload = parseJson(decoded);
    expect(payload?.format === 'aliasfarm-export/v2' && payload?.tables && typeof payload.tables === 'object', `payload: ${decoded.slice(0, 200)}`);
    const tables = Object.keys(payload.tables);
    expect(tables.length === 31 && payload.row_counts && Object.keys(payload.row_counts).length === 31, `jumlah tabel export: ${tables.length}`);
    expect(!tables.includes('d1_migrations'), 'd1_migrations ikut terekspor');
    const accRow = allSql('SELECT password_ct, totp_secret_ct FROM accounts WHERE id = ?', [f14.accountId])[0];
    const expAcc = payload.tables.accounts?.find((r) => Number(r.id) === f14.accountId);
    expect(expAcc && expAcc.password_ct === accRow.password_ct && expAcc.totp_secret_ct === accRow.totp_secret_ct, 'ciphertext berubah di export');
    expect(expAcc.password_ct !== f14.secrets.password && !decoded.includes(f14.secrets.password), 'plaintext password bocor di payload export');
    for (const table of tables) {
      const n = Number(allSql(`SELECT COUNT(*) AS n FROM "${table}"`)[0].n);
      expect(Number(payload.row_counts[table]) === n && payload.tables[table].length === n, `row_counts ${table}: ${payload.row_counts[table]} vs ${n}`);
    }
    f14.exportBytes = exp.buf;
    f14.exportChecksum = exp.checksum;
    f14.exportCounts = payload.row_counts;
    const totalRows = Object.values(payload.row_counts).reduce((a, b) => a + Number(b), 0);
    return `status=200 bytes=${exp.buf.length} tables=${tables.length} total_rows=${totalRows} checksum=${exp.checksum.slice(0, 16)}… checksum_match=true encrypted=true ciphertext_utuh=true plaintext_bocor=false`;
  });

  await check('F14 export -> import ke DB kosong: 31 tabel, row_counts identik, satu reveal sama; import kedua tidak mengubah jumlah', async () => {
    prepareEmptyState(F14_STATE_IMPORT);
    const aux = startAuxDev(F14_AUX_IMPORT_PORT, F14_STATE_IMPORT);
    try {
      await waitForHealthAt(aux.base);
      const first = await importAt(aux.base, f14.exportBytes, f14.exportChecksum);
      expect(first.status === 200 && first.body?.imported === true, `import pertama: ${first.status} ${first.raw.slice(0, 300)}`);
      expect(first.body.tables === 31 && first.body.checksum === f14.exportChecksum, `import header: ${JSON.stringify({ tables: first.body.tables, checksum: first.body.checksum })}`);
      const diffs1 = countDiffs(f14.exportCounts, first.body.row_counts ?? {});
      expect(diffs1.length === 0, `row_counts beda: ${diffs1.slice(0, 5).join(', ')}`);
      const sqlCounts1 = sqliteRowCounts(F14_STATE_IMPORT).counts;
      const diffsSql = countDiffs(f14.exportCounts, sqlCounts1);
      expect(diffsSql.length === 0, `sqlite counts beda: ${diffsSql.slice(0, 5).join(', ')}`);
      const total1 = Object.values(first.body.row_counts).reduce((a, b) => a + Number(b), 0);

      const rev = await fetch(`${aux.base}/api/accounts/${f14.accountId}/reveal?field=password`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: '{}',
      });
      const revRaw = await rev.text();
      const revBody = parseJson(revRaw);
      expect(rev.status === 200 && revBody?.password === f14.secrets.password, `reveal DB hasil import: ${rev.status} ${revRaw.slice(0, 200)}`);

      const second = await importAt(aux.base, f14.exportBytes, f14.exportChecksum);
      expect(second.status === 200 && second.body?.imported === true, `import kedua: ${second.status} ${second.raw.slice(0, 240)}`);
      const diffs2 = countDiffs(f14.exportCounts, second.body.row_counts ?? {});
      expect(diffs2.length === 0, `import kedua mengubah jumlah: ${diffs2.slice(0, 5).join(', ')}`);
      const sqlCounts2 = sqliteRowCounts(F14_STATE_IMPORT).counts;
      const diffsSql2 = countDiffs(f14.exportCounts, sqlCounts2);
      expect(diffsSql2.length === 0, `sqlite counts setelah import kedua beda: ${diffsSql2.slice(0, 5).join(', ')}`);

      // Checksum salah: ciphertext diubah 1 byte tapi header tetap checksum lama.
      const tampered = Buffer.from(f14.exportBytes);
      tampered[tampered.length - 1] ^= 0xff;
      const wrong = await importAt(aux.base, tampered, f14.exportChecksum);
      expect(wrong.status === 422 && wrong.body?.code === 'CHECKSUM_MISMATCH', `checksum salah: ${wrong.status} ${wrong.raw.slice(0, 240)}`);
      const afterWrongSql = sqliteRowCounts(F14_STATE_IMPORT).counts;
      const diffsWrong = countDiffs(f14.exportCounts, afterWrongSql);
      expect(diffsWrong.length === 0, `baris berubah saat checksum salah: ${diffsWrong.slice(0, 5).join(', ')}`);
      const auxExp = await fetchExportAt(aux.base);
      const auxPayload = parseJson(decryptBackupBytes(auxExp.buf).toString('utf8'));
      expect(!auxPayload.tables.settings.some((r) => r.key === 'f14-ghost'), 'baris ghost tertulis walau checksum salah');
      // Checksum benar tapi ciphertext rusak (tag GCM gagal) -> 422 DECRYPT_FAILED, tetap tanpa tulis.
      const tamperedChecksum = createHash('sha256').update(tampered).digest('hex');
      const badGcm = await importAt(aux.base, tampered, tamperedChecksum);
      expect(badGcm.status === 422 && badGcm.body?.code === 'DECRYPT_FAILED', `GCM rusak: ${badGcm.status} ${badGcm.raw.slice(0, 200)}`);
      const afterBadGcm = sqliteRowCounts(F14_STATE_IMPORT).counts;
      const diffsBadGcm = countDiffs(f14.exportCounts, afterBadGcm);
      expect(diffsBadGcm.length === 0, `baris berubah saat dekripsi gagal: ${diffsBadGcm.slice(0, 5).join(', ')}`);
      return `import1_status=${first.status} tables=${first.body.tables} rows=${total1} diffs=0 reveal_sama=true import2_status=${second.status} rows_after_import2=${Object.values(second.body.row_counts).reduce((a, b) => a + Number(b), 0)} wrong_checksum=${wrong.status}/${wrong.body.code} bad_gcm=${badGcm.status}/${badGcm.body.code} ghost_written=false`;
    } finally {
      stopAuxDev(aux.child);
      await waitForAuxExit(aux.child);
      await sleep(500);
    }
  });

  await check('F14 retensi: backup inc 8 hari & full 31 hari dipangkas (objek+manifest+baris), backup segar tetap', async () => {
    const oldIncAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const oldFullAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const seedInc = await postJson(`/api/backup?kind=inc&at=${encodeURIComponent(oldIncAt.toISOString())}&prune=0`, {});
    expect(seedInc.status === 200 && seedInc.body?.kind === 'inc', `seed inc lama: ${seedInc.status} ${seedInc.raw.slice(0, 200)}`);
    const oldIncKey = seedInc.body.key;
    const seedFull = await postJson(`/api/backup?kind=full&at=${encodeURIComponent(oldFullAt.toISOString())}&prune=0`, {});
    expect(seedFull.status === 200 && seedFull.body?.kind === 'full', `seed full lama: ${seedFull.status} ${seedFull.raw.slice(0, 200)}`);
    const oldFullKey = seedFull.body.key;
    const beforeInc = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(oldIncKey)}`);
    const beforeFull = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(oldFullKey)}`);
    expect(beforeInc.body?.exists === true && beforeFull.body?.exists === true, 'objek lama harus ada sebelum prune');

    const res = await runCron('0 * * * *');
    expect(res.status === 200, `cron prune: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(allSql('SELECT 1 AS x FROM backups WHERE key = ?', [oldIncKey]).length === 0, `baris inc lama tersisa: ${oldIncKey}`);
    expect(allSql('SELECT 1 AS x FROM backups WHERE key = ?', [oldFullKey]).length === 0, `baris full lama tersisa: ${oldFullKey}`);
    for (const key of [oldIncKey, oldFullKey]) {
      const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(key)}`);
      const man = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(`${key}.manifest.json`)}`);
      expect(obj.body?.exists === false && man.body?.exists === false, `objek/manifest lama masih ada: ${key}`);
    }
    const freshInc = allSql("SELECT key FROM backups WHERE kind = 'inc' ORDER BY created_at DESC, key DESC LIMIT 1")[0];
    const freshObj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(freshInc.key)}`);
    expect(freshObj.body?.exists === true, 'backup inc segar hilang');
    const done = parseJson(allSql("SELECT body FROM events WHERE kind = 'backup.done' ORDER BY rowid DESC LIMIT 1")[0]?.body);
    expect(Number(done?.pruned_inc) >= 1 && Number(done?.pruned_full) >= 1, `event prune: ${JSON.stringify(done)}`);
    return `old_inc=${oldIncKey} (8 hari) prune=true | old_full=${oldFullKey} (31 hari) prune=true | fresh_inc=${freshInc.key} tetap_ada=true pruned_inc=${done.pruned_inc} pruned_full=${done.pruned_full}`;
  });

  await check('F14 drill restore dari file backup full ke DB kosong: 31 tabel row_counts cocok manifest, satu reveal sama, drill_at terisi', async () => {
    const fullRow = allSql("SELECT key, size, sha256 FROM backups WHERE kind = 'full' ORDER BY created_at DESC, key DESC LIMIT 1")[0];
    expect(fullRow && f14.fullKey && fullRow.key === f14.fullKey, `backup full acuan: ${JSON.stringify(fullRow)}`);
    const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(fullRow.key)}`);
    expect(obj.status === 200 && obj.body?.exists === true && obj.body.sha256 === fullRow.sha256, 'objek SQL backup tidak cocok');
    expect(typeof obj.body.text === 'string' && obj.body.text.includes('INSERT INTO "accounts"'), 'teks SQL backup tidak valid');
    const man = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(`${fullRow.key}.manifest.json`)}`);
    const manifest = man.body?.json;
    expect(manifest?.row_counts && Object.keys(manifest.row_counts).length === 31, 'manifest row_counts tidak lengkap');
    // Fase 15 follow-up: verifikasi sha256 eksplisit SEBELUM restore, terpisah dari assertion import.
    const drillShaOk =
      obj.body.sha256 === fullRow.sha256 &&
      manifest?.files?.[0]?.sha256 === fullRow.sha256 &&
      manifest?.files?.[0]?.size === fullRow.size;
    expect(drillShaOk, `sha256 drill mismatch: obj=${obj.body.sha256} row=${fullRow.sha256} manifest=${manifest?.files?.[0]?.sha256}`);

    prepareEmptyState(F14_STATE_RESTORE);
    writeFileSync(F14_SQL_TMP, obj.body.text, 'utf8');
    executeSqlFile(F14_STATE_RESTORE, F14_SQL_TMP);
    const restored = sqliteRowCounts(F14_STATE_RESTORE);
    expect(restored.tables.length === 31, `tabel hasil restore: ${restored.tables.length}`);
    const diffs = countDiffs(manifest.row_counts, restored.counts);
    expect(diffs.length === 0, `row_counts hasil restore beda manifest: ${diffs.slice(0, 5).join(', ')}`);

    const aux = startAuxDev(F14_AUX_RESTORE_PORT, F14_STATE_RESTORE);
    try {
      await waitForHealthAt(aux.base);
      const rev = await fetch(`${aux.base}/api/accounts/${f14.accountId}/reveal?field=password`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: '{}',
      });
      const revRaw = await rev.text();
      const revBody = parseJson(revRaw);
      expect(rev.status === 200 && revBody?.password === f14.secrets.password, `reveal hasil drill: ${rev.status} ${revRaw.slice(0, 200)}`);
    } finally {
      stopAuxDev(aux.child);
      await waitForAuxExit(aux.child);
      await sleep(500);
    }

    const marked = await postJson('/api/internal/backup-drill', { key: fullRow.key, sha256: fullRow.sha256 });
    expect(marked.status === 200 && typeof marked.body?.drill_at === 'string' && marked.body.drill_at.length > 0, `backup-drill: ${marked.status} ${marked.raw.slice(0, 200)}`);
    const dbRow = allSql('SELECT drill_at FROM backups WHERE key = ?', [fullRow.key])[0];
    expect(dbRow?.drill_at === marked.body.drill_at, `drill_at DB beda: ${JSON.stringify(dbRow)}`);
    f14.drillAt = dbRow.drill_at;
    const totalRows = Object.values(manifest.row_counts).reduce((a, b) => a + Number(b), 0);
    return `file=${fullRow.key} restored_tables=${restored.tables.length} total_rows=${totalRows} counts_match_manifest=true reveal_sama=true drill_at=${dbRow.drill_at}`;
  });

  rmSync(F14_STATE_IMPORT, { recursive: true, force: true });
  rmSync(F14_STATE_RESTORE, { recursive: true, force: true });
  rmSync(F14_SQL_TMP, { force: true });

  // ================= Fase 15 — M2 domain pool + policy backup/DR =================

  const f15 = {};
  const F15_PROVIDER = 'f15-p';
  const F15_PRIMARY = 'f15-primary.test';
  const F15_STANDBY = 'f15-standby.test';

  // State domain deterministik: semua domain lama di-retire supaya role bebas.
  runSql("UPDATE domains SET retired_at = datetime('now') WHERE retired_at IS NULL");
  const f15Prov = await postJson('/api/providers', { slug: F15_PROVIDER, name: 'F15 Pool', status: 'active', score: 80, window_days: 30 });
  expect(f15Prov.status === 201, `provider f15: ${f15Prov.status} ${f15Prov.raw.slice(0, 200)}`);

  await check('F15 POST /api/domains validasi: format salah -> 422 VALIDATION field=domain; duplikat -> 409 CONFLICT field=domain', async () => {
    const bad1 = await postJson('/api/domains', { domain: 'bukan domain!', role: 'primary' });
    expect(bad1.status === 422 && bad1.body?.code === 'VALIDATION' && bad1.body?.detail?.field === 'domain', `format salah: ${bad1.status} ${bad1.raw.slice(0, 200)}`);
    const bad2 = await postJson('/api/domains', { domain: 'f15-bad-.test' });
    expect(bad2.status === 422 && bad2.body?.detail?.field === 'domain', `format salah 2: ${bad2.status} ${bad2.raw.slice(0, 200)}`);
    const created = await postJson('/api/domains', { domain: 'F15-Primary.Test.', role: 'primary' });
    expect(created.status === 201 && created.body?.domain?.domain === F15_PRIMARY && created.body.domain.role === 'primary', `buat primary: ${created.status} ${created.raw.slice(0, 200)}`);
    const dup = await postJson('/api/domains', { domain: F15_PRIMARY, role: 'standby' });
    expect(dup.status === 409 && dup.body?.code === 'CONFLICT' && dup.body?.detail?.field === 'domain', `duplikat: ${dup.status} ${dup.raw.slice(0, 200)}`);
    return `bad_format=${bad1.status}/${bad1.body.code}/field=${bad1.body.detail.field} bad2=${bad2.status} created=${created.status} normalized=${created.body.domain.domain} duplicate=${dup.status}/${dup.body.code}/field=${dup.body.detail.field}`;
  });

  await check('F15 tanpa MX: check -> mx_ok=0 health=down event domain.mx_fail, tidak dipilih, alias -> 503 NO_DOMAIN; cron 6 jam tidak menggandakan event', async () => {
    const beforeFail = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.mx_fail' AND ref = ?", [F15_PRIMARY])[0].n;
    const chk = await postJson(`/api/domains/${F15_PRIMARY}/check`, {});
    expect(chk.status === 200, `check: ${chk.status} ${chk.raw.slice(0, 240)}`);
    expect(chk.body?.mx_ok === false && chk.body?.health === 'down', `hasil check: ${chk.raw.slice(0, 240)}`);
    expect(Array.isArray(chk.body?.records) && chk.body.records.length === 0, `records harus kosong: ${chk.raw.slice(0, 200)}`);
    const row = allSql('SELECT mx_ok, health, last_ok FROM domains WHERE domain = ?', [F15_PRIMARY])[0];
    expect(row?.mx_ok === 0 && row.health === 'down' && row.last_ok === null, `row tersimpan: ${JSON.stringify(row)}`);
    const failAfter = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.mx_fail' AND ref = ?", [F15_PRIMARY])[0].n;
    expect(failAfter === beforeFail + 1, `event mx_fail: ${beforeFail} -> ${failAfter}`);
    const alias = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(alias.status === 503 && alias.body?.code === 'NO_DOMAIN', `alias tanpa domain sehat: ${alias.status} ${alias.raw.slice(0, 200)}`);
    const cron = await runCron('0 */6 * * *');
    expect(cron.status === 200, `cron 6 jam: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const failCron = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.mx_fail' AND ref = ?", [F15_PRIMARY])[0].n;
    expect(failCron === failAfter, `event mx_fail berulang saat sudah down: ${failAfter} -> ${failCron}`);
    const rowAfterCron = allSql('SELECT mx_ok, health FROM domains WHERE domain = ?', [F15_PRIMARY])[0];
    expect(rowAfterCron.mx_ok === 0 && rowAfterCron.health === 'down', `state pasca cron: ${JSON.stringify(rowAfterCron)}`);
    return `check=${chk.status} mx_ok=${chk.body.mx_ok} health=${chk.body.health} last_ok=null mx_fail=${failAfter - beforeFail} alias=${alias.status}/${alias.body.code} cron=${cron.status} mx_fail_pasca_cron=${failCron}`;
  });

  await check('F15 fallback standby: semua primary down + standby sehat -> alias di standby, event domain.degraded dedupe 1 jam', async () => {
    const st = await postJson('/api/domains', { domain: F15_STANDBY, role: 'standby' });
    expect(st.status === 201 && st.body?.domain?.role === 'standby', `buat standby: ${st.status} ${st.raw.slice(0, 200)}`);
    markHealthy([F15_STANDBY]);
    const before = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.degraded' AND ref = ?", [F15_STANDBY])[0].n;
    const a1 = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(a1.status === 201, `alias 1: ${a1.status} ${a1.raw.slice(0, 240)}`);
    expect(String(a1.body?.alias).endsWith(`@${F15_STANDBY}`), `alias 1 bukan di standby: ${a1.body?.alias}`);
    const after1 = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.degraded' AND ref = ?", [F15_STANDBY])[0].n;
    expect(after1 === before + 1, `event degraded setelah alias 1: ${before} -> ${after1}`);
    const a2 = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(a2.status === 201 && String(a2.body?.alias).endsWith(`@${F15_STANDBY}`), `alias 2: ${a2.status} ${a2.raw.slice(0, 240)}`);
    const after2 = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.degraded' AND ref = ?", [F15_STANDBY])[0].n;
    expect(after2 === after1, `dedupe 1 jam gagal: ${after1} -> ${after2}`);
    const evBody = parseJson(allSql("SELECT body FROM events WHERE kind = 'domain.degraded' AND ref = ? ORDER BY rowid DESC LIMIT 1", [F15_STANDBY])[0]?.body);
    expect(evBody?.dedupe_window === '1h' && evBody?.reason === 'primary_tidak_tersedia', `body event degraded: ${JSON.stringify(evBody)}`);
    // Backdate event > 1 jam lalu alias baru -> insiden baru dicatat.
    runSql("UPDATE events SET created_at = datetime('now', '-2 hours') WHERE kind = 'domain.degraded' AND ref = ?", [F15_STANDBY]);
    const a3 = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(a3.status === 201, `alias 3: ${a3.status} ${a3.raw.slice(0, 200)}`);
    const after3 = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.degraded' AND ref = ?", [F15_STANDBY])[0].n;
    expect(after3 === after1 + 1, `event setelah window lewat: ${after1} -> ${after3}`);
    f15.aliasOld = a1.body.alias;
    return `alias1=${a1.body.alias} alias2=${a2.body.alias} domain_degraded=${after1 - before} dedupe_1h=true event_pasca_2h=${after3}`;
  });

  await check('F15 domain retired: tidak dipakai alias baru (503 lalu primary), inbox alias lama di domain retired tetap menerima OTP', async () => {
    const retired = await patchJson(`/api/domains/${F15_STANDBY}`, { retired_at: '2026-01-02 00:00:00' });
    expect(retired.status === 200 && retired.body?.domain?.retired_at === '2026-01-02 00:00:00', `retire standby: ${retired.status} ${retired.raw.slice(0, 200)}`);
    const none = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(none.status === 503 && none.body?.code === 'NO_DOMAIN', `standby retired masih dipilih: ${none.status} ${none.raw.slice(0, 200)}`);
    markHealthy([F15_PRIMARY]);
    const created = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(created.status === 201 && String(created.body?.alias).endsWith(`@${F15_PRIMARY}`), `alias harus di primary aktif: ${created.status} ${created.raw.slice(0, 240)}`);
    // Alias lama di domain retired tetap hidup untuk email masuk.
    const sent = await sendAndLog({
      from: 'noreply@f15-provider.test',
      to: [f15.aliasOld],
      subject: 'Kode masuk',
      text: 'OTP 551122 berlaku 5 menit',
    });
    expect(sent.status === 200 && sent.forwarded === false, `email ke alias lama: ${sent.status} forwarded=${sent.forwarded} ${sent.raw.slice(0, 200)}`);
    const otpRows = allSql('SELECT code, score FROM otps WHERE alias = ?', [f15.aliasOld]);
    expect(otpRows.length === 1 && otpRows[0].code === '551122', `otp alias retired: ${JSON.stringify(otpRows)}`);
    const otpApi = await getJson(`/api/otp/${encodeURIComponent(f15.aliasOld)}`);
    expect(otpApi.status === 200 && otpApi.body?.code === '551122', `GET otp alias retired: ${otpApi.status} ${otpApi.raw.slice(0, 200)}`);
    return `retired_at=${retired.body.domain.retired_at} alias_baru_domain=${String(created.body.alias).split('@')[1]} retired_dipakai=false otp_domain_retired=551122 inbox_alive=true`;
  });

  await check('F15 MX pulih: domain dicek manual -> mx_ok=1 health=ok last_ok, event domain.mx_ok, dipakai lagi untuk alias', async () => {
    runSql("UPDATE domains SET retired_at = datetime('now') WHERE retired_at IS NULL");
    const gm = await postJson('/api/domains', { domain: 'gmail.com', role: 'primary' });
    expect(gm.status === 201, `daftar gmail.com: ${gm.status} ${gm.raw.slice(0, 200)}`);
    // Simulasikan kondisi pernah down, lalu MX pulih.
    runSql("UPDATE domains SET mx_ok = 0, health = 'down' WHERE domain = 'gmail.com'");
    const beforeOk = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.mx_ok' AND ref = 'gmail.com'")[0].n;
    const chk = await postJson('/api/domains/gmail.com/check', {});
    expect(chk.status === 200, `check gmail: ${chk.status} ${chk.raw.slice(0, 240)}`);
    if (chk.body?.mx_ok !== true) {
      return `SKIP: MX gmail.com tidak terbaca (DoH tidak tersedia) health=${chk.body?.health} dns_status=${chk.body?.dns_status}`;
    }
    expect(chk.body.health === 'ok' && typeof chk.body.last_ok === 'string' && chk.body.last_ok.length > 0, `hasil check: ${chk.raw.slice(0, 240)}`);
    expect(Array.isArray(chk.body.records) && chk.body.records.length > 0, 'records MX kosong');
    const afterOk = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain.mx_ok' AND ref = 'gmail.com'")[0].n;
    expect(afterOk === beforeOk + 1, `event mx_ok: ${beforeOk} -> ${afterOk}`);
    const row = allSql("SELECT mx_ok, health, last_ok FROM domains WHERE domain = 'gmail.com'")[0];
    expect(row.mx_ok === 1 && row.health === 'ok' && typeof row.last_ok === 'string', `row pulih: ${JSON.stringify(row)}`);
    const created = await postJson('/api/alias', { provider: F15_PROVIDER });
    expect(created.status === 201 && String(created.body?.alias).endsWith('@gmail.com'), `alias pasca pulih: ${created.status} ${created.raw.slice(0, 240)}`);
    return `mx_ok=true health=ok last_ok=${row.last_ok} records=${chk.body.records.length} domain_mx_ok=${afterOk - beforeOk} alias=${created.body.alias}`;
  });

  await check('F15 backup policy: inc <= 5MB tanpa event backup.large; inc > 5MB -> event backup.large; sha256 = SHA-256 ciphertext', async () => {
    const before = allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'backup.large'")[0].n;
    expect(before === 0, `backup.large sudah ada sebelum tes: ${before}`);
    const bigValue = 'x'.repeat(5_500_000);
    runSql('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['f14-big', bigValue]);
    const bigAt = new Date().toISOString();
    const res = await postJson(`/api/backup?kind=inc&at=${encodeURIComponent(bigAt)}&prune=0`, {});
    expect(res.status === 200 && res.body?.kind === 'inc', `backup besar: ${res.status} ${res.raw.slice(0, 200)}`);
    expect(res.body.size > 5 * 1024 * 1024, `ukuran inc tidak > 5MB: ${res.body.size}`);
    const evs = allSql("SELECT ref, body FROM events WHERE kind = 'backup.large' ORDER BY rowid ASC");
    expect(evs.length === 1, `event backup.large=${evs.length}`);
    // Fase 15 follow-up: backup ulang dengan key sama di hari yang sama -> tetap 1 event (dedupe harian).
    const resAgain = await postJson(`/api/backup?kind=inc&at=${encodeURIComponent(bigAt)}&prune=0`, {});
    expect(resAgain.status === 200 && resAgain.body?.key === res.body.key, `backup ulang: ${resAgain.status} key=${resAgain.body?.key}`);
    const evsAgain = allSql("SELECT ref FROM events WHERE kind = 'backup.large' ORDER BY rowid ASC");
    expect(evsAgain.length === 1, `dedupe backup.large gagal: ${evsAgain.length}`);
    const evBody = parseJson(evs[0].body);
    expect(evs[0].ref === res.body.key && evBody?.kind === 'inc' && evBody?.threshold === 5 * 1024 * 1024 && evBody?.size === res.body.size, `body backup.large: ${evs[0].body}`);
    // sha256 yang dicatat adalah SHA-256 ciphertext, bukan plaintext SQL.
    const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(resAgain.body.key)}&text=0`);
    expect(obj.status === 200 && obj.body?.sha256 === resAgain.body.sha256 && obj.body?.encrypted === true, `objek backup besar: ${obj.raw.slice(0, 240)}`);
    expect(/^[0-9a-f]{64}$/.test(resAgain.body.sha256), `sha256 tidak valid: ${resAgain.body.sha256}`);
    runSql('DELETE FROM settings WHERE key = ?', ['f14-big']);
    return `inc_size=${res.body.size} threshold=${evBody.threshold} event_backup_large=1 key=${res.body.key} sha256_ciphertext_match=true dedupe_harian=true`;
  });

  // ---------- Fase 15 follow-up: HKDF backup key, v1 compat ----------

  await check('F15-fu salt HKDF acak 16 byte di settings.backup_salt (sekali) + kunci beda dari vault key; export v2 terdekripsi dengan kunci HKDF', async () => {
    const vaultKey = readDevVars(ROOT).VAULT_KEY ?? '';
    const exp = await fetchExportAt(BASE);
    expect(exp.res.status === 200, `export status: ${exp.res.status}`);
    const saltHex = backupSaltHex();
    expect(typeof saltHex === 'string' && /^[0-9a-f]{32}$/.test(saltHex), `backup_salt tidak valid: ${saltHex}`);
    expect(saltHex !== 'aliasfarm-backup-v2', 'salt masih salt tetap lama');
    const hkdfBytes = backupKeyBytesHkdf(saltHex);
    const vaultBytes = createHash('sha256').update(`aliasfarm:vault:v1:${vaultKey}`).digest();
    const hkdfHex = hkdfBytes.subarray(0, 8).toString('hex');
    const vaultHex = vaultBytes.subarray(0, 8).toString('hex');
    expect(hkdfHex !== vaultHex, `kunci backup sama dengan vault key: ${hkdfHex}`);
    // Bukti: envelope v3 ("AFB3" + salt 16 byte + nonce) terdekripsi dengan kunci HKDF(salt acak).
    const envSaltHex = backupEnvelopeSaltHex(exp.buf);
    expect(envSaltHex === saltHex, `salt envelope (${envSaltHex}) != settings.backup_salt (${saltHex})`);
    const parsed = parseJson(decryptBackupBytes(exp.buf).toString('utf8'));
    expect(parsed?.tables && typeof parsed.tables === 'object', 'export tidak terdekripsi dengan HKDF');
    // Salt dibuat sekali: export berikutnya tidak mengubah settings.backup_salt.
    const exp2 = await fetchExportAt(BASE);
    expect(exp2.res.status === 200, `export kedua status: ${exp2.res.status}`);
    const saltAgain = backupSaltHex();
    expect(saltAgain === saltHex, `backup_salt berubah: ${saltHex} -> ${saltAgain}`);
    const parsed2 = parseJson(decryptBackupBytes(exp2.buf).toString('utf8'));
    expect(parsed2?.tables && typeof parsed2.tables === 'object', 'export kedua tidak terdekripsi dengan salt yang sama');
    return `salt_hex=${saltHex} salt_bytes=${saltHex.length / 2} salt_stabil=true hkdf_key_8byte=${hkdfHex} vault_key_8byte=${vaultHex} beda=true info=${BACKUP_HKDF_INFO} export_hkdf_ok=true`;
  });

  await check('F15-fu v1 backward compat: import payload JSON polos tanpa dekripsi -> 200 imported=true encrypted=false', async () => {
    const v1Payload = JSON.stringify({
      format: 'aliasfarm-export/v1',
      created_at: new Date().toISOString(),
      tables: { settings: [{ key: 'f15-v1', value: 'ok' }] },
      row_counts: { settings: 1 },
    });
    const buf = Buffer.from(v1Payload, 'utf8');
    const checksum = createHash('sha256').update(buf).digest('hex');
    const res = await importAt(BASE, buf, checksum);
    expect(res.status === 200 && res.body?.imported === true, `import v1: ${res.status} ${res.raw.slice(0, 240)}`);
    expect(res.body.encrypted === false && res.body.tables === 1 && res.body.rows === 1, `import v1 hasil: ${res.raw.slice(0, 240)}`);
    const row = allSql("SELECT value FROM settings WHERE key = 'f15-v1'")[0];
    expect(row?.value === 'ok', `baris v1 tidak tersimpan: ${JSON.stringify(row)}`);
    return `format=v1 bytes=${buf.length} status=${res.status} imported=${res.body.imported} encrypted=${res.body.encrypted} tables=${res.body.tables} rows=${res.body.rows} settings_f15_v1=${row.value}`;
  });

  await check('F15-fu v1 file tanpa manifest.crypto: backup-check baca plaintext (dekripsi dilewati), sha256 cocok, drill ditandai', async () => {
    const key = 'inc/f15-v1.sql';
    const plainText = '-- aliasfarm SQL dump v1 (plaintext)\nDELETE FROM "settings";\nINSERT INTO "settings" ("key", "value") VALUES (\'f15-v1\', \'ok\');\n';
    const bytes = Buffer.from(plainText, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    runSql("DELETE FROM backups WHERE key = ?", [key]);
    runSql(
      "INSERT INTO backups (key, size, sha256, created_at, kind, drill_at) VALUES (?, ?, ?, datetime('now'), 'inc', NULL)",
      [key, bytes.length, sha256],
    );
    const putPayload = await postJson('/api/internal/backup-put', { key, text: plainText });
    expect(putPayload.status === 200, `put payload v1: ${putPayload.status} ${putPayload.raw.slice(0, 200)}`);
    const manifestV1 = JSON.stringify({
      format: 'aliasfarm-backup-manifest/v1',
      kind: 'inc',
      key,
      created_at: new Date().toISOString(),
      files: [{ key, size: bytes.length, sha256 }],
      total_files: 1,
      total_bytes: bytes.length,
    });
    const putManifest = await postJson('/api/internal/backup-put', { key: `${key}.manifest.json`, text: manifestV1 });
    expect(putManifest.status === 200, `put manifest v1: ${putManifest.status} ${putManifest.raw.slice(0, 200)}`);
    const obj = await getJson(`/api/internal/backup-check?key=${encodeURIComponent(key)}`);
    expect(obj.status === 200 && obj.body?.exists === true, `backup-check v1: ${obj.status} ${obj.raw.slice(0, 240)}`);
    expect(obj.body.encrypted === false && typeof obj.body.text === 'string' && obj.body.text.includes('aliasfarm SQL dump v1'), `v1 harus plaintext tanpa dekripsi: ${obj.raw.slice(0, 240)}`);
    expect(obj.body.sha256 === sha256, `sha256 v1 beda: ${obj.body.sha256} vs ${sha256}`);
    const marked = await postJson('/api/internal/backup-drill', { key, sha256 });
    expect(marked.status === 200 && typeof marked.body?.drill_at === 'string', `drill v1: ${marked.status} ${marked.raw.slice(0, 200)}`);
    const row = allSql('SELECT drill_at FROM backups WHERE key = ?', [key])[0];
    expect(row?.drill_at === marked.body.drill_at, `drill_at v1 tidak tersimpan: ${JSON.stringify(row)}`);
    return `key=${key} manifest_crypto=absent encrypted=${obj.body.encrypted} plaintext_ok=true sha256_match=true drill_at=${row.drill_at}`;
  });

  // ================= Fase 16 — M16 alert & insiden =================

  const f16 = {};
  async function mockStats(reset = false) {
    const r = await fetch(`${F6_MOCK_BASE}/__stats${reset ? '?reset=1' : ''}`);
    return r.json();
  }
  async function setTelegramFail(fail) {
    const r = await fetch(`${F6_MOCK_BASE}/__telegram_fail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fail }),
    });
    return r.json();
  }
  async function telegramDelta(before) {
    const now = await mockStats();
    return { calls: now.telegram_calls - before.telegram_calls, stats: now };
  }
  const t0 = await mockStats(true);
  await setTelegramFail(false);
  runSql('DELETE FROM alerts');
  runSql('DELETE FROM incidents');
  runSql("INSERT OR REPLACE INTO settings (key, value) VALUES ('alert_min_severity', 'warn')");

  await check('F16 alert di bawah ambang: severity info (ambang warn) disimpan, tidak dikirim Telegram', async () => {
    const before = await mockStats();
    const created = await postJson('/api/alerts', { kind: 'f16.info', severity: 'info', ref: 'f16-info', dedupe_key: 'f16-info-1', body: { note: 'di bawah ambang' } });
    expect(created.status === 201 && created.body?.alert?.id, `buat alert info: ${created.status} ${created.raw.slice(0, 200)}`);
    const id = created.body.alert.id;
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron alert: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const row = allSql('SELECT severity, sent_at, attempts, error, suppressed_count FROM alerts WHERE id = ?', [id])[0];
    expect(row && row.sent_at === null && row.attempts === 0 && row.error === null, `alert info tidak boleh terkirim: ${JSON.stringify(row)}`);
    const delta = await telegramDelta(before);
    expect(delta.calls === 0, `Telegram terpanggil untuk alert di bawah ambang: ${delta.calls}`);
    const list = await getJson('/api/alerts?since=2000-01-01%2000:00:00');
    expect(list.status === 200 && Array.isArray(list.body?.alerts) && list.body.alerts.some((a) => a.id === id), `GET /api/alerts: ${list.status} ${list.raw.slice(0, 200)}`);
    f16.infoId = id;
    return `min_severity=warn alert_id=${id} severity=${row.severity} tersimpan=true sent_at=null attempts=0 telegram_calls=${delta.calls}`;
  });

  await check('F16 dedupe 30 menit: alert sama 2x -> 1 baris, 1 kirim, suppressed_count=1; GET /api/alerts?since= mengembalikan daftar', async () => {
    const before = await mockStats();
    const first = await postJson('/api/alerts', { kind: 'f16.dedupe', severity: 'warn', ref: 'f16-dedupe', dedupe_key: 'f16-dedupe-1', body: { seq: 1 } });
    expect(first.status === 201 && first.body?.suppressed === false && first.body?.alert?.id, `alert pertama: ${first.status} ${first.raw.slice(0, 200)}`);
    const second = await postJson('/api/alerts', { kind: 'f16.dedupe', severity: 'warn', ref: 'f16-dedupe', dedupe_key: 'f16-dedupe-1', body: { seq: 2 } });
    expect(second.status === 201 && second.body?.suppressed === true && second.body?.suppressed_count === 1 && second.body?.alert?.id === first.body.alert.id, `alert kedua: ${second.status} ${second.raw.slice(0, 240)}`);
    const rows = allSql("SELECT id, suppressed_count, sent_at FROM alerts WHERE dedupe_key = 'f16-dedupe-1'");
    expect(rows.length === 1 && rows[0].suppressed_count === 1, `baris dedupe: ${JSON.stringify(rows)}`);
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron alert: ${cron.status}`);
    const delta = await telegramDelta(before);
    expect(delta.calls === 1 && delta.stats.telegram_payloads.length === 1, `Telegram harus 1 kirim: calls=${delta.calls} payloads=${delta.stats.telegram_payloads.length}`);
    const payload = delta.stats.telegram_payloads[0];
    expect(String(payload?.text ?? '').includes('f16.dedupe') && String(payload?.chat_id) === String(readDevVars(ROOT).TELEGRAM_CHAT ?? '0'), `payload Telegram: ${JSON.stringify(payload)}`);
    const sent = allSql('SELECT sent_at FROM alerts WHERE id = ?', [first.body.alert.id])[0];
    expect(typeof sent?.sent_at === 'string', `sent_at kosong: ${JSON.stringify(sent)}`);
    const list = await getJson('/api/alerts?since=2000-01-01%2000:00:00');
    expect(list.status === 200 && list.body.count >= 2 && list.body.alerts[0].dedupe_key === 'f16-dedupe-1', `list alerts: ${list.status} ${list.raw.slice(0, 200)}`);
    const sinceFuture = await getJson('/api/alerts?since=2999-01-01%2000:00:00');
    expect(sinceFuture.status === 200 && sinceFuture.body.count === 0, `since future: ${sinceFuture.raw.slice(0, 200)}`);
    f16.dedupeId = first.body.alert.id;
    return `first=${first.status}/suppressed=${first.body.suppressed} second=${second.status}/suppressed=${second.body.suppressed}/suppressed_count=${second.body.suppressed_count} rows=1 telegram_calls_delta=${delta.calls} sent_at=${sent.sent_at}`;
  });

  await check('F16 crit tidak pernah diredam dedupe: 2 alert crit dedupe_key sama -> 2 baris, suppressed_count=0', async () => {
    const a = await postJson('/api/alerts', { kind: 'f16.crit', severity: 'crit', ref: 'f16-crit', dedupe_key: 'f16-crit-1', body: { seq: 1 } });
    expect(a.status === 201 && a.body?.suppressed === false && a.body?.alert?.id, `crit pertama: ${a.status} ${a.raw.slice(0, 200)}`);
    const b = await postJson('/api/alerts', { kind: 'f16.crit', severity: 'crit', ref: 'f16-crit', dedupe_key: 'f16-crit-1', body: { seq: 2 } });
    expect(b.status === 201 && b.body?.suppressed === false && b.body?.alert?.id !== a.body.alert.id, `crit kedua: ${b.status} ${b.raw.slice(0, 240)}`);
    const rows = allSql("SELECT id, suppressed_count FROM alerts WHERE dedupe_key = 'f16-crit-1' ORDER BY id ASC");
    expect(rows.length === 2 && rows.every((r) => r.suppressed_count === 0), `baris crit: ${JSON.stringify(rows)}`);
    // Kirim keduanya via cron supaya tidak mengganggu check berikutnya (2 kirim).
    const before = await mockStats();
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron crit: ${cron.status}`);
    const delta = await telegramDelta(before);
    expect(delta.calls === 2, `dua alert crit harus 2 kirim: ${delta.calls}`);
    return `crit1_id=${a.body.alert.id} crit2_id=${b.body.alert.id} rows=2 suppressed_count=0 telegram_calls_delta=${delta.calls}`;
  });

  await check('F16 silence 5 menit: PATCH silence -> tidak dikirim; setelah silenced_until dimundurkan -> terkirim', async () => {
    const created = await postJson('/api/alerts', { kind: 'f16.silence', severity: 'warn', ref: 'f16-silence', dedupe_key: 'f16-silence-1', body: { note: 'senyapkan' } });
    expect(created.status === 201 && created.body?.alert?.id, `buat alert silence: ${created.status} ${created.raw.slice(0, 200)}`);
    const id = created.body.alert.id;
    const silenced = await patchJson(`/api/alerts/${id}/silence`, { minutes: 5 });
    expect(silenced.status === 200 && typeof silenced.body?.alert?.silenced_until === 'string' && silenced.body.alert.silenced_until.length > 0, `PATCH silence: ${silenced.status} ${silenced.raw.slice(0, 240)}`);
    const before = await mockStats();
    const cron1 = await runCron('* * * * *');
    expect(cron1.status === 200, `cron saat silence: ${cron1.status}`);
    const delta1 = await telegramDelta(before);
    expect(delta1.calls === 0, `alert disenyapkan masih terkirim: ${delta1.calls}`);
    const row1 = allSql('SELECT sent_at, silenced_until FROM alerts WHERE id = ?', [id])[0];
    expect(row1?.sent_at === null && typeof row1?.silenced_until === 'string', `state silence: ${JSON.stringify(row1)}`);
    runSql("UPDATE alerts SET silenced_until = datetime('now', '-1 minutes') WHERE id = ?", [id]);
    const cron2 = await runCron('* * * * *');
    expect(cron2.status === 200, `cron setelah silence lewat: ${cron2.status}`);
    const delta2 = await telegramDelta(before);
    expect(delta2.calls === 1, `alert harus terkirim setelah silence lewat: ${delta2.calls}`);
    const row2 = allSql('SELECT sent_at, silenced_until FROM alerts WHERE id = ?', [id])[0];
    expect(typeof row2?.sent_at === 'string', `sent_at pasca silence kosong: ${JSON.stringify(row2)}`);
    return `alert_id=${id} silenced_until=${silenced.body.alert.silenced_until} cron_saat_silence_sent=false calls_delta=${delta1.calls} backdate_silenced_until=${row2.silenced_until} sent_at=${row2.sent_at} calls_delta_setelah=${delta2.calls}`;
  });

  await check('F16 Telegram gagal 5x: error tercatat, attempts=5, event alert.dead sekali, ?failed=1 memuat, tidak ada retry ke-6', async () => {
    await setTelegramFail(true);
    const created = await postJson('/api/alerts', { kind: 'f16.fail', severity: 'crit', ref: 'f16-fail', dedupe_key: 'f16-fail-1', body: { note: 'gagal kirim' } });
    expect(created.status === 201 && created.body?.alert?.id, `buat alert gagal: ${created.status} ${created.raw.slice(0, 200)}`);
    const id = created.body.alert.id;
    const before = await mockStats();
    for (let i = 0; i < 6; i++) {
      const cron = await runCron('* * * * *');
      expect(cron.status === 200, `cron gagal ke-${i + 1}: ${cron.status}`);
    }
    const row = allSql('SELECT sent_at, attempts, error FROM alerts WHERE id = ?', [id])[0];
    expect(row && row.sent_at === null && row.attempts === 5 && typeof row.error === 'string' && row.error.length > 0, `state gagal: ${JSON.stringify(row)}`);
    const delta = await telegramDelta(before);
    expect(delta.calls === 5 && delta.stats.telegram_fail_calls === 5, `jumlah percobaan Telegram: calls=${delta.calls} fail=${delta.stats.telegram_fail_calls}`);
    await setTelegramFail(false);
    const beforeRecover = await mockStats();
    const cronAfter = await runCron('* * * * *');
    expect(cronAfter.status === 200, `cron pasca pulih: ${cronAfter.status}`);
    const deltaAfter = await telegramDelta(beforeRecover);
    const rowAfter = allSql('SELECT sent_at, attempts, error FROM alerts WHERE id = ?', [id])[0];
    expect(deltaAfter.calls === 0 && rowAfter.attempts === 5 && rowAfter.sent_at === null, `retry ke-6 tidak boleh terjadi: calls=${deltaAfter.calls} row=${JSON.stringify(rowAfter)}`);
    // Event alert.dead tercatat SEKALI (tidak bertambah saat cron berikutnya).
    const deadEvents = allSql("SELECT ref, body FROM events WHERE kind = 'alert.dead' AND ref = ?", [`alert:${id}`]);
    expect(deadEvents.length === 1, `event alert.dead=${deadEvents.length}`);
    // GET /api/alerts?failed=1 memuat alert ini.
    const failedList = await getJson('/api/alerts?failed=1');
    expect(failedList.status === 200 && Array.isArray(failedList.body?.alerts) && failedList.body.alerts.some((a) => a.id === id), `failed=1 tidak memuat alert: ${failedList.status} ${failedList.raw.slice(0, 240)}`);
    return `alert_id=${id} attempts=${row.attempts} error=${row.error} sent_at=null telegram_attempts_delta=${delta.calls} max_attempts=5 retry_ke6=false alert_dead_events=${deadEvents.length} failed_list_ada=true`;
  });

  await check('F16 insiden: buka -> alert crit terkirim + banner dashboard tampil; tutup -> banner hilang, timeline 2 entri', async () => {
    const before = await mockStats();
    const opened = await postJson('/api/incidents', { title: 'f16-insiden', severity: 'crit' });
    expect(opened.status === 201 && opened.body?.incident?.id && opened.body.incident.timeline?.length === 1, `buka insiden: ${opened.status} ${opened.raw.slice(0, 240)}`);
    const inc = opened.body.incident;
    expect(inc.timeline[0].action === 'opened' && typeof inc.timeline[0].at === 'string', `timeline buka: ${JSON.stringify(inc.timeline)}`);
    const alertRows = allSql("SELECT id, severity, sent_at, dedupe_key FROM alerts WHERE kind = 'incident.open' AND ref = ?", [`incident:${inc.id}`]);
    expect(alertRows.length === 1 && alertRows[0].severity === 'crit', `alert insiden: ${JSON.stringify(alertRows)}`);
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron alert insiden: ${cron.status}`);
    const delta = await telegramDelta(before);
    expect(delta.calls === 1, `alert insiden crit harus terkirim: ${delta.calls}`);
    const lastPayload = delta.stats.telegram_payloads[delta.stats.telegram_payloads.length - 1];
    expect(String(lastPayload?.text ?? '').includes('incident.open') && String(lastPayload?.text ?? '').includes('f16-insiden'), `payload insiden: ${JSON.stringify(lastPayload)}`);
    const alertSent = allSql('SELECT sent_at FROM alerts WHERE id = ?', [alertRows[0].id])[0];
    expect(typeof alertSent?.sent_at === 'string', `sent_at alert insiden kosong: ${JSON.stringify(alertSent)}`);

    // Banner: overview dashboard (cookie sesi) memuat insiden terbuka; /monitor memuat elemen banner.
    const ovOpen = await fetch(`${BASE}/api/dashboard/overview`, { headers: { cookie: f12.sessionPair } });
    const ovOpenBody = parseJson(await ovOpen.text());
    expect(ovOpen.status === 200 && Array.isArray(ovOpenBody?.incidents) && ovOpenBody.incidents.some((i) => Number(i.id) === inc.id), `banner insiden terbuka: ${ovOpen.status} ${JSON.stringify(ovOpenBody?.incidents)}`);
    const monitor = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
    const monitorHtml = await monitor.text();
    expect(monitor.status === 200 && monitorHtml.includes('id="incident-banner"'), `halaman monitor tanpa banner: ${monitor.status}`);

    const closed = await patchJson(`/api/incidents/${inc.id}/close`, {});
    expect(closed.status === 200 && typeof closed.body?.incident?.closed_at === 'string', `tutup insiden: ${closed.status} ${closed.raw.slice(0, 240)}`);
    const closedInc = closed.body.incident;
    expect(Array.isArray(closedInc.timeline) && closedInc.timeline.length === 2 && closedInc.timeline[0].action === 'opened' && closedInc.timeline[1].action === 'closed', `timeline tutup: ${JSON.stringify(closedInc.timeline)}`);
    expect(closedInc.timeline.every((e) => typeof e.at === 'string' && typeof e.action === 'string'), 'timeline harus punya action + timestamp');
    const ovClosed = await fetch(`${BASE}/api/dashboard/overview`, { headers: { cookie: f12.sessionPair } });
    const ovClosedBody = parseJson(await ovClosed.text());
    expect(ovClosed.status === 200 && Array.isArray(ovClosedBody?.incidents) && !ovClosedBody.incidents.some((i) => Number(i.id) === inc.id), `banner tidak hilang: ${JSON.stringify(ovClosedBody?.incidents)}`);
    const listAll = await getJson('/api/incidents');
    expect(listAll.status === 200 && listAll.body.incidents.some((i) => i.id === inc.id && i.timeline.length === 2), `GET /api/incidents: ${listAll.raw.slice(0, 240)}`);
    const listOpen = await getJson('/api/incidents?open=1');
    expect(listOpen.status === 200 && !listOpen.body.incidents.some((i) => i.id === inc.id), `GET /api/incidents?open=1 masih memuat insiden tertutup: ${listOpen.raw.slice(0, 240)}`);
    f16.incidentId = inc.id;
    return `incident_id=${inc.id} alert_severity=${alertRows[0].severity} alert_sent_at=${alertSent.sent_at} telegram_calls_delta=${delta.calls} banner_open=ya banner_closed=tidak timeline=${closedInc.timeline.map((e) => e.action).join('->')} (${closedInc.timeline.length} entri)`;
  });

  await check('F16 GET /api/alerts limit default 100 (maks 500, >500 -> 422); cron hapus alert > 90 hari, yang muda tetap', async () => {
    for (let i = 0; i < 120; i++) {
      runSql(
        "INSERT INTO alerts (kind, severity, ref, body, dedupe_key, created_at, suppressed_count, attempts) VALUES ('f16.limit', 'info', 'f16-limit', NULL, NULL, datetime('now'), 0, 0)",
      );
    }
    runSql(
      "INSERT INTO alerts (kind, severity, ref, body, dedupe_key, created_at, suppressed_count, attempts) VALUES ('f16.old', 'info', 'f16-old', NULL, NULL, datetime('now', '-91 days'), 0, 0)",
    );
    runSql(
      "INSERT INTO alerts (kind, severity, ref, body, dedupe_key, created_at, suppressed_count, attempts) VALUES ('f16.young', 'info', 'f16-young', NULL, NULL, datetime('now', '-89 days'), 0, 0)",
    );
    const def = await getJson('/api/alerts');
    expect(def.status === 200 && def.body?.count === 100 && def.body?.limit === 100 && def.body.alerts.length === 100, `default limit: ${def.status} ${def.raw.slice(0, 160)}`);
    const max = await getJson('/api/alerts?limit=500');
    expect(max.status === 200 && max.body?.count >= 120 && max.body.count <= 500, `limit=500: ${max.status} count=${max.body?.count}`);
    const over = await getJson('/api/alerts?limit=501');
    expect(over.status === 422 && over.body?.code === 'VALIDATION', `limit=501: ${over.status} ${over.raw.slice(0, 160)}`);
    const zero = await getJson('/api/alerts?limit=0');
    expect(zero.status === 422 && zero.body?.code === 'VALIDATION', `limit=0: ${zero.status} ${zero.raw.slice(0, 160)}`);
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron purge alert: ${cron.status}`);
    const oldLeft = allSql("SELECT COUNT(*) AS n FROM alerts WHERE kind = 'f16.old'")[0]?.n ?? -1;
    const youngLeft = allSql("SELECT COUNT(*) AS n FROM alerts WHERE kind = 'f16.young'")[0]?.n ?? -1;
    expect(oldLeft === 0 && youngLeft === 1, `purge 90 hari: old=${oldLeft} young=${youngLeft}`);
    return `default_count=${def.body.count} limit500_count=${max.body.count} limit501=${over.status}/${over.body.code} limit0=${zero.status}/${zero.body.code} alert_91hari_tersisa=${oldLeft} alert_89hari_tersisa=${youngLeft}`;
  });

  // ================= Fase 17 — M17 metrik & laporan =================

  const f17 = {};
  const pad2 = (n) => String(n).padStart(2, '0');
  const f17Now = new Date();
  const f17Today = f17Now.toISOString().slice(0, 10);
  const f17DateDaysAgo = (n) => new Date(Date.UTC(f17Now.getUTCFullYear(), f17Now.getUTCMonth(), f17Now.getUTCDate() - n)).toISOString().slice(0, 10);
  const f17Yesterday = f17DateDaysAgo(1);
  const nearestRank = (sorted, p) => sorted[Math.min(Math.max(Math.ceil((p / 100) * sorted.length) - 1, 0), sorted.length - 1)];

  await check('F17 rollup jam dari 10 requests non-cached + 2 cached: requests/errors/tokens/cached benar, p50 & p95 hanya non-cached = hitungan manual', async () => {
    const latencies = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    const cachedLatencies = [9000, 9900];
    runSql("DELETE FROM requests WHERE provider_slug = 'f17-p1'");
    runSql("DELETE FROM metrics_rollup WHERE provider_slug = 'f17-p1'");
    let manualTokens = 0;
    let manualErrors = 0;
    for (let i = 1; i <= 10; i++) {
      const status = i === 9 ? 500 : i === 10 ? 429 : 200;
      const err = status >= 400 ? `http_${status}` : null;
      const prompt = i;
      const completion = i * 2;
      manualTokens += prompt + completion;
      if (status >= 400) manualErrors += 1;
      runSql(
        `INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err)
         VALUES ('smoke', 'f17-m', 'f17-p1', NULL, 1, ?, ?, ?, ?, 0, ?)`,
        [status, i * 100, prompt, completion, err],
      );
    }
    for (const latency of cachedLatencies) {
      runSql(
        `INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err)
         VALUES ('smoke', 'f17-m', 'f17-p1', NULL, 1, 200, ?, 0, 0, 1, NULL)`,
        [latency],
      );
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const manualP50 = nearestRank(sorted, 50);
    const manualP95 = nearestRank(sorted, 95);
    const cron = await runCron('0 * * * *');
    expect(cron.status === 200, `cron metrik jam: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const rows = allSql("SELECT bucket, bucket_start, provider_slug, requests, errors, cached, tokens, p50, p95 FROM metrics_rollup WHERE bucket = '1h' AND provider_slug = 'f17-p1' ORDER BY bucket_start DESC");
    expect(rows.length === 1, `baris rollup 1h f17-p1=${rows.length}: ${JSON.stringify(rows)}`);
    const row = rows[0];
    expect(row.requests === 12 && row.cached === 2 && row.errors === manualErrors && row.tokens === manualTokens, `angka rollup salah: ${JSON.stringify(row)} manual errors=${manualErrors} tokens=${manualTokens}`);
    expect(row.p50 === manualP50 && row.p95 === manualP95, `persentil salah (harus dari cached=0): rollup p50=${row.p50} p95=${row.p95} manual p50=${manualP50} p95=${manualP95}`);
    f17.bucketStart = row.bucket_start;
    return `latensi_non_cached=${latencies.join(',')} latensi_cached=${cachedLatencies.join(',')} manual: requests=12 cached=2 errors=${manualErrors} tokens=${manualTokens} p50=${manualP50} p95=${manualP95} | bucket 1h=${row.bucket_start} requests=${row.requests} cached=${row.cached} errors=${row.errors} tokens=${row.tokens} p50=${row.p50} p95=${row.p95}`;
  });

  await check('F17 cron dua kali pada bucket sama -> angka tidak dobel (idempoten, hitung ulang)', async () => {
    const before = allSql("SELECT bucket_start, requests, errors, cached, tokens, p50, p95 FROM metrics_rollup WHERE bucket = '1h' AND provider_slug = 'f17-p1' ORDER BY bucket_start DESC")[0];
    const cron = await runCron('0 * * * *');
    expect(cron.status === 200, `cron metrik jam ulang: ${cron.status}`);
    const after = allSql("SELECT bucket_start, requests, errors, cached, tokens, p50, p95 FROM metrics_rollup WHERE bucket = '1h' AND provider_slug = 'f17-p1' ORDER BY bucket_start DESC");
    expect(after.length === 1, `jumlah baris setelah cron ulang=${after.length}`);
    const row = after[0];
    expect(
      row.bucket_start === before.bucket_start && row.requests === before.requests && row.errors === before.errors && row.cached === before.cached && row.tokens === before.tokens && row.p50 === before.p50 && row.p95 === before.p95,
      `angka berubah/dobel: sebelum=${JSON.stringify(before)} sesudah=${JSON.stringify(row)}`,
    );
    expect(row.requests === 12 && row.cached === 2 && row.tokens === 165, `angka tidak sesuai: ${JSON.stringify(row)}`);
    return `bucket=${row.bucket_start} sebelum(requests=${before.requests},cached=${before.cached},tokens=${before.tokens}) sesudah(requests=${row.requests},cached=${row.cached},tokens=${row.tokens}) baris=${after.length} dobel=false`;
  });

  await check('F17 cohort: akun dibuat 10 hari lalu, dormant 3 hari lalu -> bertahan=7 hari (median/p25/p75)', async () => {
    runSql("DELETE FROM accounts WHERE provider_slug = 'f17-cohort'");
    const createdDay = f17DateDaysAgo(10);
    const dormantDay = f17DateDaysAgo(3);
    const createdAt = `${createdDay} 12:00:00`;
    const dormantAt = `${dormantDay} 12:00:00`;
    runSql(
      `INSERT INTO accounts (alias, provider_slug, email, created_at, dormant_at)
       VALUES ('f17-cohort-1@f17.test', 'f17-cohort', 'f17-cohort@example.com', ?, ?)`,
      [createdAt, dormantAt],
    );
    const raw = allSql("SELECT created_at, dormant_at, julianday(dormant_at) - julianday(created_at) AS selisih_hari FROM accounts WHERE provider_slug = 'f17-cohort'")[0];
    const res = await getJson('/api/report/cohort');
    expect(res.status === 200 && Array.isArray(res.body?.providers), `report cohort: ${res.status} ${res.raw.slice(0, 200)}`);
    const row = res.body.providers.find((p) => p.provider_slug === 'f17-cohort');
    expect(row && row.accounts === 1, `baris cohort f17-cohort: ${JSON.stringify(row)}`);
    expect(row.median_days === 7 && row.p25_days === 7 && row.p75_days === 7, `hari bertahan salah: ${JSON.stringify(row)}`);
    return `created_at=${raw.created_at} dormant_at=${raw.dormant_at} selisih=${raw.selisih_hari} hari | provider=f17-cohort accounts=${row.accounts} median_days=${row.median_days} p25_days=${row.p25_days} p75_days=${row.p75_days}`;
  });

  await check('F17 cost: gabung bucket jam -> hari, token per provider per hari, hari kosong=0', async () => {
    // Tambah satu bucket jam kemarin (tanpa raw request) untuk menguji merge harian.
    runSql(
      `INSERT OR REPLACE INTO metrics_rollup (bucket, bucket_start, provider_slug, requests, errors, p50, p95, tokens)
       VALUES ('1h', ?, 'f17-p1', 1, 0, 10, 10, 35)`,
      [`${f17Yesterday} 12:00:00`],
    );
    const cron = await runCron('0 0 * * *');
    expect(cron.status === 200, `cron metrik harian: ${cron.status}`);
    const dayRows = allSql("SELECT bucket_start, provider_slug, requests, errors, cached, tokens, p50, p95 FROM metrics_rollup WHERE bucket = '1d' AND provider_slug = 'f17-p1' ORDER BY bucket_start ASC");
    const todayRow = dayRows.find((r) => r.bucket_start === f17Today);
    const yestRow = dayRows.find((r) => r.bucket_start === f17Yesterday);
    expect(todayRow && todayRow.tokens === 165 && todayRow.requests === 12 && todayRow.cached === 2 && todayRow.errors === 2 && todayRow.p50 === 500 && todayRow.p95 === 1000, `bucket 1d hari ini: ${JSON.stringify(todayRow)}`);
    expect(yestRow && yestRow.tokens === 35 && yestRow.requests === 1, `bucket 1d kemarin: ${JSON.stringify(yestRow)}`);
    const res = await getJson('/api/report/cost?days=7');
    expect(res.status === 200 && Array.isArray(res.body?.providers), `report cost: ${res.status} ${res.raw.slice(0, 200)}`);
    const p = res.body.providers.find((x) => x.provider_slug === 'f17-p1');
    expect(p && p.by_day.length === 7, `by_day f17-p1: ${JSON.stringify(p)}`);
    const byDate = Object.fromEntries(p.by_day.map((d) => [d.date, d.tokens]));
    const emptyDay = f17DateDaysAgo(2);
    expect(byDate[f17Today] === 165 && byDate[f17Yesterday] === 35 && byDate[emptyDay] === 0, `token per hari salah: ${JSON.stringify(byDate)}`);
    expect(p.total_tokens === 200, `total token f17-p1=${p.total_tokens}`);
    f17.costProviderCount = res.body.providers.length;
    return `hari_ini(${f17Today})=${byDate[f17Today]} kemarin(${f17Yesterday})=${byDate[f17Yesterday]} kosong(${emptyDay})=${byDate[emptyDay]} total=${p.total_tokens} bucket1d_rows=${dayRows.length} providers=${res.body.providers.length}`;
  });

  await check('F17 CSV cohort & cost: header benar, baris = jumlah provider + header, content-type text/csv, tanpa BOM', async () => {
    const cohortJson = await getJson('/api/report/cohort');
    const cohortRes = await fetch(`${BASE}/api/report.csv?type=cohort`, { headers: authHeaders() });
    const cohortRaw = await cohortRes.text();
    const cohortLines = cohortRaw.trimEnd().split('\n');
    expect(cohortRes.status === 200, `csv cohort status: ${cohortRes.status}`);
    expect(String(cohortRes.headers.get('content-type') ?? '').startsWith('text/csv'), `content-type csv cohort: ${cohortRes.headers.get('content-type')}`);
    expect(cohortRaw.charCodeAt(0) !== 0xfeff && !Buffer.from(cohortRaw, 'utf8').subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'csv cohort memuat BOM');
    expect(cohortLines[0] === 'provider_slug,accounts,median_days,p25_days,p75_days', `header csv cohort: ${cohortLines[0]}`);
    expect(cohortLines.length === cohortJson.body.providers.length + 1, `baris csv cohort=${cohortLines.length} provider=${cohortJson.body.providers.length}`);

    const costJson = await getJson('/api/report/cost?days=7');
    const costRes = await fetch(`${BASE}/api/report.csv?type=cost&days=7`, { headers: authHeaders() });
    const costRaw = await costRes.text();
    const costLines = costRaw.trimEnd().split('\n');
    expect(costRes.status === 200, `csv cost status: ${costRes.status}`);
    expect(String(costRes.headers.get('content-type') ?? '').startsWith('text/csv'), `content-type csv cost: ${costRes.headers.get('content-type')}`);
    expect(costRaw.charCodeAt(0) !== 0xfeff && !Buffer.from(costRaw, 'utf8').subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'csv cost memuat BOM');
    expect(costLines[0] === 'provider_slug,days,total_tokens', `header csv cost: ${costLines[0]}`);
    expect(costLines.length === costJson.body.providers.length + 1, `baris csv cost=${costLines.length} provider=${costJson.body.providers.length}`);
    const f17CsvLine = costLines.find((l) => l.startsWith('f17-p1,'));
    expect(f17CsvLine === 'f17-p1,7,200', `baris csv f17-p1: ${f17CsvLine}`);
    const badType = await getJson('/api/report.csv?type=salah');
    expect(badType.status === 422 && badType.body?.code === 'VALIDATION', `type salah: ${badType.status} ${badType.raw.slice(0, 160)}`);
    return `cohort_header="${cohortLines[0]}" cohort_lines=${cohortLines.length} (providers=${cohortJson.body.providers.length}+header) cost_header="${costLines[0]}" cost_lines=${costLines.length} (providers=${costJson.body.providers.length}+header) f17_line="${f17CsvLine}" content_type=text/csv bom=tidak`;
  });

  await check('F17 retensi: requests > 30 hari & metrics_rollup > 400 hari dipangkas cron harian, yang lebih muda tetap', async () => {
    const oldDate = f17DateDaysAgo(401);
    const youngDate = f17DateDaysAgo(399);
    runSql("DELETE FROM requests WHERE provider_slug = 'f17-old'");
    runSql("DELETE FROM metrics_rollup WHERE provider_slug = 'f17-old'");
    runSql(
      `INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts)
       VALUES ('smoke', 'f17-m', 'f17-old', NULL, 1, 200, 50, 1, 1, 0, NULL, datetime('now', '-31 days'))`,
    );
    runSql(
      `INSERT INTO requests (client, model_alias, provider_slug, account_id, attempt, status, latency_ms, prompt_tokens, completion_tokens, cached, err, ts)
       VALUES ('smoke', 'f17-m', 'f17-old', NULL, 1, 200, 60, 1, 1, 0, NULL, datetime('now', '-29 days'))`,
    );
    runSql(
      `INSERT INTO metrics_rollup (bucket, bucket_start, provider_slug, requests, errors, p50, p95, tokens)
       VALUES ('1h', ?, 'f17-old', 5, 0, 1, 2, 100)`,
      [`${oldDate} 00:00:00`],
    );
    runSql(
      `INSERT INTO metrics_rollup (bucket, bucket_start, provider_slug, requests, errors, p50, p95, tokens)
       VALUES ('1h', ?, 'f17-old', 6, 0, 1, 2, 200)`,
      [`${youngDate} 00:00:00`],
    );
    const cron = await runCron('0 0 * * *');
    expect(cron.status === 200, `cron retensi: ${cron.status}`);
    const reqLeft = allSql("SELECT COUNT(*) AS n FROM requests WHERE provider_slug = 'f17-old'")[0]?.n ?? -1;
    const reqOldLeft = allSql("SELECT COUNT(*) AS n FROM requests WHERE provider_slug = 'f17-old' AND datetime(ts) < datetime('now', '-30 days')")[0]?.n ?? -1;
    expect(reqLeft === 1 && reqOldLeft === 0, `retensi requests: left=${reqLeft} old=${reqOldLeft}`);
    const oldLeft = allSql("SELECT COUNT(*) AS n FROM metrics_rollup WHERE provider_slug = 'f17-old' AND bucket_start LIKE ?", [`${oldDate}%`])[0]?.n ?? -1;
    const youngLeft = allSql("SELECT COUNT(*) AS n FROM metrics_rollup WHERE provider_slug = 'f17-old' AND bucket_start LIKE ?", [`${youngDate}%`])[0]?.n ?? -1;
    expect(oldLeft === 0 && youngLeft >= 1, `retensi metrics: old401=${oldLeft} young399=${youngLeft}`);
    return `requests_31hari_tersisa=0 requests_29hari_tersisa=${reqLeft} metrics_401hari(${oldDate})=${oldLeft} metrics_399hari(${youngDate})=${youngLeft} (1h+1d)`;
  });

  // ================= Fase 18 — M6 kartu & telepon =================

  const f18Year = f17Now.getUTCFullYear();
  const f18AccId = (() => {
    runSql("DELETE FROM accounts WHERE provider_slug = 'f18-p'");
    runSql(
      `INSERT INTO accounts (alias, provider_slug, email, state)
       VALUES ('f18-acc@f18.test', 'f18-p', 'f18-acc@example.com', 'active')`,
    );
    return allSql("SELECT id FROM accounts WHERE alias = 'f18-acc@f18.test'")[0]?.id;
  })();
  const f18Acc2Id = (() => {
    runSql(
      `INSERT INTO accounts (alias, provider_slug, email, state)
       VALUES ('f18-acc2@f18.test', 'f18-p', 'f18-acc2@example.com', 'active')`,
    );
    return allSql("SELECT id FROM accounts WHERE alias = 'f18-acc2@f18.test'")[0]?.id;
  })();

  await check('F18 validasi: last4 bukan 4 digit, exp_month 13, e164 salah, cooldown 0/10081 -> 422 field masing-masing', async () => {
    const badLast4 = await postJson('/api/cards', { label: 'f18-bad', last4: '12', exp_month: 12, exp_year: f18Year });
    const badLast4b = await postJson('/api/cards', { label: 'f18-bad', last4: '12a4', exp_month: 12, exp_year: f18Year });
    const badMonth = await postJson('/api/cards', { label: 'f18-bad', last4: '4242', exp_month: 13, exp_year: f18Year });
    const badExpYear = await postJson('/api/cards', { label: 'f18-bad', last4: '4242', exp_month: 12, exp_year: f18Year - 1 });
    const badPhone = await postJson('/api/phones', { label: 'f18-bad', e164: '0812345678' });
    const badPhone2 = await postJson('/api/phones', { label: 'f18-bad', e164: '+0123456789' });
    const badCool0 = await postJson('/api/cards', { label: 'f18-bad', last4: '4242', exp_month: 12, exp_year: f18Year, cooldown_minutes: 0 });
    const badCoolMax = await postJson('/api/cards', { label: 'f18-bad', last4: '4242', exp_month: 12, exp_year: f18Year, cooldown_minutes: 10081 });
    const badPhoneCool = await postJson('/api/phones', { label: 'f18-bad', e164: '+628123456789', cooldown_minutes: 0 });
    expect(badLast4.status === 422 && badLast4.body?.code === 'VALIDATION' && badLast4.body?.detail?.field === 'last4', `last4 pendek: ${badLast4.status} ${badLast4.raw.slice(0, 160)}`);
    expect(badLast4b.status === 422 && badLast4b.body?.detail?.field === 'last4', `last4 non-digit: ${badLast4b.status} ${badLast4b.raw.slice(0, 160)}`);
    expect(badMonth.status === 422 && badMonth.body?.detail?.field === 'exp_month', `exp_month 13: ${badMonth.status} ${badMonth.raw.slice(0, 160)}`);
    expect(badExpYear.status === 422 && badExpYear.body?.detail?.field === 'exp_year', `exp_year lampau: ${badExpYear.status} ${badExpYear.raw.slice(0, 160)}`);
    expect(badPhone.status === 422 && badPhone.body?.detail?.field === 'e164', `e164 salah: ${badPhone.status} ${badPhone.raw.slice(0, 160)}`);
    expect(badPhone2.status === 422 && badPhone2.body?.detail?.field === 'e164', `e164 +0: ${badPhone2.status} ${badPhone2.raw.slice(0, 160)}`);
    expect(badCool0.status === 422 && badCool0.body?.detail?.field === 'cooldown_minutes', `cooldown 0: ${badCool0.status} ${badCool0.raw.slice(0, 160)}`);
    expect(badCoolMax.status === 422 && badCoolMax.body?.detail?.field === 'cooldown_minutes', `cooldown 10081: ${badCoolMax.status} ${badCoolMax.raw.slice(0, 160)}`);
    expect(badPhoneCool.status === 422 && badPhoneCool.body?.detail?.field === 'cooldown_minutes', `cooldown phone 0: ${badPhoneCool.status} ${badPhoneCool.raw.slice(0, 160)}`);
    return `last4="12"->${badLast4.status}/${badLast4.body?.detail?.field} last4="12a4"->${badLast4b.status}/${badLast4b.body?.detail?.field} exp_month=13->${badMonth.status}/${badMonth.body?.detail?.field} exp_year=${f18Year - 1}->${badExpYear.status}/${badExpYear.body?.detail?.field} e164="0812345678"->${badPhone.status}/${badPhone.body?.detail?.field} e164="+0123456789"->${badPhone2.status}/${badPhone2.body?.detail?.field} cooldown=0->${badCool0.status}/${badCool0.body?.detail?.field} cooldown=10081->${badCoolMax.status}/${badCoolMax.body?.detail?.field} phone_cooldown=0->${badPhoneCool.status}/${badPhoneCool.body?.detail?.field}`;
  });

  const f18ExpiredId = (() => {
    runSql("DELETE FROM cards WHERE label = 'f18-expired'");
    runSql(
      `INSERT INTO cards (label, last4, exp_month, exp_year, max_uses, assign_count, cooldown_minutes, cooldown_until)
       VALUES ('f18-expired', '1111', 1, 2020, NULL, 0, 60, NULL)`,
    );
    return allSql("SELECT id FROM cards WHERE label = 'f18-expired'")[0]?.id;
  })();

  await check('F18 kartu kedaluwarsa -> usable=false (reason expired), tidak disarankan, assign 409 ASSET_EXPIRED', async () => {
    const list = await getJson('/api/cards');
    expect(list.status === 200 && Array.isArray(list.body?.cards), `list cards: ${list.status}`);
    const card = list.body.cards.find((c) => c.id === f18ExpiredId);
    expect(card && card.usable === false && card.reason === 'expired', `kartu kedaluwarsa: ${JSON.stringify(card)}`);
    const saran = await getJson(`/api/accounts/${f18AccId}/assign`);
    expect(saran.status === 200 && Array.isArray(saran.body?.cards), `saran: ${saran.status}`);
    expect(!saran.body.cards.some((c) => c.id === f18ExpiredId), `kartu kedaluwarsa masih disarankan: ${JSON.stringify(saran.body.cards.map((c) => c.id))}`);
    const assign = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: f18ExpiredId });
    expect(assign.status === 409 && assign.body?.code === 'ASSET_EXPIRED', `assign kartu kedaluwarsa: ${assign.status} ${assign.raw.slice(0, 160)}`);
    return `card_id=${card.id} usable=${card.usable} reason=${card.reason} disarankan=false assign=${assign.status}/${assign.body?.code}`;
  });

  await check('F18 max_uses=1: assign pertama 200, kedua 409 ASSET_EXHAUSTED; assign card_id tidak ada -> 404', async () => {
    const created = await postJson('/api/cards', { label: 'f18-max1', last4: '2222', exp_month: 12, exp_year: f18Year + 1, max_uses: 1, cooldown_minutes: 1 });
    expect(created.status === 201, `buat kartu max1: ${created.status} ${created.raw.slice(0, 200)}`);
    const cardId = created.body.card.id;
    const first = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(first.status === 200, `assign pertama: ${first.status} ${first.raw.slice(0, 200)}`);
    const second = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(second.status === 409 && second.body?.code === 'ASSET_EXHAUSTED', `assign kedua: ${second.status} ${second.raw.slice(0, 200)}`);
    const row = allSql('SELECT assign_count, max_uses FROM cards WHERE id = ?', [cardId])[0];
    expect(row.assign_count === 1 && row.max_uses === 1, `assign_count kartu: ${JSON.stringify(row)}`);
    const missing = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: 999999 });
    expect(missing.status === 404 && missing.body?.code === 'NOT_FOUND' && missing.body?.detail?.field === 'card_id', `assign card_id tidak ada: ${missing.status} ${missing.raw.slice(0, 160)}`);
    return `card_id=${cardId} assign1=${first.status} assign2=${second.status}/${second.body?.code} assign_count=${row.assign_count}/${row.max_uses} card_tidak_ada=${missing.status}/${missing.body?.code}/${missing.body?.detail?.field}`;
  });

  await check('F18 cooldown: assign lalu assign lagi kartu sama -> 409, setelah cooldown dimundurkan -> 200', async () => {
    const created = await postJson('/api/cards', { label: 'f18-cool', last4: '3333', exp_month: 12, exp_year: f18Year + 1, cooldown_minutes: 60 });
    expect(created.status === 201, `buat kartu cooldown: ${created.status} ${created.raw.slice(0, 200)}`);
    const cardId = created.body.card.id;
    const first = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(first.status === 200, `assign cooldown pertama: ${first.status} ${first.raw.slice(0, 200)}`);
    const second = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(second.status === 409 && second.body?.code === 'ASSET_EXHAUSTED' && second.body?.detail?.reason === 'cooldown', `assign saat cooldown: ${second.status} ${second.raw.slice(0, 200)}`);
    const cool = allSql('SELECT assign_count, cooldown_until FROM cards WHERE id = ?', [cardId])[0];
    runSql("UPDATE cards SET cooldown_until = datetime('now', '-1 minutes') WHERE id = ?", [cardId]);
    const third = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(third.status === 200, `assign setelah cooldown: ${third.status} ${third.raw.slice(0, 200)}`);
    const after = allSql('SELECT assign_count FROM cards WHERE id = ?', [cardId])[0];
    expect(after.assign_count === 2, `assign_count setelah assign ketiga: ${JSON.stringify(after)}`);
    return `card_id=${cardId} assign1=${first.status} assign2=${second.status}/${second.body?.code}/reason=${second.body?.detail?.reason} cooldown_until=${cool.cooldown_until} dimundurkan->assign3=${third.status} assign_count=${after.assign_count}`;
  });

  await check('F18 saran kartu usable diurutkan dari assign_count paling sedikit (telepon juga)', async () => {
    runSql("DELETE FROM cards WHERE label LIKE 'f18-sug-%'");
    runSql("DELETE FROM phones WHERE label LIKE 'f18-sug-%'");
    const createdIds = [];
    for (const [label, last4] of [['f18-sug-a', '4441'], ['f18-sug-b', '4442'], ['f18-sug-c', '4443']]) {
      const res = await postJson('/api/cards', { label, last4, exp_month: 12, exp_year: f18Year + 1 });
      expect(res.status === 201, `buat kartu saran: ${res.status} ${res.raw.slice(0, 200)}`);
      createdIds.push(res.body.card.id);
    }
    runSql('UPDATE cards SET assign_count = 5 WHERE id = ?', [createdIds[0]]);
    runSql('UPDATE cards SET assign_count = 1 WHERE id = ?', [createdIds[1]]);
    runSql('UPDATE cards SET assign_count = 0 WHERE id = ?', [createdIds[2]]);
    const phoneA = await postJson('/api/phones', { label: 'f18-sug-pa', e164: '+628111111111', provider: 'sms', cooldown_minutes: 30 });
    const phoneB = await postJson('/api/phones', { label: 'f18-sug-pb', e164: '+628222222222', provider: 'sms' });
    expect(phoneA.status === 201 && phoneB.status === 201, `buat telepon saran: ${phoneA.status}/${phoneB.status}`);
    runSql('UPDATE phones SET assign_count = 4 WHERE id = ?', [phoneA.body.phone.id]);
    runSql('UPDATE phones SET assign_count = 1 WHERE id = ?', [phoneB.body.phone.id]);
    const saran = await getJson(`/api/accounts/${f18AccId}/assign`);
    expect(saran.status === 200, `saran f18: ${saran.status}`);
    const ourCards = saran.body.cards.filter((c) => createdIds.includes(c.id));
    const ourPhones = saran.body.phones.filter((p) => [phoneA.body.phone.id, phoneB.body.phone.id].includes(p.id));
    const cardCounts = ourCards.map((c) => c.assign_count);
    const phoneCounts = ourPhones.map((p) => p.assign_count);
    expect(cardCounts.length === 3 && cardCounts[0] <= cardCounts[1] && cardCounts[1] <= cardCounts[2] && cardCounts[0] === 0, `urutan saran kartu salah: ${JSON.stringify(ourCards.map((c) => ({ id: c.id, assign_count: c.assign_count })))}`);
    expect(phoneCounts.length === 2 && phoneCounts[0] <= phoneCounts[1], `urutan saran telepon salah: ${JSON.stringify(ourPhones.map((p) => ({ id: p.id, assign_count: p.assign_count })))}`);
    expect(saran.body.cards.every((c) => c.usable === true), 'saran memuat kartu tidak usable');
    return `saran_kartu(first3)=${ourCards.slice(0, 3).map((c) => `${c.id}:assign${c.assign_count}`).join(',')} semua_usable=${saran.body.cards.every((c) => c.usable)} saran_telepon=${ourPhones.map((p) => `${p.id}:assign${p.assign_count}`).join(',')}`;
  });

  await check('F18 PATCH/GET + assign kartu+telepon sekaligus 200; DELETE kartu & telepon terpasang -> 200, akun NULL', async () => {
    const card = await postJson('/api/cards', { label: 'f18-del', last4: '5555', exp_month: 12, exp_year: f18Year + 1, cooldown_minutes: 1 });
    const phone = await postJson('/api/phones', { label: 'f18-del', e164: '+628333333333', cooldown_minutes: 1 });
    expect(card.status === 201 && phone.status === 201, `buat kartu/telepon hapus: ${card.status}/${phone.status}`);
    const patchCard = await patchJson(`/api/cards/${card.body.card.id}`, { label: 'f18-del-patched', notes: 'diubah' });
    expect(patchCard.status === 200 && patchCard.body?.card?.label === 'f18-del-patched' && patchCard.body?.card?.notes === 'diubah', `PATCH kartu: ${patchCard.status} ${patchCard.raw.slice(0, 200)}`);
    const patchPhone = await patchJson(`/api/phones/${phone.body.phone.id}`, { label: 'f18-del-patched', provider: 'wa' });
    expect(patchPhone.status === 200 && patchPhone.body?.phone?.label === 'f18-del-patched' && patchPhone.body?.phone?.provider === 'wa', `PATCH telepon: ${patchPhone.status} ${patchPhone.raw.slice(0, 200)}`);
    const listPhones = await getJson('/api/phones');
    expect(listPhones.status === 200 && listPhones.body?.phones?.some((p) => p.id === phone.body.phone.id && p.label === 'f18-del-patched'), `GET telepon: ${listPhones.status}`);
    const assign = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: card.body.card.id, phone_id: phone.body.phone.id });
    expect(assign.status === 200, `assign kartu+telepon: ${assign.status} ${assign.raw.slice(0, 200)}`);
    const acc = allSql('SELECT card_id, phone_id FROM accounts WHERE id = ?', [f18AccId])[0];
    expect(acc.card_id === card.body.card.id && acc.phone_id === phone.body.phone.id, `akun card_id/phone_id: ${JSON.stringify(acc)}`);
    const delCard = await deleteJson(`/api/cards/${card.body.card.id}`);
    expect(delCard.status === 200 && delCard.body?.deleted === true, `DELETE kartu: ${delCard.status} ${delCard.raw.slice(0, 160)}`);
    const afterCard = allSql('SELECT card_id, phone_id FROM accounts WHERE id = ?', [f18AccId])[0];
    expect(afterCard.card_id === null && afterCard.phone_id === phone.body.phone.id, `akun setelah DELETE kartu: ${JSON.stringify(afterCard)}`);
    const delPhone = await deleteJson(`/api/phones/${phone.body.phone.id}`);
    expect(delPhone.status === 200 && delPhone.body?.deleted === true, `DELETE telepon: ${delPhone.status} ${delPhone.raw.slice(0, 160)}`);
    const afterPhone = allSql('SELECT card_id, phone_id FROM accounts WHERE id = ?', [f18AccId])[0];
    expect(afterPhone.card_id === null && afterPhone.phone_id === null, `akun setelah DELETE telepon: ${JSON.stringify(afterPhone)}`);
    return `PATCH_kartu=${patchCard.status} PATCH_telepon=${patchPhone.status} GET_telepon=200 assign_kartu+telepon=${assign.status} akun(card_id=${acc.card_id},phone_id=${acc.phone_id}) DELETE_kartu=${delCard.status} akun.card_id=${afterCard.card_id} DELETE_telepon=${delPhone.status} akun.phone_id=${afterPhone.phone_id}`;
  });

  await check('F18 DELETE kartu terpasang di 2 akun -> 200, keduanya card_id NULL', async () => {
    const card = await postJson('/api/cards', { label: 'f18-multi', last4: '6666', exp_month: 12, exp_year: f18Year + 1, cooldown_minutes: 1 });
    expect(card.status === 201, `buat kartu multi: ${card.status} ${card.raw.slice(0, 200)}`);
    const cardId = card.body.card.id;
    const first = await postJson(`/api/accounts/${f18AccId}/assign`, { card_id: cardId });
    expect(first.status === 200, `assign multi akun1: ${first.status} ${first.raw.slice(0, 200)}`);
    runSql("UPDATE cards SET cooldown_until = datetime('now', '-1 minutes') WHERE id = ?", [cardId]);
    const second = await postJson(`/api/accounts/${f18Acc2Id}/assign`, { card_id: cardId });
    expect(second.status === 200, `assign multi akun2: ${second.status} ${second.raw.slice(0, 200)}`);
    const before = allSql('SELECT id, card_id FROM accounts WHERE id IN (?, ?) ORDER BY id', [f18AccId, f18Acc2Id]);
    expect(before.every((a) => a.card_id === cardId), `dua akun sebelum DELETE: ${JSON.stringify(before)}`);
    const del = await deleteJson(`/api/cards/${cardId}`);
    expect(del.status === 200 && del.body?.deleted === true, `DELETE kartu multi: ${del.status} ${del.raw.slice(0, 160)}`);
    const after = allSql('SELECT id, card_id FROM accounts WHERE id IN (?, ?) ORDER BY id', [f18AccId, f18Acc2Id]);
    expect(after.every((a) => a.card_id === null), `dua akun setelah DELETE: ${JSON.stringify(after)}`);
    return `card_id=${cardId} assign1=${first.status} assign2=${second.status} sebelum=${before.map((a) => `${a.id}:${a.card_id}`).join(',')} DELETE=${del.status} sesudah=${after.map((a) => `${a.id}:${a.card_id}`).join(',')} assign_count=${allSql('SELECT assign_count FROM cards WHERE id = ?', [cardId])[0]?.assign_count ?? 'deleted'}`;
  });

  // ================= Fase 19 — M7 ledger kredit =================

  const f19Acc = (alias, provider = 'f19-p', extra = '') => {
    runSql('DELETE FROM credits_ledger WHERE account_id IN (SELECT id FROM accounts WHERE alias = ?)', [alias]);
    runSql('DELETE FROM accounts WHERE alias = ?', [alias]);
    runSql(
      `INSERT INTO accounts (alias, provider_slug, email, state${extra ? ', credit_balance' : ''})
       VALUES (?, ?, ?, 'active'${extra ? ', ?' : ''})`,
      extra ? [alias, provider, `${alias}@example.com`, Number(extra)] : [alias, provider, `${alias}@example.com`],
    );
    return allSql('SELECT id FROM accounts WHERE alias = ?', [alias])[0]?.id;
  };

  await check('F19 +100 lalu -30 -> saldo 70, dua entri, balance_after 100 lalu 70', async () => {
    const id = f19Acc('f19-a@f19.test');
    const plus = await postJson(`/api/accounts/${id}/credits`, { delta: 100, reason: 'topup' });
    expect(plus.status === 200 && plus.body?.credit_balance === 100 && plus.body?.entry?.balance_after === 100, `mutasi +100: ${plus.status} ${plus.raw.slice(0, 200)}`);
    const minus = await postJson(`/api/accounts/${id}/credits`, { delta: -30, reason: 'usage' });
    expect(minus.status === 200 && minus.body?.credit_balance === 70 && minus.body?.entry?.balance_after === 70, `mutasi -30: ${minus.status} ${minus.raw.slice(0, 200)}`);
    const hist = await getJson(`/api/accounts/${id}/credits`);
    expect(hist.status === 200 && hist.body?.credit_balance === 70, `riwayat kredit: ${hist.status} ${hist.raw.slice(0, 200)}`);
    const entries = hist.body?.entries ?? [];
    expect(entries.length === 2 && entries[0].balance_after === 100 && entries[1].balance_after === 70, `entri kredit: ${JSON.stringify(entries)}`);
    expect(entries[0].delta === 100 && entries[1].delta === -30, `delta kredit: ${JSON.stringify(entries)}`);
    return `account_id=${id} +100->saldo=${plus.body.credit_balance} -30->saldo=${minus.body.credit_balance} entries=${entries.length} balance_after=[${entries.map((e) => e.balance_after).join(',')}]`;
  });

  await check('F19 -80 dari 70 -> 409 INSUFFICIENT_CREDIT tanpa entri baru; reason=adjust -80 -> 200 saldo -10', async () => {
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f19-a@f19.test'")[0]?.id;
    const before = await getJson(`/api/accounts/${id}/credits`);
    const blocked = await postJson(`/api/accounts/${id}/credits`, { delta: -80, reason: 'usage' });
    expect(blocked.status === 409 && blocked.body?.code === 'INSUFFICIENT_CREDIT', `-80 dari 70: ${blocked.status} ${blocked.raw.slice(0, 200)}`);
    const afterBlocked = await getJson(`/api/accounts/${id}/credits`);
    expect(afterBlocked.body?.count === before.body?.count && afterBlocked.body?.credit_balance === 70, `entri bertambah saat ditolak: ${afterBlocked.raw.slice(0, 200)}`);
    const adjust = await postJson(`/api/accounts/${id}/credits`, { delta: -80, reason: 'adjust' });
    expect(adjust.status === 200 && adjust.body?.credit_balance === -10 && adjust.body?.entry?.balance_after === -10, `adjust -80: ${adjust.status} ${adjust.raw.slice(0, 200)}`);
    const hist = await getJson(`/api/accounts/${id}/credits`);
    expect(hist.body?.count === 3 && hist.body?.credit_balance === -10, `riwayat setelah adjust: ${hist.raw.slice(0, 200)}`);
    return `blocked=${blocked.status}/${blocked.body?.code} entri_sebelum=${before.body?.count} entri_setelah_ditolak=${afterBlocked.body?.count} adjust=${adjust.status} saldo=${adjust.body?.credit_balance} entries=${hist.body?.count}`;
  });

  await check('F19 burn: 3 entri negatif total -21 dalam 7 hari -> laju 3/hari, proyeksi 4 hari', async () => {
    const id = f19Acc('f19-b@f19.test');
    const topup = await postJson(`/api/accounts/${id}/credits`, { delta: 33, reason: 'topup' });
    expect(topup.status === 200, `topup burn: ${topup.status}`);
    for (let i = 0; i < 3; i++) {
      const burn = await postJson(`/api/accounts/${id}/credits`, { delta: -7, reason: 'usage' });
      expect(burn.status === 200, `burn -7 #${i + 1}: ${burn.status} ${burn.raw.slice(0, 160)}`);
    }
    const report = await getJson(`/api/accounts/${id}/burn`);
    expect(report.status === 200, `burn report: ${report.status} ${report.raw.slice(0, 200)}`);
    expect(report.body?.total_delta_negatif === -21, `total negatif: ${JSON.stringify(report.body)}`);
    expect(report.body?.rate_per_day === 3 && report.body?.days_until_zero === 4, `laju/proyeksi: ${JSON.stringify(report.body)}`);
    expect(report.body?.credit_balance === 12, `saldo burn: ${JSON.stringify(report.body)}`);
    return `account_id=${id} total_delta_negatif=${report.body.total_delta_negatif} rate_per_day=${report.body.rate_per_day} saldo=${report.body.credit_balance} days_until_zero=${report.body.days_until_zero} window=${report.body.window_days}`;
  });

  await check('F19 konsistensi: saldo == balance_after terakhir setelah 5 operasi', async () => {
    const id = f19Acc('f19-c@f19.test');
    const ops = [100, -30, -20, 5, -10];
    let expected = 0;
    for (const delta of ops) {
      const res = await postJson(`/api/accounts/${id}/credits`, { delta, reason: delta < 0 ? 'usage' : 'topup' });
      expected += delta;
      expect(res.status === 200 && res.body?.credit_balance === expected, `operasi delta=${delta}: ${res.status} ${res.raw.slice(0, 160)}`);
    }
    const hist = await getJson(`/api/accounts/${id}/credits`);
    const entries = hist.body?.entries ?? [];
    const acc = allSql('SELECT credit_balance FROM accounts WHERE id = ?', [id])[0];
    const last = entries[entries.length - 1];
    expect(entries.length === 5 && last?.balance_after === expected && acc.credit_balance === expected && hist.body?.credit_balance === expected, `konsistensi gagal: ${JSON.stringify({ entries, acc, expected })}`);
    return `ops=${ops.join(',')} expected=${expected} account.credit_balance=${acc.credit_balance} last.balance_after=${last?.balance_after} entries=${entries.length} konsisten=true`;
  });

  await check('F19 report low: saldo 0 + throwaway muncul; durable dan yang bersaldo tidak', async () => {
    runSql("DELETE FROM providers WHERE slug IN ('f19-throw', 'f19-dur')");
    runSql("INSERT INTO providers (slug, name, trial_kind) VALUES ('f19-throw', 'F19 Throwaway', 'throwaway')");
    runSql("INSERT INTO providers (slug, name, trial_kind) VALUES ('f19-dur', 'F19 Durable', 'durable')");
    const idThrow = f19Acc('f19-low-throw@f19.test', 'f19-throw', '0');
    const idDur = f19Acc('f19-low-dur@f19.test', 'f19-dur', '0');
    const idRich = f19Acc('f19-low-rich@f19.test', 'f19-throw', '50');
    const res = await getJson('/api/report/low');
    expect(res.status === 200 && Array.isArray(res.body?.accounts), `report low: ${res.status} ${res.raw.slice(0, 200)}`);
    const ids = res.body.accounts.map((a) => a.id);
    expect(ids.includes(idThrow), `throwaway saldo 0 tidak muncul: ${JSON.stringify(ids)}`);
    expect(!ids.includes(idDur), `durable ikut muncul: ${JSON.stringify(ids)}`);
    expect(!ids.includes(idRich), `throwaway bersaldo ikut muncul: ${JSON.stringify(ids)}`);
    const row = res.body.accounts.find((a) => a.id === idThrow);
    expect(row.trial_kind === 'throwaway' && row.credit_balance === 0, `baris low: ${JSON.stringify(row)}`);
    return `throw_id=${idThrow} muncul=true dur_id=${idDur} muncul=false rich_id=${idRich} muncul=false count=${res.body.count} baris(throw)={id:${row.id},provider:${row.provider_slug},saldo:${row.credit_balance},trial:${row.trial_kind}}`;
  });

  // ================= Fase 19 closure (tutup celah F19) =================

  await check('F19 closure (1) days_until_zero null saat saldo <= 0 maupun laju 0', async () => {
    const negId = allSql("SELECT id FROM accounts WHERE alias = 'f19-a@f19.test'")[0]?.id;
    const negBurn = await getJson(`/api/accounts/${negId}/burn`);
    expect(
      negBurn.status === 200 && negBurn.body?.credit_balance === -10 && negBurn.body?.rate_per_day > 0 && negBurn.body?.days_until_zero === null,
      `burn saldo negatif: ${negBurn.raw.slice(0, 240)}`,
    );
    const zeroId = f19Acc('f19-zero@f19.test');
    const top = await postJson(`/api/accounts/${zeroId}/credits`, { delta: 50, reason: 'topup' });
    expect(top.status === 200, `topup: ${top.status}`);
    const zeroBurn = await getJson(`/api/accounts/${zeroId}/burn`);
    expect(
      zeroBurn.status === 200 && zeroBurn.body?.credit_balance === 50 && zeroBurn.body?.rate_per_day === 0 && zeroBurn.body?.days_until_zero === null,
      `burn laju nol: ${zeroBurn.raw.slice(0, 240)}`,
    );
    return `saldo_negatif=${negBurn.body.credit_balance} laju=${negBurn.body.rate_per_day} days=${negBurn.body.days_until_zero} saldo_positif=${zeroBurn.body.credit_balance} laju=${zeroBurn.body.rate_per_day} days=${zeroBurn.body.days_until_zero}`;
  });

  await check('F19 closure (1/5) burn hanya menghitung 7 hari: entri 8 hari lalu diabaikan', async () => {
    const id = f19Acc('f19-old@f19.test');
    const top = await postJson(`/api/accounts/${id}/credits`, { delta: 100, reason: 'topup' });
    expect(top.status === 200, `topup: ${top.status}`);
    runSql(
      "INSERT INTO credits_ledger (account_id, delta, reason, balance_after, created_at) VALUES (?, -50, 'usage', 50, datetime('now', '-8 days'))",
      [id],
    );
    const before = await getJson(`/api/accounts/${id}/burn`);
    expect(
      before.status === 200 && before.body?.total_delta_negatif === 0 && before.body?.rate_per_day === 0 && before.body?.days_until_zero === null,
      `burn dengan entri 8 hari: ${before.raw.slice(0, 240)}`,
    );
    const recent = await postJson(`/api/accounts/${id}/credits`, { delta: -5, reason: 'usage' });
    expect(recent.status === 200, `recent -5: ${recent.status}`);
    const after = await getJson(`/api/accounts/${id}/burn`);
    const expectedDays = Math.ceil(95 / (5 / 7));
    expect(
      after.status === 200 && after.body?.total_delta_negatif === -5 && after.body?.days_until_zero === expectedDays,
      `burn setelah entri terkini: ${after.raw.slice(0, 240)}`,
    );
    return `hanya_lama: total=${before.body.total_delta_negatif} laju=${before.body.rate_per_day} days=${before.body.days_until_zero}; dengan_terkini: total=${after.body.total_delta_negatif} saldo=${after.body.credit_balance} laju=${after.body.rate_per_day} days=${after.body.days_until_zero} expected=${expectedDays}`;
  });

  await check('F19 closure (2) delta 0 / bukan bilangan bulat dan reason kosong / >64 karakter -> 422', async () => {
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f19-zero@f19.test'")[0]?.id;
    const before = await getJson(`/api/accounts/${id}/credits`);
    const cases = [
      [{ delta: 0, reason: 'topup' }, 'delta'],
      [{ delta: 1.5, reason: 'topup' }, 'delta'],
      [{ delta: '5', reason: 'topup' }, 'delta'],
      [{ delta: 5, reason: '' }, 'reason'],
      [{ delta: 5, reason: 'x'.repeat(65) }, 'reason'],
    ];
    const observed = [];
    for (const [payload, field] of cases) {
      const res = await postJson(`/api/accounts/${id}/credits`, payload);
      expect(
        res.status === 422 && res.body?.code === 'VALIDATION' && res.body?.detail?.field === field,
        `payload=${JSON.stringify(payload)} -> ${res.status} ${res.raw.slice(0, 180)}`,
      );
      observed.push(`${res.status}:${res.body?.detail?.field}`);
    }
    const after = await getJson(`/api/accounts/${id}/credits`);
    expect(after.body?.count === before.body?.count && after.body?.credit_balance === before.body?.credit_balance, `state berubah: ${after.raw.slice(0, 200)}`);
    return `kasus=${cases.length} hasil=[${observed.join(',')}] entri=${after.body?.count} saldo=${after.body?.credit_balance}`;
  });

  await check('F19 closure (3) GET /api/accounts/:id/credits mengembalikan entri terurut + saldo', async () => {
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f19-c@f19.test'")[0]?.id;
    const hist = await getJson(`/api/accounts/${id}/credits`);
    const entries = hist.body?.entries ?? [];
    const deltas = entries.map((e) => e.delta);
    const ids = entries.map((e) => e.id);
    const ordered = ids.every((v, i) => i === 0 || v > ids[i - 1]);
    expect(hist.status === 200 && hist.body?.credit_balance === 45, `history: ${hist.raw.slice(0, 200)}`);
    expect(
      entries.length === 5 && ordered && JSON.stringify(deltas) === JSON.stringify([100, -30, -20, 5, -10]) && entries[4].balance_after === hist.body.credit_balance,
      `entri tidak terurut/konsisten: ${JSON.stringify({ ids, deltas, balance: hist.body?.credit_balance })}`,
    );
    return `account_id=${id} saldo=${hist.body.credit_balance} count=${hist.body.count} ids=[${ids.join(',')}] deltas=[${deltas.join(',')}] terurut=true`;
  });

  await check('F19 closure (4) atomik: 10 request paralel +1 dari saldo 0 -> saldo 10, balance_after unik 1..10', async () => {
    const id = f19Acc('f19-par@f19.test');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => postJson(`/api/accounts/${id}/credits`, { delta: 1, reason: 'topup' })),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 200), `status paralel: ${statuses.join(',')} body0=${results[0]?.raw?.slice(0, 200)}`);
    const hist = await getJson(`/api/accounts/${id}/credits`);
    const entries = hist.body?.entries ?? [];
    const ledgers = entries.map((e) => e.balance_after).sort((a, b) => a - b);
    const responses = results.map((r) => r.body?.entry?.balance_after).sort((a, b) => a - b);
    const acc = allSql('SELECT credit_balance FROM accounts WHERE id = ?', [id])[0];
    const expected = '1,2,3,4,5,6,7,8,9,10';
    expect(
      hist.status === 200 && hist.body?.credit_balance === 10 && hist.body?.count === 10 && ledgers.join(',') === expected && acc?.credit_balance === 10,
      `state akhir: ${JSON.stringify({ balance: hist.body?.credit_balance, count: hist.body?.count, ledgers, acc })}`,
    );
    expect(responses.join(',') === expected, `respons balance_after tidak unik 1..10: ${responses.join(',')}`);
    return `paralel=10 status=200${statuses.filter((s) => s === 200).length === 10 ? '' : '?'} saldo=${hist.body.credit_balance} count=${hist.body.count} balance_after=[${ledgers.join(',')}] unik=true account.credit_balance=${acc.credit_balance}`;
  });

  // ================= Fase 20 — M10 rescue queue =================

  const f20Acc = (alias, state = 'active') => {
    runSql('DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias = ?)', [alias]);
    runSql('DELETE FROM accounts WHERE alias = ?', [alias]);
    runSql(
      'INSERT INTO accounts (alias, provider_slug, email, state) VALUES (?, ?, ?, ?)',
      [alias, 'f20-p', `${alias}@example.com`, state],
    );
    return allSql('SELECT id FROM accounts WHERE alias = ? ORDER BY id DESC LIMIT 1', [alias])[0]?.id;
  };

  await check('F20 akun cooling -> item pending dengan checklist cooling', async () => {
    const id = f20Acc('f20-a@f20.test', 'active');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'uji-rescue' });
    expect(tr.status === 200 && tr.body?.to === 'cooling', `transisi cooling: ${tr.status} ${tr.raw.slice(0, 200)}`);
    const list = await getJson('/api/rescue?state=pending');
    expect(list.status === 200 && Array.isArray(list.body?.items), `list rescue: ${list.status} ${list.raw.slice(0, 200)}`);
    const item = list.body.items.find((x) => x.account_id === id);
    const expectedChecklist = ['cek email terbaru', 'login manual', 'isi TOTP', 'catat hasil'];
    expect(
      item && item.reason === 'cooling' && item.state === 'pending' && JSON.stringify(item.checklist) === JSON.stringify(expectedChecklist),
      `item cooling: ${JSON.stringify(item)}`,
    );
    return `account_id=${id} rescue_id=${item.id} reason=${item.reason} state=${item.state} checklist=${JSON.stringify(item.checklist)}`;
  });

  await check('F20 enqueue ganda -> tetap satu item terbuka per akun', async () => {
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f20-a@f20.test'")[0]?.id;
    const back = await postJson(`/api/accounts/${id}/transition`, { to: 'active', reason: 'uji-duplikat' });
    expect(back.status === 200, `kembali active: ${back.status} ${back.raw.slice(0, 160)}`);
    const again = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'uji-duplikat' });
    expect(again.status === 200, `cooling lagi: ${again.status} ${again.raw.slice(0, 160)}`);
    const rows = allSql('SELECT id, state FROM rescue_queue WHERE account_id = ? ORDER BY id', [id]);
    const list = await getJson('/api/rescue');
    const open = (list.body?.items ?? []).filter((x) => x.account_id === id);
    expect(rows.length === 1 && open.length === 1 && open[0].state === 'pending', `duplikat: rows=${JSON.stringify(rows)} open=${JSON.stringify(open)}`);
    return `account_id=${id} baris_db=${rows.length} item_terbuka=${open.length} rescue_id=${open[0].id}`;
  });

  await check('F20 PATCH working lalu done -> akun active, fail_count 0, cooling_at NULL, event rescue.done, closed_at terisi', async () => {
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f20-a@f20.test'")[0]?.id;
    const rid = allSql("SELECT id FROM rescue_queue WHERE account_id = ? AND state IN ('pending','working')", [id])[0]?.id;
    runSql("UPDATE accounts SET fail_count = 3, cooling_at = datetime('now') WHERE id = ?", [id]);
    const work = await patchJson(`/api/rescue/${rid}`, { state: 'working', checklist: ['cek manual', 'selesai'] });
    expect(work.status === 200 && work.body?.item?.state === 'working' && JSON.stringify(work.body.item.checklist) === JSON.stringify(['cek manual', 'selesai']), `working: ${work.status} ${work.raw.slice(0, 200)}`);
    const done = await patchJson(`/api/rescue/${rid}`, { state: 'done' });
    expect(done.status === 200 && done.body?.item?.state === 'done' && !!done.body?.item?.closed_at, `done: ${done.status} ${done.raw.slice(0, 200)}`);
    const acc = allSql('SELECT state, fail_count, cooling_at FROM accounts WHERE id = ?', [id])[0];
    expect(acc?.state === 'active' && acc?.fail_count === 0 && acc?.cooling_at === null, `akun setelah done: ${JSON.stringify(acc)}`);
    const events = allSql("SELECT kind, ref FROM events WHERE kind = 'rescue.done' AND ref = 'f20-a@f20.test'");
    expect(events.length === 1, `event rescue.done: ${JSON.stringify(events)}`);
    return `rescue_id=${rid} working=${work.body.item.state} done=${done.body.item.state} closed_at=${done.body.item.closed_at} akun=${acc.state}/fail=${acc.fail_count}/cooling_at=${acc.cooling_at} event=${events[0].kind}`;
  });

  await check('F20 abandoned -> akun tetap dormant, event rescue.abandoned, closed_at terisi', async () => {
    const id = f20Acc('f20-b@f20.test', 'cooling');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'dormant', reason: 'uji-abandon' });
    expect(tr.status === 200 && tr.body?.to === 'dormant', `transisi dormant: ${tr.status} ${tr.raw.slice(0, 200)}`);
    const list = await getJson('/api/rescue?state=pending');
    const item = (list.body?.items ?? []).find((x) => x.account_id === id);
    const expectedChecklist = ['cek apakah akun masih ada', 'reset password bila bisa', 'login ulang', 'catat hasil'];
    expect(item && item.reason === 'dormant' && JSON.stringify(item.checklist) === JSON.stringify(expectedChecklist), `item dormant: ${JSON.stringify(item)}`);
    const ab = await patchJson(`/api/rescue/${item.id}`, { state: 'abandoned' });
    expect(ab.status === 200 && ab.body?.item?.state === 'abandoned' && !!ab.body?.item?.closed_at, `abandoned: ${ab.status} ${ab.raw.slice(0, 200)}`);
    const acc = allSql('SELECT state FROM accounts WHERE id = ?', [id])[0];
    expect(acc?.state === 'dormant', `state akun setelah abandoned: ${JSON.stringify(acc)}`);
    const events = allSql("SELECT kind FROM events WHERE kind = 'rescue.abandoned' AND ref = 'f20-b@f20.test'");
    expect(events.length === 1, `event rescue.abandoned: ${JSON.stringify(events)}`);
    return `rescue_id=${item.id} reason=${item.reason} state=${ab.body.item.state} closed_at=${ab.body.item.closed_at} akun=${acc.state} event=${events[0].kind}`;
  });

  await check('F20 item pending 15 hari -> 1 alert warn rescue.stale, cron ulang tidak menambah', async () => {
    const id = f20Acc('f20-c@f20.test', 'cooling');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'dormant', reason: 'uji-stale' });
    expect(tr.status === 200, `transisi stale: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const rid = allSql("SELECT id FROM rescue_queue WHERE account_id = ? AND state IN ('pending','working')", [id])[0]?.id;
    runSql("UPDATE rescue_queue SET created_at = datetime('now', '-15 days') WHERE id = ?", [rid]);
    const cron1 = await runCron('*/15 * * * *');
    expect(cron1.status === 200, `cron1 stale: ${cron1.status} ${cron1.raw.slice(0, 200)}`);
    const alerts1 = allSql("SELECT id, severity FROM alerts WHERE kind = 'rescue.stale' AND ref = 'f20-c@f20.test'");
    expect(alerts1.length === 1 && alerts1[0].severity === 'warn', `alert stale pertama: ${JSON.stringify(alerts1)}`);
    const cron2 = await runCron('*/15 * * * *');
    expect(cron2.status === 200, `cron2 stale: ${cron2.status}`);
    const alerts2 = allSql("SELECT id, severity FROM alerts WHERE kind = 'rescue.stale' AND ref = 'f20-c@f20.test'");
    expect(alerts2.length === 1, `alert stale berulang: ${JSON.stringify(alerts2)}`);
    return `rescue_id=${rid} umur=-15hari cron1=${cron1.status} alerts=${alerts1.length}/${alerts1[0].severity} cron2=${cron2.status} alerts_setelah_cron2=${alerts2.length}`;
  });

  await check('F20 dashboard menampilkan panel rescue + item dan tombol Ambil/Selesai', async () => {
    const id = f20Acc('f20-d@f20.test', 'active');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'uji-dashboard' });
    expect(tr.status === 200, `transisi dashboard: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const monRes = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
    const html = await monRes.text();
    expect(monRes.status === 200, `/monitor: ${monRes.status}`);
    expect(html.includes('Antrean rescue') && html.includes('id="rescue"') && html.includes('Ambil') && html.includes('Selesai'), 'panel/tombol rescue tidak ditemukan di HTML');
    const viaDash = await f12Get('/api/dashboard/rescue');
    const item = (viaDash.body?.items ?? []).find((x) => x.account_id === id);
    expect(viaDash.status === 200 && !!item && item.state === 'pending', `dashboard rescue API: ${viaDash.status} ${viaDash.raw.slice(0, 200)}`);
    const patchDash = await f12Mutate(`/api/dashboard/rescue/${item.id}`, 'PATCH', { state: 'working' });
    expect(patchDash.status === 200 && patchDash.body?.item?.state === 'working', `dashboard PATCH: ${patchDash.status} ${patchDash.raw.slice(0, 200)}`);
    return `account_id=${id} rescue_id=${item.id} html_panel=true tombol=Ambil,Selesai dashboard_api=${viaDash.status} patch=${patchDash.status}/${patchDash.body.item.state}`;
  });

  // ================= Fase 20 closure (tutup celah F20) =================

  await check('F20 closure (1) probe.recovered menutup item rescue: state=done, closed_by=probe, closed_at, event rescue.auto', async () => {
    runSql("DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias = 'f20-probe@f20.test')");
    runSql("DELETE FROM events WHERE ref = 'f20-probe@f20.test'");
    runSql("DELETE FROM accounts WHERE alias = 'f20-probe@f20.test'");
    runSql("DELETE FROM adapters WHERE provider_slug = 'f20-probe'");
    runSql("DELETE FROM providers WHERE slug = 'f20-probe'");
    runSql("INSERT INTO providers (slug, name, health_url) VALUES ('f20-probe', 'F20 Probe', ?)", [
      `${F6_MOCK_BASE}/health?code=200`,
    ]);
    runSql(
      "INSERT INTO adapters (provider_slug, base_url, auth_style, extra_headers, timeout_ms, enabled) VALUES ('f20-probe', ?, 'none', ?, 5000, 1)",
      [F6_MOCK_BASE, JSON.stringify({ 'x-mock-ua': F6_MOCK_UA })],
    );
    runSql(
      "INSERT INTO accounts (alias, provider_slug, email, state) VALUES ('f20-probe@f20.test', 'f20-probe', 'f20-probe@example.com', 'active')",
    );
    const id = allSql("SELECT id FROM accounts WHERE alias = 'f20-probe@f20.test'")[0]?.id;
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'f20-probe' });
    expect(tr.status === 200, `transisi cooling: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const rid = allSql("SELECT id FROM rescue_queue WHERE account_id = ? AND state = 'pending'", [id])[0]?.id;
    expect(!!rid, 'item rescue pending tidak dibuat');
    const cron = await runCron('*/15 * * * *');
    expect(cron.status === 200, `cron probe: ${cron.status} ${cron.raw.slice(0, 200)}`);
    const item = allSql('SELECT state, closed_at, closed_by FROM rescue_queue WHERE id = ?', [rid])[0];
    expect(
      item?.state === 'done' && item?.closed_by === 'probe' && !!item?.closed_at,
      `item setelah probe: ${JSON.stringify(item)}`,
    );
    const acc = allSql('SELECT state FROM accounts WHERE id = ?', [id])[0];
    expect(acc?.state === 'active', `akun setelah probe: ${JSON.stringify(acc)}`);
    const ev = allSql("SELECT kind, ref FROM events WHERE kind = 'rescue.auto' AND ref = 'f20-probe@f20.test'");
    const rec = allSql("SELECT kind FROM events WHERE kind = 'probe.recovered' AND ref = 'f20-probe@f20.test'");
    expect(ev.length === 1 && rec.length === 1, `event: rescue.auto=${JSON.stringify(ev)} probe.recovered=${JSON.stringify(rec)}`);
    return `account_id=${id} rescue_id=${rid} state=done closed_by=${item.closed_by} closed_at=${item.closed_at} akun=${acc.state} event=rescue.auto`;
  });

  await check('F20 closure (2) PATCH state di luar enum / checklist bukan array -> 422', async () => {
    const id = f20Acc('f20-val@f20.test', 'active');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'f20-val' });
    expect(tr.status === 200, `transisi: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const rid = allSql("SELECT id FROM rescue_queue WHERE account_id = ? AND state = 'pending'", [id])[0]?.id;
    const cases = [
      [{ state: 'bogus' }, 'state'],
      [{ state: 'working', checklist: 'bukan-array' }, 'checklist'],
      [{ state: 'working', checklist: [123] }, 'checklist'],
    ];
    const observed = [];
    for (const [payload, field] of cases) {
      const res = await patchJson(`/api/rescue/${rid}`, payload);
      expect(
        res.status === 422 && res.body?.code === 'VALIDATION' && res.body?.detail?.field === field,
        `payload=${JSON.stringify(payload)} -> ${res.status} ${res.raw.slice(0, 180)}`,
      );
      observed.push(`${res.status}:${res.body.detail.field}`);
    }
    const row = allSql('SELECT state, checklist FROM rescue_queue WHERE id = ?', [rid])[0];
    expect(row.state === 'pending', `state berubah setelah PATCH invalid: ${JSON.stringify(row)}`);
    return `rescue_id=${rid} kasus=${cases.length} hasil=[${observed.join(',')}] state_tetap=${row.state}`;
  });

  await check('F20 closure (4) done pada akun purged: item tetap ditutup, akun tetap purged, event rescue.done', async () => {
    const id = f20Acc('f20-purged@f20.test', 'active');
    const tr = await postJson(`/api/accounts/${id}/transition`, { to: 'cooling', reason: 'f20-purged' });
    expect(tr.status === 200, `transisi cooling: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const rid = allSql("SELECT id FROM rescue_queue WHERE account_id = ? AND state = 'pending'", [id])[0]?.id;
    runSql("UPDATE accounts SET state = 'purged', purged_at = datetime('now') WHERE id = ?", [id]);
    const done = await patchJson(`/api/rescue/${rid}`, { state: 'done' });
    expect(
      done.status === 200 &&
        done.body?.item?.state === 'done' &&
        done.body?.item?.closed_by === 'manual' &&
        !!done.body?.item?.closed_at,
      `done purged: ${done.status} ${done.raw.slice(0, 220)}`,
    );
    const acc = allSql('SELECT state FROM accounts WHERE id = ?', [id])[0];
    expect(acc?.state === 'purged', `akun purged berubah: ${JSON.stringify(acc)}`);
    const ev = allSql("SELECT kind FROM events WHERE kind = 'rescue.done' AND ref = 'f20-purged@f20.test'");
    expect(ev.length === 1, `event rescue.done: ${JSON.stringify(ev)}`);
    return `rescue_id=${rid} state=${done.body.item.state} closed_by=${done.body.item.closed_by} closed_at=${done.body.item.closed_at} akun=${acc.state} event=rescue.done`;
  });

  // ================= Fase 21 — M20 webhook & DLQ =================

  const f21Acc = (alias, state = 'active') => {
    runSql('DELETE FROM rescue_queue WHERE account_id IN (SELECT id FROM accounts WHERE alias = ?)', [alias]);
    runSql('DELETE FROM accounts WHERE alias = ?', [alias]);
    runSql("INSERT INTO accounts (alias, provider_slug, email, state) VALUES (?, 'f21-p', ?, ?)", [
      alias,
      `${alias}@example.com`,
      state,
    ]);
    return allSql('SELECT id FROM accounts WHERE alias = ? ORDER BY id DESC LIMIT 1', [alias])[0]?.id;
  };

  const F21_SECRET = 's3cret-webhook-01';

  const f21ClearWebhooks = () => {
    runSql("DELETE FROM webhook_queue WHERE webhook_id IN (SELECT id FROM webhooks WHERE url LIKE '%f21%')");
    runSql("DELETE FROM dlq WHERE body_json LIKE '%f21-%'");
    runSql("DELETE FROM webhooks WHERE url LIKE '%f21%'");
  };

  await check('F21 webhook CRUD: POST 201, GET tanpa secret, PATCH enabled, DELETE', async () => {
    f21ClearWebhooks();
    const created = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook?tag=f21-crud`,
      secret: F21_SECRET,
      events: ['otp.received', 'account.cooling'],
    });
    expect(created.status === 201 && !!created.body?.webhook?.id, `POST webhooks: ${created.status} ${created.raw.slice(0, 200)}`);
    const wh = created.body.webhook;
    expect(
      !('secret' in wh) &&
        wh.enabled === true &&
        JSON.stringify(wh.events) === JSON.stringify(['otp.received', 'account.cooling']),
      `bentuk webhook: ${JSON.stringify(wh)}`,
    );
    const list = await getJson('/api/webhooks');
    expect(list.status === 200 && !list.raw.includes('"secret"') && !list.raw.includes('s3cret'), `secret bocor di GET: ${list.raw.slice(0, 300)}`);
    expect(list.body.webhooks.some((w) => w.id === wh.id), 'webhook hilang dari list');
    const off = await patchJson(`/api/webhooks/${wh.id}`, { enabled: false });
    expect(off.status === 200 && off.body?.webhook?.enabled === false, `PATCH enabled=false: ${off.status} ${off.raw.slice(0, 200)}`);
    const del = await deleteJson(`/api/webhooks/${wh.id}`);
    expect(del.status === 200 && del.body?.deleted === true, `DELETE: ${del.status} ${del.raw.slice(0, 200)}`);
    const after = await getJson('/api/webhooks');
    expect(!after.body.webhooks.some((w) => w.id === wh.id), 'webhook masih ada setelah DELETE');
    return `id=${wh.id} events=${JSON.stringify(wh.events)} enabled=false_ok=true secret_bocor=false delete=${del.status}`;
  });

  await check('F21 validasi: http non-lokal 422; events kosong / di luar daftar 422; secret <16 / >128 422', async () => {
    const cases = [
      [{ url: 'http://example.com/hook?f21=1', secret: F21_SECRET, events: ['otp.received'] }, 'url'],
      [{ url: `${F6_MOCK_BASE}/__hook?tag=f21-val`, secret: F21_SECRET, events: [] }, 'events'],
      [{ url: `${F6_MOCK_BASE}/__hook?tag=f21-val`, secret: F21_SECRET, events: ['otp.received', 'nope'] }, 'events'],
      [{ url: `${F6_MOCK_BASE}/__hook?tag=f21-val`, secret: 'terlalu-pendek', events: ['otp.received'] }, 'secret'],
      [{ url: `${F6_MOCK_BASE}/__hook?tag=f21-val`, secret: 'x'.repeat(129), events: ['otp.received'] }, 'secret'],
    ];
    const observed = [];
    for (const [payload, field] of cases) {
      const res = await postJson('/api/webhooks', payload);
      expect(
        res.status === 422 && res.body?.code === 'VALIDATION' && res.body?.detail?.field === field,
        `payload=${JSON.stringify(payload)} -> ${res.status} ${res.raw.slice(0, 200)}`,
      );
      observed.push(`${res.status}:${res.body.detail.field}`);
    }
    const list = await getJson('/api/webhooks');
    expect(!list.body.webhooks.some((w) => w.url.includes('f21-val')), 'webhook invalid tersimpan');
    return `kasus=${cases.length} hasil=[${observed.join(',')}]`;
  });

  await check('F21 filter event & webhook disabled: tidak diantrekan / tidak dikirim', async () => {
    f21ClearWebhooks();
    await mockStats(true);
    const a = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook?tag=f21-filter`,
      secret: F21_SECRET,
      events: ['purge.done'],
    });
    expect(a.status === 201, `buat filter: ${a.status} ${a.raw.slice(0, 160)}`);
    const id1 = f21Acc('f21-filter@f21.test');
    const tr1 = await postJson(`/api/accounts/${id1}/transition`, { to: 'cooling', reason: 'f21-filter' });
    expect(tr1.status === 200, `transisi filter: ${tr1.status} ${tr1.raw.slice(0, 160)}`);
    const q1 = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [a.body.webhook.id])[0].n;
    expect(q1 === 0, `event di luar filter masuk antrean: ${q1}`);
    await runCron('* * * * *');
    let stats = await mockStats();
    expect(stats.hook_calls === 0, `hook terpanggil untuk event di luar filter: ${JSON.stringify(stats)}`);
    const b = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook?tag=f21-disabled`,
      secret: F21_SECRET,
      events: ['account.cooling'],
    });
    expect(b.status === 201, `buat disabled: ${b.status} ${b.raw.slice(0, 160)}`);
    const off = await patchJson(`/api/webhooks/${b.body.webhook.id}`, { enabled: false });
    expect(off.status === 200 && off.body.webhook.enabled === false, `nonaktifkan: ${off.status} ${off.raw.slice(0, 160)}`);
    const id2 = f21Acc('f21-disabled@f21.test');
    const tr2 = await postJson(`/api/accounts/${id2}/transition`, { to: 'cooling', reason: 'f21-disabled' });
    expect(tr2.status === 200, `transisi disabled: ${tr2.status} ${tr2.raw.slice(0, 160)}`);
    const q2 = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [b.body.webhook.id])[0].n;
    expect(q2 === 0, `webhook disabled tetap diantrekan: ${q2}`);
    await runCron('* * * * *');
    stats = await mockStats();
    expect(stats.hook_calls === 0, `hook disabled terkirim: ${JSON.stringify(stats)}`);
    f21ClearWebhooks();
    return `filter: antrean=${q1} hook_calls=0; disabled: antrean=${q2} hook_calls=0`;
  });

  await check('F21 pengiriman: x-ts + x-sig valid -> receiver 200; sig salah / ts >300s -> 401', async () => {
    f21ClearWebhooks();
    await mockStats(true);
    const created = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook?tag=f21-deliver`,
      secret: F21_SECRET,
      events: ['account.cooling'],
    });
    expect(created.status === 201, `buat deliver: ${created.status} ${created.raw.slice(0, 160)}`);
    const wh = created.body.webhook;
    const accId = f21Acc('f21-deliver@f21.test');
    const tr = await postJson(`/api/accounts/${accId}/transition`, { to: 'cooling', reason: 'f21-deliver' });
    expect(tr.status === 200, `transisi deliver: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const queued = allSql('SELECT id, event, body_json FROM webhook_queue WHERE webhook_id = ?', [wh.id]);
    expect(queued.length === 1 && queued[0].event === 'account.cooling', `antrean: ${JSON.stringify(queued)}`);
    const cron = await runCron('* * * * *');
    expect(cron.status === 200, `cron webhook: ${cron.status} ${cron.raw.slice(0, 200)}`);
    let stats = await mockStats();
    expect(
      stats.hook_calls === 1 && stats.hook_ok === 1 && stats.last_hook_event === 'account.cooling',
      `receiver stats: ${JSON.stringify(stats)}`,
    );
    const payload = stats.hook_payloads[stats.hook_payloads.length - 1];
    expect(
      payload.event === 'account.cooling' && payload.ref === 'f21-deliver@f21.test' && payload.data?.account_id === accId,
      `payload: ${JSON.stringify(payload)}`,
    );
    const left = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0].n;
    expect(left === 0, `antrean tidak dibersihkan setelah sukses: ${left}`);
    const rawBody = JSON.stringify({ event: 'direct.test', ref: 'f21-direct' });
    const now = Math.floor(Date.now() / 1000);
    const goodSig = createHmac('sha256', F21_SECRET).update(`${now}.${rawBody}`).digest('hex');
    const directGood = await fetch(`${F6_MOCK_BASE}/__hook?tag=f21-direct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ts': String(now), 'x-sig': goodSig },
      body: rawBody,
    });
    expect(directGood.status === 200, `sig valid harus 200: ${directGood.status}`);
    const directBad = await fetch(`${F6_MOCK_BASE}/__hook?tag=f21-direct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ts': String(now), 'x-sig': 'deadbeef' },
      body: rawBody,
    });
    expect(directBad.status === 401, `sig salah harus 401: ${directBad.status}`);
    const oldTs = now - 301;
    const oldSig = createHmac('sha256', F21_SECRET).update(`${oldTs}.${rawBody}`).digest('hex');
    const directOld = await fetch(`${F6_MOCK_BASE}/__hook?tag=f21-direct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ts': String(oldTs), 'x-sig': oldSig },
      body: rawBody,
    });
    expect(directOld.status === 401, `ts >300s harus 401: ${directOld.status}`);
    stats = await mockStats();
    expect(stats.hook_bad_sig >= 1 && stats.hook_bad_ts >= 1, `counter sig/ts: ${JSON.stringify(stats)}`);
    f21ClearWebhooks();
    return `delivery: ok=${stats.hook_ok} event=${payload.event} ref=${payload.ref} queue_sisa=${left}; direct: valid=200 salah=401 ts_lampau=401 bad_sig=${stats.hook_bad_sig} bad_ts=${stats.hook_bad_ts}`;
  });

  await check('F21 5 kegagalan -> DLQ attempts=5 + event webhook.dead; replay -> delivered & dlq ditandai', async () => {
    f21ClearWebhooks();
    await mockStats(true);
    const created = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook_fail?n=5&tag=f21-fail`,
      secret: F21_SECRET,
      events: ['account.cooling'],
    });
    expect(created.status === 201, `buat fail: ${created.status} ${created.raw.slice(0, 160)}`);
    const wh = created.body.webhook;
    const accId = f21Acc('f21-fail@f21.test');
    const tr = await postJson(`/api/accounts/${accId}/transition`, { to: 'cooling', reason: 'f21-fail' });
    expect(tr.status === 200, `transisi fail: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const expectedDelays = [1, 2, 4, 8];
    const observedDelays = [];
    for (let i = 1; i <= 5; i++) {
      const cron = await runCron('* * * * *');
      expect(cron.status === 200, `cron gagal #${i}: ${cron.status} ${cron.raw.slice(0, 160)}`);
      if (i < 5) {
        const row = allSql(
          "SELECT attempts, next_attempt_at, ROUND((julianday(next_attempt_at) - julianday('now')) * 1440) AS delay_min FROM webhook_queue WHERE webhook_id = ?",
          [wh.id],
        )[0];
        expect(row && row.attempts === i, `attempts setelah gagal #${i}: ${JSON.stringify(row)}`);
        expect(row.delay_min === expectedDelays[i - 1], `jeda retry #${i}: ${JSON.stringify(row)} diharapkan ${expectedDelays[i - 1]}`);
        observedDelays.push(row.delay_min);
        runSql("UPDATE webhook_queue SET next_attempt_at = datetime('now', '-1 minute') WHERE webhook_id = ?", [wh.id]);
      }
    }
    const qLeft = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0].n;
    const dlqRows = allSql('SELECT id, event, webhook_id, attempts, status, last_error, replayed_at FROM dlq WHERE webhook_id = ?', [wh.id]);
    expect(qLeft === 0 && dlqRows.length === 1, `dlq: queue=${qLeft} rows=${JSON.stringify(dlqRows)}`);
    const dlqRow = dlqRows[0];
    expect(dlqRow.attempts === 5 && dlqRow.status === 'dead' && dlqRow.event === 'account.cooling', `dlq row: ${JSON.stringify(dlqRow)}`);
    const deadEvents = allSql("SELECT kind, ref, body FROM events WHERE kind = 'webhook.dead' AND ref = 'f21-fail@f21.test'");
    expect(deadEvents.length === 1, `event webhook.dead: ${JSON.stringify(deadEvents)}`);
    let stats = await mockStats();
    expect(stats.hook_fail_calls === 5, `hook gagal: ${JSON.stringify(stats)}`);
    const list = await getJson('/api/dlq');
    const listed = (list.body?.items ?? []).find((x) => x.id === dlqRow.id);
    expect(list.status === 200 && !!listed && listed.attempts === 5 && listed.status === 'dead', `GET dlq: ${list.raw.slice(0, 300)}`);
    const replay = await postJson(`/api/dlq/${dlqRow.id}/replay`, {});
    expect(replay.status === 200 && replay.body?.delivered === true, `replay: ${replay.status} ${replay.raw.slice(0, 240)}`);
    expect(
      replay.body?.dlq?.status === 'replayed' && !!replay.body?.dlq?.replayed_at,
      `dlq setelah replay: ${JSON.stringify(replay.body?.dlq)}`,
    );
    stats = await mockStats();
    expect(stats.hook_ok === 1 && stats.last_hook_event === 'account.cooling', `receiver setelah replay: ${JSON.stringify(stats)}`);
    const listAfter = await getJson('/api/dlq');
    const listedAfter = (listAfter.body?.items ?? []).find((x) => x.id === dlqRow.id);
    expect(listedAfter?.status === 'replayed' && !!listedAfter?.replayed_at, `GET dlq setelah replay: ${JSON.stringify(listedAfter)}`);
    const replayAgain = await postJson(`/api/dlq/${dlqRow.id}/replay`, {});
    expect(
      replayAgain.status === 409 && replayAgain.body?.code === 'ALREADY_REPLAYED',
      `replay kedua harus 409 ALREADY_REPLAYED: ${replayAgain.status} ${replayAgain.raw.slice(0, 200)}`,
    );
    f21ClearWebhooks();
    return `gagal=5 jeda=[${observedDelays.join(',')}] menit queue_sisa=${qLeft} dlq_id=${dlqRow.id} attempts=${dlqRow.attempts} event=webhook.dead replay=${replay.body.delivered} status=${replay.body.dlq.status} replayed_at=${replay.body.dlq.replayed_at} replay_ulang=${replayAgain.status}:${replayAgain.body.code}`;
  });

  await check('F21 retry: x-ts dihitung ulang & x-sig ditandatangani ulang; ts lama >300s tetap diterima 200', async () => {
    f21ClearWebhooks();
    await mockStats(true);
    const created = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook_fail?n=1&tag=f21-retry`,
      secret: F21_SECRET,
      events: ['account.cooling'],
    });
    expect(created.status === 201, `buat retry: ${created.status} ${created.raw.slice(0, 160)}`);
    const wh = created.body.webhook;
    const accId = f21Acc('f21-retry@f21.test');
    const tr = await postJson(`/api/accounts/${accId}/transition`, { to: 'cooling', reason: 'f21-retry' });
    expect(tr.status === 200, `transisi retry: ${tr.status} ${tr.raw.slice(0, 160)}`);
    const now0 = Math.floor(Date.now() / 1000);
    const firstCron = await runCron('* * * * *');
    expect(firstCron.status === 200, `cron retry #1: ${firstCron.status} ${firstCron.raw.slice(0, 160)}`);
    const row1 = allSql('SELECT id, attempts, signature_ts FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0];
    expect(row1 && row1.attempts === 1, `antrean setelah gagal #1: ${JSON.stringify(row1)}`);
    const ts1 = Number(row1.signature_ts);
    expect(Number.isFinite(ts1) && Math.abs(ts1 - now0) <= 30, `signature_ts percobaan #1: ${row1.signature_ts}`);
    // Majukan next_attempt_at dan backdate signature_ts melewati 300 detik.
    runSql("UPDATE webhook_queue SET next_attempt_at = datetime('now', '-1 minute'), signature_ts = ? WHERE id = ?", [
      String(ts1 - 400),
      row1.id,
    ]);
    const secondCron = await runCron('* * * * *');
    expect(secondCron.status === 200, `cron retry #2: ${secondCron.status} ${secondCron.raw.slice(0, 160)}`);
    const left = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0].n;
    expect(left === 0, `antrean tidak kosong setelah retry sukses: ${left}`);
    const stats = await mockStats();
    const now2 = Math.floor(Date.now() / 1000);
    expect(
      stats.hook_ok === 1 &&
        stats.last_hook_event === 'account.cooling' &&
        stats.hook_bad_ts === 0 &&
        stats.hook_bad_sig === 0 &&
        Number.isFinite(stats.last_hook_ts) &&
        Math.abs(now2 - stats.last_hook_ts) <= 30,
      `receiver stats retry: ${JSON.stringify(stats)}`,
    );
    const whAfter = (await getJson('/api/webhooks')).body.webhooks.find((w) => w.id === wh.id);
    expect(whAfter?.fails === 0, `fails webhook setelah sukses: ${JSON.stringify(whAfter)}`);
    f21ClearWebhooks();
    return `gagal_ke1=1 signature_ts_awal=${row1.signature_ts} backdate=${ts1 - 400} percobaan_ke2: hook_ok=${stats.hook_ok} x_ts_baru=${stats.last_hook_ts} selisih_dari_now=${Math.abs(now2 - stats.last_hook_ts)}s bad_ts=${stats.hook_bad_ts} bad_sig=${stats.hook_bad_sig} queue_sisa=${left}`;
  });

  await check('F21 DELETE webhook: antrean miliknya dihapus, dlq tetap dengan webhook_id menggantung', async () => {
    f21ClearWebhooks();
    await mockStats(true);
    const created = await postJson('/api/webhooks', {
      url: `${F6_MOCK_BASE}/__hook_fail?n=5&tag=f21-del`,
      secret: F21_SECRET,
      events: ['account.cooling'],
    });
    expect(created.status === 201, `buat delete: ${created.status} ${created.raw.slice(0, 160)}`);
    const wh = created.body.webhook;
    const accId = f21Acc('f21-del-dlq@f21.test');
    const tr = await postJson(`/api/accounts/${accId}/transition`, { to: 'cooling', reason: 'f21-del-dlq' });
    expect(tr.status === 200, `transisi delete dlq: ${tr.status} ${tr.raw.slice(0, 160)}`);
    for (let i = 1; i <= 5; i++) {
      const cron = await runCron('* * * * *');
      expect(cron.status === 200, `cron delete-dlq #${i}: ${cron.status} ${cron.raw.slice(0, 120)}`);
      if (i < 5) {
        runSql("UPDATE webhook_queue SET next_attempt_at = datetime('now', '-1 minute') WHERE webhook_id = ?", [wh.id]);
      }
    }
    const dlqBefore = allSql('SELECT id, webhook_id, status FROM dlq WHERE webhook_id = ?', [wh.id]);
    expect(dlqBefore.length === 1 && dlqBefore[0].status === 'dead', `dlq sebelum delete: ${JSON.stringify(dlqBefore)}`);
    // Baris antrean baru yang belum terkirim.
    const acc2 = f21Acc('f21-del-queue@f21.test');
    const tr2 = await postJson(`/api/accounts/${acc2}/transition`, { to: 'cooling', reason: 'f21-del-queue' });
    expect(tr2.status === 200, `transisi delete queue: ${tr2.status} ${tr2.raw.slice(0, 160)}`);
    const queuedBefore = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0].n;
    expect(queuedBefore === 1, `antrean sebelum delete: ${queuedBefore}`);
    const del = await deleteJson(`/api/webhooks/${wh.id}`);
    expect(del.status === 200, `DELETE webhook: ${del.status} ${del.raw.slice(0, 160)}`);
    const queuedAfter = allSql('SELECT COUNT(*) AS n FROM webhook_queue WHERE webhook_id = ?', [wh.id])[0].n;
    const dlqAfter = allSql('SELECT id, webhook_id, status FROM dlq WHERE id = ?', [dlqBefore[0].id]);
    expect(queuedAfter === 0, `antrean tidak terhapus saat DELETE: ${queuedAfter}`);
    expect(
      dlqAfter.length === 1 && dlqAfter[0].webhook_id === wh.id && dlqAfter[0].status === 'dead',
      `dlq setelah DELETE: ${JSON.stringify(dlqAfter)}`,
    );
    const list = await getJson('/api/dlq');
    const listed = (list.body?.items ?? []).find((x) => x.id === dlqBefore[0].id);
    expect(listed?.webhook_id === wh.id, `GET dlq setelah DELETE: ${JSON.stringify(listed)}`);
    const webhooksAfter = (await getJson('/api/webhooks')).body.webhooks;
    const gone = !webhooksAfter.some((w) => w.id === wh.id);
    expect(gone, 'webhook masih ada di list setelah DELETE');
    f21ClearWebhooks();
    return `webhook_id=${wh.id} antrean_sebelum=${queuedBefore} antrean_sesudah=${queuedAfter} dlq_id=${dlqAfter[0].id} dlq_webhook_id=${dlqAfter[0].webhook_id} dlq_status=${dlqAfter[0].status} webhook_terhapus=${gone}`;
  });

  // ================= Fase 24 — hardening =================

  const f24 = {
    ids: [],
    alias: null,
    setupDone: false,
  };

  const f24ParseEnvFile = (target) => {
    if (!existsSync(target)) return {};
    const out = {};
    for (const row of readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (!row || row.startsWith('#')) continue;
      const index = row.indexOf('=');
      if (index < 1) continue;
      out[row.slice(0, index).trim()] = row.slice(index + 1).trim();
    }
    return out;
  };

  /** Nilai secret `.dev.vars` dianggap placeholder bila sama dengan `.dev.vars.example` dan berpola placeholder. */
  const f24IsPlaceholder = (value) => {
    if (typeof value !== 'string' || value.length < 6) return true;
    if (/^0+$/.test(value)) return true;
    if (/^0{6,}/.test(value) && new Set(value).size <= 4) return true;
    return /(dev|example|placeholder|changeme|dummy|test)/i.test(value);
  };

  const f24SensitiveKeys = ['API_KEY', 'ROUTER_KEY', 'WEBHOOK_SECRET', 'TELEGRAM_TOKEN', 'VAULT_KEY'];

  const f24RealSecrets = () => {
    const actual = readDevVars(ROOT);
    const real = [];
    let placeholders = 0;
    for (const key of f24SensitiveKeys) {
      const value = actual[key];
      if (typeof value !== 'string' || value.length < 6) continue;
      // Nilai dummy/placeholder (termasuk dummy CI di .github/workflows/ci.yml)
      // bukan secret nyata; nilai acak/hex panjang tetap dianggap nyata.
      if (f24IsPlaceholder(value)) {
        placeholders += 1;
        continue;
      }
      real.push({ key, value });
    }
    return { real, placeholders };
  };

  const f24SecurityHeaderProblems = (res) => {
    const problems = [];
    if (res.headers.get('x-content-type-options') !== 'nosniff') problems.push('x-content-type-options');
    if (res.headers.get('x-frame-options') !== 'DENY') problems.push('x-frame-options');
    if (res.headers.get('referrer-policy') !== 'no-referrer') problems.push('referrer-policy');
    const perm = res.headers.get('permissions-policy') || '';
    if (!perm.includes('camera=()') || !perm.includes('microphone=()')) problems.push('permissions-policy');
    const csp = res.headers.get('content-security-policy') || '';
    if (!csp.includes("default-src 'self'") || !csp.includes("frame-ancestors 'none'")) problems.push('content-security-policy');
    return problems;
  };

  const f24AllowedCodes = new Set([
    'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'MODEL_NOT_FOUND', 'METHOD_NOT_ALLOWED',
    'VALIDATION', 'CHECKSUM_MISMATCH', 'DECRYPT_FAILED', 'CONFLICT', 'ILLEGAL_TRANSITION',
    'SAME_STATE', 'NEED_TEST', 'PROVIDER_SKIP', 'PROVIDER_LOW_SCORE', 'PERSONA_REUSED',
    'ALIAS_TOMBSTONED', 'NEED_SECOND_DOMAIN', 'ASSET_EXHAUSTED', 'ASSET_EXPIRED',
    'INSUFFICIENT_CREDIT', 'ALREADY_REPLAYED', 'PAYLOAD_TOO_LARGE', 'KEY_MISSING',
    'ROUTER_OFF', 'MAINTENANCE', 'NO_ACCOUNT', 'NO_DOMAIN', 'ALL_FAILED', 'BUDGET', 'INTERNAL',
  ]);

  async function f24ExpectEnvelope(res, expectedStatus, expectedCode, label) {
    const isResponse = typeof res?.text === 'function';
    const raw = isResponse ? await res.text() : String(res?.raw ?? '');
    const body = parseJson(raw);
    const headers = isResponse ? res.headers : null;
    const ct = (headers?.get('content-type') || '').toLowerCase();
    expect(res.status === expectedStatus, `${label}: status ${res.status} != ${expectedStatus} body=${raw.slice(0, 200)}`);
    if (headers) expect(ct.includes('application/json'), `${label}: content-type bukan JSON (${ct})`);
    expect(body !== null && typeof body === 'object' && !Array.isArray(body), `${label}: body bukan objek JSON: ${raw.slice(0, 160)}`);
    expect(body.error === true, `${label}: error !== true`);
    expect(typeof body.code === 'string' && f24AllowedCodes.has(body.code), `${label}: code tidak dikenal (${body.code})`);
    expect(body.code === expectedCode, `${label}: code ${body.code} != ${expectedCode}`);
    expect(typeof body.message === 'string' && body.message.length > 0, `${label}: message kosong`);
    const keys = Object.keys(body);
    for (const key of keys) {
      expect(['error', 'code', 'message', 'detail'].includes(key), `${label}: key terlarang ${key}`);
    }
    expect(!/\bstack\b/i.test(raw), `${label}: raw memuat kata stack`);
    expect(!/\bat\s+[\w./-]+:\d+/.test(raw), `${label}: raw memuat pola stack trace`);
    expect(!/\.ts:\d+/.test(raw), `${label}: raw memuat lokasi source .ts`);
    if (headers) {
      const headerProblems = f24SecurityHeaderProblems(res);
      expect(headerProblems.length === 0, `${label}: header keamanan hilang (${headerProblems.join(',')})`);
    }
    return { raw, body, allow: headers?.get('allow') ?? null };
  }

  try {
    await check('F24 setup: provider f24-p, domain f24.test sehat, adapter+model_map, 3 akun aktif', async () => {
      const prov = await postJson('/api/providers', {
        slug: 'f24-p',
        name: 'F24 Perf',
        score: 80,
        status: 'active',
        window_days: 30,
      });
      expect(prov.status === 201, `buat provider f24-p: ${prov.status} ${prov.raw.slice(0, 200)}`);
      const dom = await postJson('/api/domains', { domain: 'f24.test', role: 'standby' });
      expect(dom.status === 201, `buat domain f24.test: ${dom.status} ${dom.raw.slice(0, 200)}`);
      markHealthy(['f24.test']);
      const ad = await postJson('/api/adapters', {
        provider_slug: 'f24-p',
        base_url: F6_MOCK_BASE,
        auth_style: 'bearer',
        extra_headers: { 'x-mock-ua': F6_MOCK_UA },
        timeout_ms: 5000,
      });
      expect(ad.status === 201, `buat adapter f24-p: ${ad.status} ${ad.raw.slice(0, 200)}`);
      const tested = await postJson('/api/adapters/f24-p/test', {});
      expect(tested.status === 200 && tested.body?.status === 200, `test adapter f24-p: ${tested.status} ${tested.raw.slice(0, 200)}`);
      const enabled = await patchJson('/api/adapters/f24-p', { enabled: true });
      expect(enabled.status === 200, `enable adapter f24-p: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
      const mm = await postJson('/api/model_map', {
        alias: 'f24-p/m1',
        provider_slug: 'f24-p',
        upstream_model: 'mock-1',
        tier: 'cheap',
        cache_ttl: 0,
      });
      expect(mm.status === 201, `buat model_map f24-p/m1: ${mm.status} ${mm.raw.slice(0, 200)}`);
      const ids = [];
      for (let i = 1; i <= 3; i += 1) {
        const alias = `f24-a${i}@f24.test`;
        const acc = await postJson('/api/accounts', {
          alias,
          provider_slug: 'f24-p',
          email: alias,
          state: 'active',
          health: 'ok',
        });
        expect(acc.status === 201, `buat akun ${alias}: ${acc.status} ${acc.raw.slice(0, 200)}`);
        const id = acc.body?.account?.id;
        expect(typeof id === 'number', `id akun ${alias} tidak ada`);
        ids.push(id);
        runSql(
          `UPDATE accounts
              SET access_token = 'code:200;delay=120', refresh_token = NULL,
                  daily_quota = 100, max_concurrency = 100,
                  used_today = 0, used_total = 0, inflight = 0, fail_count = 0,
                  cooldown_until = NULL, last_used = ?
            WHERE id = ?`,
          [`2026-01-01T00:0${i}:00Z`, id],
        );
      }
      f24.ids = ids;
      f24.setupDone = true;
      return `provider=f24-p akun=${ids.join(',')} adapter=200 enabled=true model_map=f24-p/m1`;
    });

    await check('F24 (a) akar masalah [148]: chunked 2 MB diulang 5x single-attempt -> 413 utuh tanpa terminated/retry', async () => {
      const attempts = [];
      for (let i = 0; i < 5; i += 1) {
        let res = null;
        let raw = '';
        let failed = null;
        try {
          res = await fetch(`${BASE}/api/accounts`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(1024 * 1024));
                controller.enqueue(new Uint8Array(1024 * 1024));
                controller.close();
              },
            }),
            duplex: 'half',
          });
          raw = await res.text();
        } catch (error) {
          failed = error instanceof Error ? error.message : String(error);
        }
        expect(failed === null, `percobaan ${i + 1} terminated: ${failed}`);
        expect(res.status === 413, `percobaan ${i + 1}: status ${res.status} ${raw.slice(0, 160)}`);
        const body = parseJson(raw);
        expect(body?.error === true && body?.code === 'PAYLOAD_TOO_LARGE', `percobaan ${i + 1}: body ${raw.slice(0, 160)}`);
        attempts.push(`${res.status}:${body.code}`);
      }
      return `percobaan=5 hasil=${attempts.join(',')} retried=false terminated=0`;
    });

    await check('F24 (b) 50 request paralel ke 3 akun: 0 5xx, inflight 0, tepat 50 baris requests', async () => {
      expect(f24.setupDone, 'setup F24 belum selesai');
      const ids = f24.ids;
      // Reset counter + seed sticky deterministik supaya 50 request paralel
      // tersebar merata ke 3 akun (17/17/16) tanpa fallback inflight_full.
      runSql(
        "UPDATE accounts SET used_today = 0, used_total = 0, inflight = 0, fail_count = 0, cooldown_until = NULL WHERE provider_slug = 'f24-p'",
      );
      const sessionIds = Array.from({ length: 50 }, (_, i) => `f24-sess-${i}`);
      {
        const { db } = openLocalDatabase(ROOT);
        try {
          db.exec("DELETE FROM sticky WHERE provider_slug = 'f24-p'");
          db.exec('BEGIN');
          const stmt = db.prepare(
            "INSERT INTO sticky (session_hash, account_id, provider_slug, expires_at) VALUES (?, ?, 'f24-p', datetime('now', '+1 hour'))",
          );
          for (let i = 0; i < 50; i += 1) {
            const hash = createHash('sha256').update(sessionIds[i]).digest('hex');
            stmt.run(hash, ids[i % ids.length]);
          }
          db.exec('COMMIT');
        } finally {
          db.close();
        }
      }
      runSql("UPDATE settings SET value = '1' WHERE key = 'router_enabled'");
      runSql("UPDATE settings SET value = '0' WHERE key = 'maintenance'");
      await mockStats(true);
      const results = await Promise.all(
        sessionIds.map(async (sid) => {
          try {
            const res = await fetch(`${BASE}/v1/chat/completions`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${ROUTER_KEY}`,
                'x-session-id': sid,
              },
              body: JSON.stringify({ model: 'f24-p/m1', messages: [{ role: 'user', content: 'ping-f24' }] }),
            });
            const raw = await res.text();
            return { status: res.status, raw, account: res.headers.get('x-router-account') };
          } catch (error) {
            return { status: 0, raw: String(error), account: null };
          }
        }),
      );
      const fiveXx = results.filter((r) => r.status === 0 || r.status >= 500);
      expect(fiveXx.length === 0, `ada ${fiveXx.length} respons 5xx/error: ${fiveXx[0]?.status} ${fiveXx[0]?.raw?.slice(0, 160)}`);
      const non200 = results.filter((r) => r.status !== 200);
      expect(non200.length === 0, `ada ${non200.length} respons non-200: ${non200[0]?.status} ${non200[0]?.raw?.slice(0, 160)}`);
      const requestRows = allSql("SELECT account_id, status, err FROM requests WHERE provider_slug = 'f24-p'");
      expect(requestRows.length === 50, `jumlah baris requests=${requestRows.length} (harus 50)`);
      expect(requestRows.every((r) => r.status === 200 && r.err === null), 'ada baris requests non-200/err');
      const perAccount = allSql(
        "SELECT account_id, COUNT(*) AS n FROM requests WHERE provider_slug = 'f24-p' GROUP BY account_id ORDER BY account_id",
      );
      expect(perAccount.length === 3, `akun terpakai=${perAccount.length} (harus 3)`);
      expect(perAccount.every((r) => Number(r.n) > 0), `distribusi akun: ${JSON.stringify(perAccount)}`);
      const accounts = allSql("SELECT id, inflight, used_today, used_total FROM accounts WHERE provider_slug = 'f24-p' ORDER BY id");
      expect(accounts.every((a) => Number(a.inflight) === 0), `inflight belum 0: ${JSON.stringify(accounts)}`);
      const usedSum = accounts.reduce((sum, a) => sum + Number(a.used_today), 0);
      expect(usedSum === 50, `total used_today=${usedSum} (harus 50)`);
      const stats = await mockStats();
      const maxInflight = Number(stats.max_chat_inflight ?? 0);
      expect(maxInflight >= 20, `mock max_chat_inflight=${maxInflight} (bukti paralelisme kurang)`);
      return `status_200=50 5xx=0 requests=50 akun=${perAccount.map((r) => r.n).join('/')} inflight=0 used_today=${usedSum} max_paralel_mock=${maxInflight}`;
    });

    await check('F24 (c) p95 overhead router < 150 ms dari 20 sampel (vs baseline mock langsung)', async () => {
      runSql("UPDATE accounts SET access_token = 'code:200', refresh_token = NULL, inflight = 0 WHERE provider_slug = 'f24-p'");
      const direct = [];
      const routed = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        const directRes = await fetch(`${F6_MOCK_BASE}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mock-ua': F6_MOCK_UA },
          body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'ping-direct' }] }),
        });
        await directRes.text();
        expect(directRes.status === 200, `mock langsung #${i + 1}: ${directRes.status}`);
        direct.push(performance.now() - t0);

        const t1 = performance.now();
        const res = await fetch(`${BASE}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ROUTER_KEY}` },
          body: JSON.stringify({ model: 'f24-p/m1', messages: [{ role: 'user', content: 'ping-router' }] }),
        });
        const raw = await res.text();
        expect(res.status === 200, `router #${i + 1}: ${res.status} ${raw.slice(0, 160)}`);
        routed.push(performance.now() - t1);
      }
      const overhead = routed.map((v, i) => Math.max(0, v - direct[i]));
      const p95 = (arr) => {
        const sorted = arr.slice().sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
      };
      const p95Routed = p95(routed);
      const p95Direct = p95(direct);
      const p95Overhead = p95(overhead);
      expect(routed.length === 20 && direct.length === 20, 'jumlah sampel bukan 20');
      expect(p95Overhead < 150, `p95 overhead=${p95Overhead.toFixed(1)}ms (harus < 150ms)`);
      return `sampel=20 p95_overhead=${p95Overhead.toFixed(1)}ms p95_router=${p95Routed.toFixed(1)}ms p95_mock=${p95Direct.toFixed(1)}ms <150=true`;
    });

    await check('F24 (d) p95 GET /monitor < 500 ms dari 20 sampel (dengan cookie sesi)', async () => {
      expect(typeof f12.sessionPair === 'string' && f12.sessionPair.length > 0, 'cookie sesi F12 tidak tersedia');
      const warm = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
      expect(warm.status === 200, `warmup /monitor: ${warm.status}`);
      await warm.text();
      const samples = [];
      let okCount = 0;
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        const res = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
        const html = await res.text();
        samples.push(performance.now() - t0);
        if (res.status === 200 && html.includes('aliasfarm monitor') && html.includes("EventSource('/api/stream')")) okCount += 1;
      }
      expect(okCount === 20, `respons /monitor valid=${okCount}/20`);
      const sorted = samples.slice().sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
      expect(p95 < 500, `p95 /monitor=${p95.toFixed(1)}ms (harus < 500ms)`);
      return `sampel=20 ok=${okCount} p95=${p95.toFixed(1)}ms max=${sorted[sorted.length - 1].toFixed(1)}ms <500=true`;
    });

    await check('F24 (e) metode salah pada rute ada -> 405 METHOD_NOT_ALLOWED + Allow terurut; path tak dikenal tetap 404', async () => {
      const cases = [
        ['POST', '/api/health', 'GET, HEAD'],
        ['POST', '/v1/models', 'GET, HEAD'],
        ['DELETE', '/api/providers', 'GET, HEAD, POST'],
        ['PUT', '/api/providers/f24-p', 'GET, HEAD, PATCH, DELETE'],
        ['POST', '/monitor', 'GET, HEAD'],
        ['GET', '/v1/chat/completions', 'POST'],
      ];
      const detail = [];
      for (const [method, path, allow] of cases) {
        const res = await fetch(`${BASE}${path}`, { method });
        const out = await f24ExpectEnvelope(res, 405, 'METHOD_NOT_ALLOWED', `${method} ${path}`);
        expect(out.allow === allow, `${method} ${path}: Allow="${out.allow}" harusnya "${allow}"`);
        expect(
          out.body.detail && out.body.detail.method === method && Array.isArray(out.body.detail.allow),
          `${method} ${path}: detail tidak lengkap: ${out.raw.slice(0, 160)}`,
        );
        expect(out.body.detail.allow.join(', ') === allow, `${method} ${path}: detail.allow beda`);
        detail.push(`${method} ${path}->405 Allow=${out.allow}`);
      }
      // HEAD mengikuti GET: bukan 405.
      const head = await fetch(`${BASE}/api/health`, { method: 'HEAD' });
      expect(head.status === 200, `HEAD /api/health: ${head.status}`);
      // Path tidak dikenal tidak boleh menjadi 405, harus 404 envelope.
      const unknownNoAuth = await fetch(`${BASE}/tidak-ada-f24`, { method: 'POST' });
      await f24ExpectEnvelope(unknownNoAuth, 404, 'NOT_FOUND', 'POST /tidak-ada-f24');
      const unknownApi = await fetch(`${BASE}/api/tidak-ada-f24`, { headers: authHeaders() });
      await f24ExpectEnvelope(unknownApi, 404, 'NOT_FOUND', 'GET /api/tidak-ada-f24');
      return `${detail.join('; ')}; HEAD=200; unknown=404`;
    });

    await check('F24 (f) sapu envelope gulungan error: bentuk, code enum tertutup, tanpa stack, header keamanan ada', async () => {
      const bigPayload = JSON.stringify({
        alias: 'f24-big@f24.test',
        provider_slug: 'f24-p',
        email: 'f24-big@f24.test',
        pad: 'x'.repeat(1024 * 1024 + 128),
      });
      const scenarios = [];
      scenarios.push(['404 root GET', await fetch(`${BASE}/tidak-ada-envelope`), 404, 'NOT_FOUND']);
      scenarios.push(['404 root POST', await fetch(`${BASE}/tidak-ada-envelope`, { method: 'POST' }), 404, 'NOT_FOUND']);
      scenarios.push(['401 tanpa key', await fetch(`${BASE}/api/providers`), 401, 'UNAUTHORIZED']);
      scenarios.push(['405 POST health', await fetch(`${BASE}/api/health`, { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED']);
      scenarios.push([
        '422 slug invalid',
        await fetch(`${BASE}/api/providers`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ slug: 'BAD SLUG!', name: 'x' }),
        }),
        422,
        'VALIDATION',
      ]);
      scenarios.push([
        '409 provider duplikat',
        await fetch(`${BASE}/api/providers`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ slug: 'f24-p', name: 'duplikat' }),
        }),
        409,
        'CONFLICT',
      ]);
      scenarios.push([
        '413 body > 1 MB',
        await fetch(`${BASE}/api/accounts`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: bigPayload,
        }),
        413,
        'PAYLOAD_TOO_LARGE',
      ]);
      scenarios.push([
        '500 internal',
        await fetch(`${BASE}/api/internal/probe-500`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: '{}',
        }),
        500,
        'INTERNAL',
      ]);
      scenarios.push([
        '422 JSON rusak',
        await fetch(`${BASE}/api/providers`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: '{bad',
        }),
        422,
        'VALIDATION',
      ]);
      scenarios.push([
        '422 tipe salah',
        await fetch(`${BASE}/api/providers`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ slug: 'f24-salah', name: 123 }),
        }),
        422,
        'VALIDATION',
      ]);
      const seenCodes = new Set();
      for (const [label, res, expectedStatus, expectedCode] of scenarios) {
        const out = await f24ExpectEnvelope(res, expectedStatus, expectedCode, label);
        seenCodes.add(out.body.code);
        if (label === '500 internal') {
          expect(!out.raw.includes('ALIASFARM_INTERNAL_BOOM'), 'pesan internal bocor');
          expect(!out.raw.includes('InternalSecretError'), 'nama error internal bocor');
          expect(!out.raw.includes('admin.ts'), 'lokasi source internal bocor');
          expect(out.body.detail === undefined, '500 internal memiliki detail');
        }
        if (label === '405 POST health') {
          expect(out.allow === 'GET, HEAD', `Allow 405 di envelope sweep="${out.allow}"`);
        }
        if (label === '413 body > 1 MB') {
          expect(out.body.code === 'PAYLOAD_TOO_LARGE', '413 code salah');
        }
      }
      expect(seenCodes.size >= 6, `ragam code hanya ${seenCodes.size}`);
      return `skenario=${scenarios.length} code=${[...seenCodes].sort().join(',')} tanpa_stack=true header_keamanan=ok`;
    });

    await check('F24 (g) XSS provider name/notes: JSON mentah aman, /monitor tidak memuat payload, CSP + DOM API aman', async () => {
      const xssName = "<script>alert('f24x')</script><img src=x onerror=alert(1)>";
      const xssNotes = "<svg onload=alert('f24n')></svg><script>alert('f24note')</script>";
      const created = await postJson('/api/providers', { slug: 'f24-xss', name: xssName, notes: xssNotes });
      expect(created.status === 201, `buat provider f24-xss: ${created.status} ${created.raw.slice(0, 200)}`);
      const gotRes = await fetch(`${BASE}/api/providers/f24-xss`, { headers: authHeaders() });
      expect(gotRes.status === 200, `GET provider f24-xss: ${gotRes.status}`);
      expect((gotRes.headers.get('content-type') || '').includes('application/json'), 'provider bukan JSON');
      expect(gotRes.headers.get('x-content-type-options') === 'nosniff', 'nosniff tidak ada di provider JSON');
      const got = parseJson(await gotRes.text());
      expect(got?.provider?.name === xssName && got?.provider?.notes === xssNotes, 'name/notes tidak tersimpan mentah');
      const list = await getJson('/api/providers');
      const listed = (list.body?.providers ?? []).find((p) => p.slug === 'f24-xss');
      expect(listed?.name === xssName && listed?.notes === xssNotes, 'list provider tidak memuat mentah');
      const monitorRes = await fetch(`${BASE}/monitor`, { headers: { cookie: f12.sessionPair } });
      const monitorHtml = await monitorRes.text();
      expect(monitorRes.status === 200, `GET /monitor: ${monitorRes.status}`);
      for (const needle of ["<script>alert('f24x')</script>", "onerror=alert(1)", "alert('f24n')", "alert('f24note')"]) {
        expect(!monitorHtml.includes(needle), `/monitor memuat payload XSS: ${needle}`);
      }
      const headerProblems = f24SecurityHeaderProblems(monitorRes);
      expect(headerProblems.length === 0, `/monitor header keamanan hilang: ${headerProblems.join(',')}`);
      const loginRes = await fetch(`${BASE}/login`);
      const loginHtml = await loginRes.text();
      expect(loginRes.status === 200 && loginHtml.includes('login-form'), `GET /login: ${loginRes.status}`);
      const loginProblems = f24SecurityHeaderProblems(loginRes);
      expect(loginProblems.length === 0, `/login header keamanan hilang: ${loginProblems.join(',')}`);
      const overviewRes = await fetch(`${BASE}/api/dashboard/overview`, { headers: { cookie: f12.sessionPair } });
      const overviewRaw = await overviewRes.text();
      expect(overviewRes.status === 200, `overview dashboard: ${overviewRes.status}`);
      expect(!overviewRaw.includes("alert('f24x')") && !overviewRaw.includes('onerror=alert(1)'), 'overview memuat payload XSS');
      const pageSource = readFileSync(join(ROOT, 'src', 'http', 'dashboard-page.ts'), 'utf8');
      const dangerous = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'srcdoc'];
      const foundDangerous = dangerous.filter((token) => pageSource.includes(token));
      expect(foundDangerous.length === 0, `dashboard-page.ts memakai API berbahaya: ${foundDangerous.join(',')}`);
      expect(pageSource.includes('textContent') && pageSource.includes('createElement'), 'dashboard-page.ts tidak memakai DOM API aman');
      return `name_mentah_json=true monitor_payload_absent=true csp=ok header_error=ok dashboard_dom_bersih=true`;
    });

    await check('F24 (h) SQLi provider_slug + alias berkutip ditolak 422; data tidak berubah; alias valid 201', async () => {
      const countSnapshot = () => ({
        providers: Number(allSql('SELECT COUNT(*) AS n FROM providers')[0].n),
        accounts: Number(allSql('SELECT COUNT(*) AS n FROM accounts')[0].n),
        adapters: Number(allSql('SELECT COUNT(*) AS n FROM adapters')[0].n),
        model_map: Number(allSql('SELECT COUNT(*) AS n FROM model_map')[0].n),
        aliases: Number(allSql('SELECT COUNT(*) AS n FROM aliases')[0].n),
      });
      const before = countSnapshot();
      const sqli = "' OR 1=1 --";
      const enc = encodeURIComponent(sqli);
      const checks = [];
      const expectFieldError = async (label, res) => {
        await f24ExpectEnvelope(res, 422, 'VALIDATION', label);
        return label;
      };
      checks.push(await expectFieldError('GET provider slug SQLi', await fetch(`${BASE}/api/providers/${enc}`, { headers: authHeaders() })));
      checks.push(await expectFieldError('PATCH provider slug SQLi', await fetch(`${BASE}/api/providers/${enc}`, {
        method: 'PATCH',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ name: 'pwn' }),
      })));
      checks.push(await expectFieldError('DELETE provider slug SQLi', await fetch(`${BASE}/api/providers/${enc}`, {
        method: 'DELETE',
        headers: authHeaders(),
      })));
      checks.push(await expectFieldError('POST accounts provider_slug SQLi', await postJson('/api/accounts', {
        alias: 'f24-sqli@f24.test',
        provider_slug: sqli,
        email: 'f24-sqli@f24.test',
      })));
      checks.push(await expectFieldError('POST adapters provider_slug SQLi', await postJson('/api/adapters', {
        provider_slug: sqli,
        base_url: F6_MOCK_BASE,
        auth_style: 'none',
        timeout_ms: 5000,
      })));
      checks.push(await expectFieldError('POST adapters slug SQLi test', await postJson(`/api/adapters/${enc}/test`, {})));
      checks.push(await expectFieldError('GET adapters slug SQLi', await getJson(`/api/adapters/${enc}`)));
      checks.push(await expectFieldError('POST circuits slug SQLi reset', await postJson(`/api/circuits/${enc}/reset`, {})));
      checks.push(await expectFieldError('PATCH model_map provider SQLi', await patchJson(`/api/model_map/${enc}/m1`, { enabled: true })));
      checks.push(await expectFieldError('POST model_map provider_slug SQLi', await postJson('/api/model_map', {
        alias: 'f24-p/m1',
        provider_slug: sqli,
        upstream_model: 'mock-x',
      })));
      checks.push(await expectFieldError('POST model_map alias berkutip', await postJson('/api/model_map', {
        alias: "f24-p/m'1",
        provider_slug: 'f24-p',
        upstream_model: 'mock-x',
      })));
      checks.push(await expectFieldError('POST alias berkutip', await postJson('/api/alias', {
        provider: 'f24-p',
        alias: "f24' OR '1'='1@f24.test",
      })));
      checks.push(await expectFieldError('POST alias kutip lokal', await postJson('/api/alias', {
        provider: 'f24-p',
        alias: "f24-ok'@f24.test",
      })));
      // Provider SQLi di endpoint alias: parameterized -> 404, bukan 500/200.
      const aliasBadProv = await postJson('/api/alias', { provider: sqli });
      await f24ExpectEnvelope(aliasBadProv, 404, 'NOT_FOUND', 'POST alias provider SQLi');
      checks.push('POST alias provider SQLi->404');
      const afterBad = countSnapshot();
      expect(JSON.stringify(afterBad) === JSON.stringify(before), `data berubah oleh input berbahaya: ${JSON.stringify(before)} -> ${JSON.stringify(afterBad)}`);
      // Alias valid dengan domain sehat harus tetap bisa dibuat.
      const valid = await postJson('/api/alias', { provider: 'f24-p', alias: 'f24-ok@f24.test' });
      expect(valid.status === 201, `alias valid: ${valid.status} ${valid.raw.slice(0, 200)}`);
      expect(valid.body?.alias === 'f24-ok@f24.test', `alias valid salah: ${valid.raw.slice(0, 200)}`);
      f24.alias = valid.body;
      const dup = await postJson('/api/alias', { provider: 'f24-p', alias: 'f24-ok@f24.test' });
      await f24ExpectEnvelope(dup, 409, 'CONFLICT', 'alias duplikat');
      const afterValid = countSnapshot();
      expect(afterValid.aliases === before.aliases + 1, `jumlah alias ${before.aliases} -> ${afterValid.aliases} (harus +1)`);
      expect(afterValid.providers === before.providers && afterValid.accounts === before.accounts, 'providers/accounts berubah setelah alias valid');
      return `ditolak_422=${checks.length - 1} provider_sqli_404=1 data_tetap=true alias_valid=201 alias_dup=409`;
    });

    await check('F24 (i) semua timestamp UTC: normalisasi zona waktu, stempel waktu API/DB, audit tanpa fungsi waktu lokal', async () => {
      const utcFmt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
      const now = Date.now();
      const withinTolerance = (value) => {
        if (typeof value !== 'string' || !utcFmt.test(value)) return false;
        const ms = Date.parse(`${value.replace(' ', 'T')}Z`);
        return Number.isFinite(ms) && Math.abs(now - ms) < 120000;
      };
      const domRes = await getJson('/api/domains');
      const dom = (domRes.body?.domains ?? []).find((d) => d.domain === 'f24.test');
      expect(Boolean(dom), 'domain f24.test tidak ditemukan');
      expect(withinTolerance(dom.added_at), `domains.added_at bukan UTC terkini: ${dom.added_at}`);
      expect(withinTolerance(dom.last_ok), `domains.last_ok bukan UTC terkini: ${dom.last_ok}`);
      const accRes = await getJson(`/api/accounts/${f24.ids[0]}`);
      const acc = accRes.body?.account;
      expect(Boolean(acc), 'akun f24 tidak ditemukan');
      expect(withinTolerance(acc.created_at), `accounts.created_at bukan UTC terkini: ${acc.created_at}`);
      const reqRow = allSql("SELECT ts FROM requests WHERE provider_slug = 'f24-p' ORDER BY rowid DESC LIMIT 1")[0];
      expect(Boolean(reqRow), 'tidak ada baris requests f24-p');
      expect(withinTolerance(reqRow.ts), `requests.ts bukan UTC terkini: ${reqRow.ts}`);
      const evRow = allSql("SELECT created_at FROM events ORDER BY rowid DESC LIMIT 1")[0];
      expect(Boolean(evRow), 'tabel events kosong');
      expect(withinTolerance(evRow.created_at), `events.created_at bukan UTC terkini: ${evRow.created_at}`);
      // Normalisasi input berzona waktu (+07:00 dan -05:00).
      const rv1 = await patchJson('/api/providers/f24-p', { reviewed_at: '2026-01-01T07:00:00+07:00' });
      expect(rv1.status === 200 && rv1.body?.provider?.reviewed_at === '2026-01-01 00:00:00',
        `normalisasi +07:00: ${rv1.status} ${rv1.raw.slice(0, 160)}`);
      const rv2 = await patchJson('/api/providers/f24-p', { reviewed_at: '2025-12-31T19:00:00-05:00' });
      expect(rv2.status === 200 && rv2.body?.provider?.reviewed_at === '2026-01-01 00:00:00',
        `normalisasi -05:00: ${rv2.status} ${rv2.raw.slice(0, 160)}`);
      const rvBad = await patchJson('/api/providers/f24-p', { reviewed_at: '01-01-2026' });
      await f24ExpectEnvelope(rvBad, 422, 'VALIDATION', 'reviewed_at invalid');
      // Normalisasi retired_at domain lalu kembalikan null.
      const dr1 = await patchJson('/api/domains/f24.test', { retired_at: '2026-01-01T07:00:00+07:00' });
      expect(dr1.status === 200 && dr1.body?.domain?.retired_at === '2026-01-01 00:00:00',
        `normalisasi retired_at: ${dr1.status} ${dr1.raw.slice(0, 160)}`);
      const drBad = await patchJson('/api/domains/f24.test', { retired_at: 'bukan-tanggal' });
      await f24ExpectEnvelope(drBad, 422, 'VALIDATION', 'retired_at invalid');
      const drNull = await patchJson('/api/domains/f24.test', { retired_at: null });
      expect(drNull.status === 200 && drNull.body?.domain?.retired_at === null, `restore retired_at null: ${drNull.status} ${drNull.raw.slice(0, 160)}`);
      await patchJson('/api/providers/f24-p', { reviewed_at: null });
      markHealthy(['f24.test']);
      // Alias expires_at (provider window_days=30) berformat UTC dan di masa depan.
      expect(f24.alias && utcFmt.test(f24.alias.expires_at ?? ''), `alias.expires_at bukan format UTC: ${f24.alias?.expires_at}`);
      const expMs = Date.parse(`${f24.alias.expires_at.replace(' ', 'T')}Z`);
      expect(Number.isFinite(expMs) && expMs > now + 25 * 86400000, `alias.expires_at tidak di masa depan: ${f24.alias.expires_at}`);
      // Overview: generated_at ISO UTC + tanggal token_daily terakhir = tanggal UTC hari ini.
      const ovRes = await fetch(`${BASE}/api/dashboard/overview`, { headers: { cookie: f12.sessionPair } });
      const ov = parseJson(await ovRes.text());
      expect(ovRes.status === 200 && typeof ov?.generated_at === 'string' && ov.generated_at.endsWith('Z'), 'overview generated_at bukan ISO UTC');
      expect(Math.abs(Date.now() - Date.parse(ov.generated_at)) < 120000, `overview generated_at basi: ${ov.generated_at}`);
      const utcToday = new Date().toISOString().slice(0, 10);
      const lastDay = ov?.tokens_daily?.[ov.tokens_daily.length - 1]?.date;
      expect(lastDay === utcToday, `tokens_daily terakhir=${lastDay} != UTC hari ini=${utcToday}`);
      // Audit sumber: tidak ada fungsi waktu lokal SQL di src/migrations/scripts.
      const forbidden = 'local' + 'time';
      const hits = [];
      let scanned = 0;
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.(ts|sql|mjs)$/.test(entry.name)) {
            scanned += 1;
            if (readFileSync(full, 'utf8').includes(forbidden)) hits.push(full);
          }
        }
      };
      for (const rel of ['src', 'migrations', 'scripts']) walk(join(ROOT, rel));
      expect(scanned > 10, `file audit terlalu sedikit: ${scanned}`);
      expect(hits.length === 0, `waktu lokal ditemukan di: ${hits.join(', ')}`);
      return `utc_field=added_at,last_ok,created_at,ts,events.created_at,expires_at,generated_at +07/-05->UTC ok alias_exp=format_utc audit_files=${scanned} fungsi_waktu_lokal=0`;
    });

    await check('F24 (j) grep secret nyata: .dev.vars tidak tracked, wrangler bersih, nilai secret tidak bocor', async () => {
      const { real, placeholders } = f24RealSecrets();
      let tracked = [];
      const gitExe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'MinGit', 'cmd', 'git.exe');
      const gitBin = existsSync(gitExe) ? gitExe : 'git';
      const ls = spawnSync(gitBin, ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
      if (ls.status === 0) {
        tracked = ls.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } else {
        const skip = new Set(['.git', 'node_modules', '.wrangler', 'graphify-out']);
        const walk = (dir, base) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (skip.has(entry.name)) continue;
            const full = join(dir, entry.name);
            const rel = base ? `${base}/${entry.name}` : entry.name;
            if (entry.isDirectory()) walk(full, rel);
            else tracked.push(rel);
          }
        };
        walk(ROOT, '');
      }
      expect(tracked.length > 20, `daftar file tracked kosong/terlalu sedikit: ${tracked.length}`);
      expect(!tracked.includes('.dev.vars'), '.dev.vars ikut tracked!');
      const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
      expect(gitignore.split(/\r?\n/).some((line) => line.trim() === '.dev.vars'), '.dev.vars tidak ada di .gitignore');
      const wranglerText = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');
      for (const key of [...f24SensitiveKeys, 'VAULT_KEYS']) {
        expect(!new RegExp(`"${key}"\\s*:`).test(wranglerText), `wrangler.jsonc memuat binding ${key}`);
      }
      const secretHits = [];
      const patternHits = [];
      const patterns = [
        ['github_pat', /github_pat_[A-Za-z0-9_]{20,}/],
        ['ghp', /ghp_[A-Za-z0-9]{20,}/],
        ['openai_sk', /sk-[A-Za-z0-9]{20,}/],
        ['aws_akia', /AKIA[0-9A-Z]{16}/],
        ['slack', /xox[baprs]-[A-Za-z0-9-]{10,}/],
        ['private_key', /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/],
      ];
      for (const rel of tracked) {
        const full = join(ROOT, rel);
        if (!existsSync(full)) continue;
        const text = readFileSync(full, 'utf8');
        for (const item of real) {
          if (wranglerText.includes(item.value)) secretHits.push(`wrangler.jsonc:${item.key}`);
          if (text.includes(item.value)) secretHits.push(`${rel}:${item.key}`);
        }
        for (const [name, re] of patterns) {
          if (re.test(text)) patternHits.push(`${rel}:${name}`);
        }
      }
      expect(secretHits.length === 0, `secret nyata bocor: ${secretHits.slice(0, 5).join(', ')}`);
      expect(patternHits.length === 0, `pola secret nyata ditemukan: ${patternHits.slice(0, 5).join(', ')}`);
      return `real_secrets=${real.length} placeholder_only=${placeholders} tracked_files=${tracked.length} secret_hits=0 pattern_hits=0 dev_vars_tracked=false wrangler_bersih=true`;
    });

    await check('F24 rate limit admin: burst IP -> 429 BUDGET + Retry-After; IP lain 200; tanpa key 401; rute lain tidak kena', async () => {
      const ipA = '203.0.113.77';
      const ipB = '203.0.113.78';
      const ipC = '203.0.113.79';
      const total = 200;
      const burst = await Promise.all(
        Array.from({ length: total }, async () => {
          const res = await fetch(`${BASE}/api/providers`, {
            headers: authHeaders({ 'cf-connecting-ip': ipA }),
          });
          const raw = await res.text();
          return {
            status: res.status,
            raw,
            limit: res.headers.get('x-ratelimit-limit'),
            remaining: res.headers.get('x-ratelimit-remaining'),
            retry: res.headers.get('retry-after'),
          };
        }),
      );
      // cf-connecting-ip diprioritaskan di atas x-forwarded-for: 200 request
      // paralel dengan cf-connecting-ip SAMA (IP D baru) tetapi x-forwarded-for
      // BERBEDA satu per satu. Bila server mengunci x-forwarded-for, semuanya
      // akan 200; karena kunci cf-connecting-ip, sebagian tetap kena 429 BUDGET.
      const ipD = '203.0.113.80';
      const xfTotal = 200;
      const xfBurst = await Promise.all(
        Array.from({ length: xfTotal }, async (_, i) => {
          const res = await fetch(`${BASE}/api/providers`, {
            headers: authHeaders({ 'cf-connecting-ip': ipD, 'x-forwarded-for': `198.51.100.${(i % 250) + 1}` }),
          });
          const raw = await res.text();
          return { status: res.status, raw };
        }),
      );
      const xfAllowed = xfBurst.filter((r) => r.status === 200);
      const xfDenied = xfBurst.filter((r) => r.status === 429);
      const xfOther = xfBurst.filter((r) => r.status !== 200 && r.status !== 429);
      expect(xfOther.length === 0, `xf burst status tak terduga: ${[...new Set(xfOther.map((r) => r.status))].join(',')}`);
      expect(xfDenied.length >= 1, `xf beda + cf sama tidak pernah kena batas: 200=${xfAllowed.length} 429=${xfDenied.length}`);
      for (const r of xfDenied) {
        const body = parseJson(r.raw);
        expect(body?.error === true && body?.code === 'BUDGET', `xf 429 body: ${r.raw.slice(0, 160)}`);
      }
      const xfSummary = `${xfAllowed.length}/${xfDenied.length}`;
      const allowed = burst.filter((r) => r.status === 200);
      const denied = burst.filter((r) => r.status === 429);
      const other = burst.filter((r) => r.status !== 200 && r.status !== 429);
      expect(other.length === 0, `status tak terduga: ${[...new Set(other.map((r) => r.status))].join(',')}`);
      expect(denied.length >= 1, `tidak ada 429 dari ${total} burst (allowed=${allowed.length})`);
      expect(allowed.length >= 120, `allowed=${allowed.length} < 120`);
      for (const r of denied) {
        const body = parseJson(r.raw);
        expect(body?.error === true && body?.code === 'BUDGET', `429 body: ${r.raw.slice(0, 160)}`);
        expect(body?.detail?.reason === 'admin_rate_limit', `429 detail.reason: ${r.raw.slice(0, 160)}`);
        expect(Number(body?.detail?.retry_after) >= 1, `429 retry_after: ${r.raw.slice(0, 160)}`);
        expect(r.retry === String(body.detail.retry_after), `header Retry-After=${r.retry} beda dengan body`);
        expect(r.limit === '120' && r.remaining === '0', `header rate limit 429: limit=${r.limit} remaining=${r.remaining}`);
      }
      for (const r of allowed) {
        expect(r.limit === '120', `header limit respons normal="${r.limit}"`);
        expect(/^\d+$/.test(r.remaining ?? ''), `header remaining respons normal="${r.remaining}"`);
      }
      // IP lain pada bucket baru tetap 200.
      const otherIp = await fetch(`${BASE}/api/providers`, { headers: authHeaders({ 'cf-connecting-ip': ipB }) });
      await otherIp.text();
      expect(otherIp.status === 200, `IP lain ${ipB}: ${otherIp.status}`);
      expect(otherIp.headers.get('x-ratelimit-limit') === '120' && otherIp.headers.get('x-ratelimit-remaining') === '119',
        `header IP lain: limit=${otherIp.headers.get('x-ratelimit-limit')} remaining=${otherIp.headers.get('x-ratelimit-remaining')}`);
      // Tanpa kunci di IP baru: rate limit lolos lalu auth 401 (bukan 429).
      const noKeyRes = await fetch(`${BASE}/api/providers`, { headers: { 'cf-connecting-ip': ipC } });
      await f24ExpectEnvelope(noKeyRes, 401, 'UNAUTHORIZED', 'rate limit lalu auth tanpa key');
      expect(noKeyRes.headers.get('x-ratelimit-limit') === '120', 'header rate limit tidak ada pada 401');
      // Rute non-admin tidak terkena bucket admin yang sudah habis (IP A).
      const healthRes = await fetch(`${BASE}/api/health`, { headers: { 'cf-connecting-ip': ipA } });
      await healthRes.text();
      expect(healthRes.status === 200, `/api/health kena rate limit: ${healthRes.status}`);
      const modelsRes = await fetch(`${BASE}/v1/models`, {
        headers: { authorization: `Bearer ${ROUTER_KEY}`, 'cf-connecting-ip': ipA },
      });
      await modelsRes.text();
      expect(modelsRes.status === 200, `/v1/models kena rate limit admin: ${modelsRes.status}`);
      const dashRes = await fetch(`${BASE}/api/dashboard/overview`, { headers: { cookie: f12.sessionPair, 'cf-connecting-ip': ipA } });
      await dashRes.text();
      expect(dashRes.status === 200, `/api/dashboard/* kena rate limit admin: ${dashRes.status}`);
      return `burst=${total} 200=${allowed.length} 429=${denied.length} limit=120 refill=20/s ip_lain=200 tanpa_key=401 xf_beda_cf_sama=${xfSummary} health/v1/dashboard=200`;
    });

    await check('F24 redaksi log: unit-log 5 kasus + log runtime tanpa secret nyata', async () => {
      const unit = spawnSync(process.execPath, [join(ROOT, 'scripts', 'unit-log.mjs')], { encoding: 'utf8' });
      const out = `${unit.stdout || ''}${unit.stderr || ''}`;
      expect(unit.status === 0, `unit-log exit=${unit.status}:\n${out}`);
      const passCount = (out.match(/^PASS \[unit\]/gm) || []).length;
      expect(passCount === 5, `unit-log pass=${passCount} (harus 5):\n${out}`);
      const summary = out.split('\n').find((line) => line.startsWith('unit-log:')) || '';
      const text = log.join('');
      expect(text.length > 0, 'log runtime kosong');
      const { real } = f24RealSecrets();
      const leaked = real.filter((item) => text.includes(item.value)).map((item) => item.key);
      expect(leaked.length === 0, `secret nyata bocor di log runtime: ${leaked.join(',')}`);
      return `${summary} log_len=${text.length} real_secret_leaks=0`;
    });

    await check('F24 (k) events cap 100.000: prune baris tertua + event ringkasan events.pruned', async () => {
      const accA = await postJson('/api/accounts', {
        alias: 'f24-cap1@f24.test',
        provider_slug: 'f24-p',
        email: 'f24-cap1@f24.test',
        state: 'active',
        health: 'ok',
      });
      expect(accA.status === 201, `buat akun cap1: ${accA.status} ${accA.raw.slice(0, 160)}`);
      const accB = await postJson('/api/accounts', {
        alias: 'f24-cap2@f24.test',
        provider_slug: 'f24-p',
        email: 'f24-cap2@f24.test',
        state: 'active',
        health: 'ok',
      });
      expect(accB.status === 201, `buat akun cap2: ${accB.status} ${accB.raw.slice(0, 160)}`);
      const idA = accA.body.account.id;
      const idB = accB.body.account.id;
      let added = 0;
      let oldCount = 0;
      try {
        const { db } = openLocalDatabase(ROOT);
        try {
          const current = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
          oldCount = current;
          added = 100000 - current + 5;
          expect(added > 0, `tabel events sudah melebihi cap: current=${current}`);
          db.exec('BEGIN');
          db.prepare(
            `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
             INSERT INTO events (kind, ref, body)
             SELECT 'f24.bulk', 'f24-bulk-' || x, NULL FROM seq`,
          ).run(added);
          db.exec('COMMIT');
          const afterFill = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
          expect(afterFill === 100005, `jumlah setelah isi bulk=${afterFill} (harus 100005)`);
        } finally {
          db.close();
        }
        const tr1 = await postJson(`/api/accounts/${idA}/transition`, { to: 'cooling', reason: 'f24-ev-1' });
        expect(tr1.status === 200, `transisi cap1: ${tr1.status} ${tr1.raw.slice(0, 160)}`);
        const count1 = Number(allSql('SELECT COUNT(*) AS n FROM events')[0].n);
        expect(count1 === 100000, `jumlah events setelah prune pertama=${count1} (harus 100000)`);
        const s1Row = allSql("SELECT body, created_at FROM events WHERE kind = 'events.pruned' ORDER BY rowid DESC LIMIT 1")[0];
        expect(Boolean(s1Row), 'event events.pruned tidak ditemukan');
        const s1 = parseJson(s1Row.body);
        const expectedDeleted1 = (100005 + 1) - 100000 + 1;
        expect(s1 && s1.cap === 100000 && s1.deleted === expectedDeleted1 && s1.kept === 99999 && s1.trigger === 'state.changed',
          `ringkasan prune pertama: ${s1Row.body}`);
        expect(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s1Row.created_at ?? ''), `created_at events.pruned bukan UTC: ${s1Row.created_at}`);
        // Event kedua: 100000 -> 100001 -> hapus 2 baris tertua + ringkasan baru.
        const tr2 = await postJson(`/api/accounts/${idB}/transition`, { to: 'cooling', reason: 'f24-ev-2' });
        expect(tr2.status === 200, `transisi cap2: ${tr2.status} ${tr2.raw.slice(0, 160)}`);
        const count2 = Number(allSql('SELECT COUNT(*) AS n FROM events')[0].n);
        expect(count2 === 100000, `jumlah events setelah prune kedua=${count2} (harus 100000)`);
        const s2Row = allSql("SELECT body FROM events WHERE kind = 'events.pruned' ORDER BY rowid DESC LIMIT 1")[0];
        const s2 = parseJson(s2Row.body);
        expect(s2 && s2.cap === 100000 && s2.deleted === 2 && s2.kept === 99999 && s2.trigger === 'state.changed',
          `ringkasan prune kedua: ${s2Row.body}`);
        const bulkLeft = Number(allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'f24.bulk'")[0].n);
        // Baris tertua (event lama sebelum bulk) dihapus lebih dulu; hitung sisa bulk secara eksak.
        const oldLeft1 = Math.max(0, oldCount - expectedDeleted1);
        const bulkDeleted1 = expectedDeleted1 - Math.min(oldCount, expectedDeleted1);
        const oldLeft2 = Math.max(0, oldLeft1 - 2);
        const bulkDeleted2 = 2 - Math.min(oldLeft1, 2);
        const expectedBulkLeft = added - bulkDeleted1 - bulkDeleted2;
        expect(oldLeft2 === Math.max(0, oldCount - expectedDeleted1 - 2), 'perhitungan sisa event lama tidak konsisten');
        expect(bulkLeft === expectedBulkLeft, `sisa bulk=${bulkLeft} tidak sesuai (harus ${expectedBulkLeft})`);
        return `sebelum_isi=${100000 - added + 5} bulk=${added} prune1_deleted=${s1.deleted} prune1_kept=${s1.kept} count1=${count1} prune2_deleted=${s2.deleted} count2=${count2} ringkasan=events.pruned`;
      } finally {
        runSql("DELETE FROM events WHERE kind = 'f24.bulk'");
        runSql("DELETE FROM events WHERE kind = 'events.pruned'");
      }
    });

    // Fase 36: failover TokenRouter hingga 10 percobaan + pemulihan inflight basi.
    const F36_PROVIDER = 'f36-r';
    const F36_ALIAS = 'f36-r/m1';
    const f36 = { ids: [] };

    await check('F36 fixture: provider f36-r + 7 akun aktif max_concurrency=1', async () => {
      const prov = await postJson('/api/providers', { slug: F36_PROVIDER, name: 'F36 Router' });
      expect(prov.status === 201, `provider f36-r: ${prov.status} ${prov.raw.slice(0, 200)}`);
      const adapter = await postJson('/api/adapters', {
        provider_slug: F36_PROVIDER,
        base_url: F6_MOCK_BASE,
        auth_style: 'bearer',
        extra_headers: { 'x-mock-ua': F6_MOCK_UA },
        timeout_ms: 5000,
      });
      expect(adapter.status === 201, `adapter f36-r: ${adapter.status} ${adapter.raw.slice(0, 200)}`);
      const tested = await postJson(`/api/adapters/${F36_PROVIDER}/test`, {});
      expect(tested.status === 200 && tested.body?.status === 200, `test adapter f36-r: ${tested.raw.slice(0, 200)}`);
      const enabled = await patchJson(`/api/adapters/${F36_PROVIDER}`, { enabled: true });
      expect(enabled.status === 200, `enable adapter f36-r: ${enabled.status} ${enabled.raw.slice(0, 200)}`);
      const map = await postJson('/api/model_map', {
        alias: F36_ALIAS,
        provider_slug: F36_PROVIDER,
        upstream_model: 'up-model-1',
        tier: 'cheap',
        cache_ttl: 0,
      });
      expect(map.status === 201, `model_map f36-r/m1: ${map.status} ${map.raw.slice(0, 200)}`);
      for (let i = 0; i < 7; i += 1) {
        const created = await postJson('/api/accounts', {
          alias: `f36-a${i + 1}@f36.test`,
          provider_slug: F36_PROVIDER,
          email: `f36-a${i + 1}@f36.test`,
          state: 'active',
          health: 'ok',
          daily_quota: 100,
          max_concurrency: 1,
        });
        expect(created.status === 201, `akun f36-a${i + 1}: ${created.status} ${created.raw.slice(0, 200)}`);
        f36.ids.push(created.body.account.id);
      }
      return `provider=${F36_PROVIDER} akun=${f36.ids.join(',')}`;
    });

    await check('F36 (a) 5 akun 429 lalu akun ke-6 200 -> HTTP 200 attempts=6 (bukan 503 all_throttled)', async () => {
      for (let i = 0; i < 7; i += 1) {
        const token = i < 5 ? 'code:429' : 'code:200';
        runSql(
          `UPDATE accounts
              SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 1,
                  used_today = 0, used_total = 0, inflight = 0, cooldown_until = NULL,
                  access_token = ?, refresh_token = NULL, last_used = ?
            WHERE id = ?`,
          [token, `2026-02-01 00:00:0${i}`, f36.ids[i]],
        );
      }
      runSql('DELETE FROM requests WHERE provider_slug = ?', [F36_PROVIDER]);
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ROUTER_KEY}` },
        body: JSON.stringify({ model: F36_ALIAS, messages: [{ role: 'user', content: 'halo f36' }] }),
      });
      const raw = await res.text();
      const body = parseJson(raw);
      expect(res.status === 200, `failover 10: ${res.status} ${raw.slice(0, 200)}`);
      expect(res.headers.get('x-router-attempts') === '6', `attempts=${res.headers.get('x-router-attempts')} (harus 6)`);
      const rows = allSql('SELECT attempt, status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 6, `baris requests=${rows.length} (harus 6)`);
      expect(rows.slice(0, 5).every((r) => r.status === 429 && r.err === 'rate_limited'), `5 baris 429: ${JSON.stringify(rows)}`);
      expect(rows[5].status === 200 && rows[5].attempt === 6, `baris ke-6: ${JSON.stringify(rows[5])}`);
      const cooled = allSql("SELECT COUNT(*) AS n FROM accounts WHERE provider_slug = ? AND cooldown_until > datetime('now')", [F36_PROVIDER])[0].n;
      expect(cooled === 5, `akun cooling=${cooled} (harus 5)`);
      return `http=200 attempts=${res.headers.get('x-router-attempts')} requests=${rows.length} cooling=${cooled} content=${JSON.stringify(body?.choices?.[0]?.message?.content ?? '').slice(0, 30)}`;
    });

    await check('F36 (b) inflight basi > 10 menit dipulihkan -> akun dipilih lagi, HTTP 200 attempts=1', async () => {
      for (let i = 0; i < 7; i += 1) {
        const token = i < 6 ? 'code:429' : 'code:200';
        const lastUsed = i === 6 ? '2020-01-01 00:00:00' : `2026-02-01 00:00:0${i}`;
        runSql(
          `UPDATE accounts
              SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 1,
                  used_today = 0, used_total = 0, inflight = ?, cooldown_until = NULL,
                  access_token = ?, refresh_token = NULL, last_used = ?
            WHERE id = ?`,
          [i === 6 ? 1 : 0, token, lastUsed, f36.ids[i]],
        );
      }
      runSql('DELETE FROM requests WHERE provider_slug = ?', [F36_PROVIDER]);
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ROUTER_KEY}` },
        body: JSON.stringify({ model: F36_ALIAS, messages: [{ role: 'user', content: 'halo f36 basi' }] }),
      });
      const raw = await res.text();
      expect(res.status === 200, `pulih inflight: ${res.status} ${raw.slice(0, 200)}`);
      expect(res.headers.get('x-router-attempts') === '1', `attempts=${res.headers.get('x-router-attempts')} (harus 1)`);
      const acc = allSql('SELECT inflight FROM accounts WHERE id = ?', [f36.ids[6]])[0];
      expect(Number(acc.inflight) === 0, `inflight akun basi setelah request=${acc.inflight} (harus 0)`);
      const rows = allSql('SELECT attempt, status FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 1 && rows[0].status === 200, `baris requests: ${JSON.stringify(rows)}`);
      return `http=200 attempts=1 inflight_akhir=0 requests=${rows.length}`;
    });

    // Fase 37: error router menjelaskan penyebab circuit_open / upstream 5xx.
    const f37CircuitRow = () =>
      allSql('SELECT provider_slug, state, fails, opened_at, probe_at FROM circuits WHERE provider_slug = ?', [F36_PROVIDER])[0] ?? null;
    const f37Chat = async () => {
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ROUTER_KEY}` },
        body: JSON.stringify({ model: F36_ALIAS, messages: [{ role: 'user', content: 'halo f37' }] }),
      });
      const raw = await res.text();
      return { res, raw, body: parseJson(raw) };
    };

    await check('F37 (a) upstream 503 -> circuit_open memuat status, kode, dan pesan error upstream', async () => {
      for (let i = 0; i < 7; i += 1) {
        runSql(
          `UPDATE accounts
              SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 1,
                  used_today = 0, used_total = 0, inflight = 0, cooldown_until = NULL,
                  access_token = 'code:503;ecode=bad_response_status_code', refresh_token = NULL,
                  last_used = ?
            WHERE id = ?`,
          [`2026-03-01 00:00:0${i}`, f36.ids[i]],
        );
      }
      runSql('DELETE FROM requests WHERE provider_slug = ?', [F36_PROVIDER]);
      runSql('DELETE FROM events WHERE ref = ?', [F36_PROVIDER]);
      runSql('DELETE FROM circuits WHERE provider_slug = ?', [F36_PROVIDER]);
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const out = await f37Chat();
      const d = out.body?.detail ?? {};
      expect(out.res.status === 503 && out.body?.code === 'NO_ACCOUNT', `status: ${out.res.status} ${out.raw.slice(0, 260)}`);
      expect(d.reason === 'circuit_open' && d.provider_slug === F36_PROVIDER && d.circuit_state === 'open',
        `detail dasar: ${JSON.stringify(d)}`);
      expect(d.last_error === 'http_503' && d.last_upstream_status === 503 && d.last_upstream_code === 'bad_response_status_code',
        `detail upstream: ${JSON.stringify(d)}`);
      expect(typeof d.last_upstream_message === 'string' && d.last_upstream_message.includes('503'),
        `pesan upstream: ${JSON.stringify(d)}`);
      expect(Number.isFinite(d.retry_after) && d.retry_after >= 1 && d.retry_after <= 30, `retry_after detail: ${d.retry_after}`);
      expect(typeof out.body?.message === 'string' && out.body.message.includes('http_503') &&
        out.body.message.includes('bad_response_status_code') && !/no eligible account/i.test(out.body.message),
        `message: ${out.body?.message}`);
      const row = f37CircuitRow();
      expect(row && row.state === 'open', `circuit row: ${JSON.stringify(row)}`);
      const rows = allSql('SELECT status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 5 && rows.every((r) => r.status === 503 && r.err === 'http_503'),
        `requests rows: ${JSON.stringify(rows)}`);
      const failEvent = allSql("SELECT body FROM events WHERE kind = 'circuit.fail' AND ref = ? ORDER BY rowid DESC LIMIT 1", [F36_PROVIDER])[0];
      expect(failEvent && parseJson(failEvent.body)?.upstream_code === 'bad_response_status_code',
        `event circuit.fail: ${failEvent?.body}`);
      return `http=${out.res.status} code=${out.body.code} reason=${d.reason} last=${d.last_error}/${d.last_upstream_status}/${d.last_upstream_code} retry_after=${d.retry_after} attempts_rows=${rows.length} message=${JSON.stringify(out.body.message)}`;
    });

    await check('F37 (b) circuit open -> 503 menjelaskan error terakhir tanpa panggilan upstream', async () => {
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const before = allSql('SELECT COUNT(*) AS n FROM requests WHERE provider_slug = ?', [F36_PROVIDER])[0].n;
      const out = await f37Chat();
      const d = out.body?.detail ?? {};
      expect(out.res.status === 503 && out.body?.code === 'NO_ACCOUNT' && d.reason === 'circuit_open',
        `saat open: ${out.res.status} ${out.raw.slice(0, 260)}`);
      expect(d.last_error === 'http_503' && d.last_upstream_code === 'bad_response_status_code' &&
        typeof out.body.message === 'string' && out.body.message.includes('bad_response_status_code'),
        `detail saat open: ${out.raw.slice(0, 320)}`);
      const stats = await (await fetch(`${F6_MOCK_BASE}/__stats`)).json();
      const after = allSql('SELECT COUNT(*) AS n FROM requests WHERE provider_slug = ?', [F36_PROVIDER])[0].n;
      expect(stats.upstream_calls === 0, `upstream_calls=${stats.upstream_calls}`);
      expect(Number(after) === Number(before), `requests bertambah: ${before} -> ${after}`);
      const retryAfter = Number(out.res.headers.get('retry-after'));
      expect(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 30, `Retry-After: ${out.res.headers.get('retry-after')}`);
      return `http=${out.res.status} reason=${d.reason} last=${d.last_error}/${d.last_upstream_code} retry_after=${retryAfter} upstream_calls=${stats.upstream_calls} req_rows=${after}`;
    });

    await check('F37 (c) ALL_FAILED 502 memuat error upstream terakhir (bukan pesan generik)', async () => {
      for (let i = 0; i < 7; i += 1) {
        runSql(
          `UPDATE accounts
              SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 1,
                  used_today = ?, used_total = 0, inflight = 0, cooldown_until = NULL,
                  access_token = ?, refresh_token = NULL, last_used = ?
            WHERE id = ?`,
          [i === 0 ? 0 : 100, i === 0 ? 'code:503;ecode=model_maintenance' : 'code:200', `2026-03-02 00:00:0${i}`, f36.ids[i]],
        );
      }
      runSql("UPDATE circuits SET state = 'closed', fails = 0, opened_at = NULL, probe_at = NULL WHERE provider_slug = ?", [F36_PROVIDER]);
      runSql('DELETE FROM requests WHERE provider_slug = ?', [F36_PROVIDER]);
      runSql('DELETE FROM events WHERE ref = ?', [F36_PROVIDER]);
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const out = await f37Chat();
      const d = out.body?.detail ?? {};
      expect(out.res.status === 502 && out.body?.code === 'ALL_FAILED', `status: ${out.res.status} ${out.raw.slice(0, 260)}`);
      expect(d.provider_slug === F36_PROVIDER && d.attempts === 1, `detail dasar: ${JSON.stringify(d)}`);
      expect(d.last_error === 'http_503' && d.last_upstream_status === 503 && d.last_upstream_code === 'model_maintenance',
        `detail upstream: ${JSON.stringify(d)}`);
      expect(typeof out.body?.message === 'string' && out.body.message.includes('http_503') &&
        out.body.message.includes('model_maintenance'), `message: ${out.body?.message}`);
      const row = f37CircuitRow();
      expect(row && row.state === 'closed' && Number(row.fails) === 1, `circuit row: ${JSON.stringify(row)}`);
      const rows = allSql('SELECT status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 1 && rows[0].status === 503 && rows[0].err === 'http_503', `requests rows: ${JSON.stringify(rows)}`);
      return `http=${out.res.status} code=${out.body.code} attempts=${d.attempts} last=${d.last_error}/${d.last_upstream_status}/${d.last_upstream_code} circuit=${row.state}/${row.fails} message=${JSON.stringify(out.body.message)}`;
    });

    // Fase 38: 403 IP allowlist TokenRouter -> cooldown akun + failover.
    const f38Set = (tokens) => {
      for (let i = 0; i < 7; i += 1) {
        runSql(
          `UPDATE accounts
              SET state = 'active', health = 'ok', daily_quota = 100, max_concurrency = 1,
                  used_today = ?, used_total = 0, inflight = 0, cooldown_until = NULL,
                  access_token = ?, refresh_token = NULL, last_used = ?
            WHERE id = ?`,
          [i >= tokens.length ? 100 : 0, tokens[i] ?? 'code:200', `2026-03-03 00:00:0${i}`, f36.ids[i]],
        );
      }
      runSql("UPDATE circuits SET state = 'closed', fails = 0, opened_at = NULL, probe_at = NULL WHERE provider_slug = ?", [F36_PROVIDER]);
      runSql('DELETE FROM requests WHERE provider_slug = ?', [F36_PROVIDER]);
      runSql("DELETE FROM events WHERE kind = 'account.ip_denied'");
    };

    await check('F38 (a) 403 IP access denied -> akun cooldown + failover ke akun berikutnya (200 attempts=2)', async () => {
      f38Set(['code:403;ecode=ip_access_denied', 'code:200']);
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const out = await f37Chat();
      expect(out.res.status === 200, `failover 403: ${out.res.status} ${out.raw.slice(0, 220)}`);
      expect(out.res.headers.get('x-router-attempts') === '2', `attempts=${out.res.headers.get('x-router-attempts')} (harus 2)`);
      expect(out.res.headers.get('x-router-account') === String(f36.ids[1]).slice(-4),
        `akun sukses: ${out.res.headers.get('x-router-account')}`);
      const cooled = allSql("SELECT id, (cooldown_until > datetime('now')) AS cooled FROM accounts WHERE id IN (?, ?) ORDER BY id", [f36.ids[0], f36.ids[1]]);
      expect(Number(cooled.find((r) => r.id === f36.ids[0])?.cooled) === 1, `akun 403 cooldown: ${JSON.stringify(cooled)}`);
      expect(Number(cooled.find((r) => r.id === f36.ids[1])?.cooled) === 0, `akun sukses cooldown: ${JSON.stringify(cooled)}`);
      const rows = allSql('SELECT attempt, account_id, status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 2 && rows[0].attempt === 1 && rows[0].account_id === f36.ids[0] &&
        rows[0].status === 403 && rows[0].err === 'ip_denied' && rows[1].attempt === 2 &&
        rows[1].account_id === f36.ids[1] && rows[1].status === 200, `baris requests: ${JSON.stringify(rows)}`);
      const evRow = allSql("SELECT body FROM events WHERE kind = 'account.ip_denied' ORDER BY rowid DESC LIMIT 1")[0];
      const ev = parseJson(evRow?.body);
      expect(ev && ev.provider_slug === F36_PROVIDER && ev.account_id === f36.ids[0] && ev.status === 403 &&
        ev.upstream_code === 'ip_access_denied' && typeof ev.upstream_message === 'string' &&
        ev.upstream_message.includes('IP access denied'), `event ip_denied: ${evRow?.body}`);
      return `http=200 attempts=${out.res.headers.get('x-router-attempts')} akun_sukses=...${out.res.headers.get('x-router-account')} rows=${JSON.stringify(rows.map((r) => [r.status, r.err]))} event=${ev.upstream_code}`;
    });

    await check('F38 (b) 403 biasa (bukan IP allowlist) tetap diteruskan ke klien tanpa cooldown/failover', async () => {
      f38Set(['code:403;ecode=forbidden']);
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const out = await f37Chat();
      expect(out.res.status === 403, `403 biasa: ${out.res.status} ${out.raw.slice(0, 220)}`);
      expect(out.body?.error?.code === 'forbidden', `body 403: ${out.raw.slice(0, 220)}`);
      expect(out.res.headers.get('x-router-attempts') === '1', `attempts=${out.res.headers.get('x-router-attempts')} (harus 1)`);
      const acc = allSql('SELECT cooldown_until FROM accounts WHERE id = ?', [f36.ids[0]])[0];
      expect(acc && acc.cooldown_until === null, `cooldown 403 biasa: ${JSON.stringify(acc)}`);
      const rows = allSql('SELECT status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 1 && rows[0].status === 403 && rows[0].err === 'http_403', `baris requests: ${JSON.stringify(rows)}`);
      const evCount = Number(allSql("SELECT COUNT(*) AS n FROM events WHERE kind = 'account.ip_denied'")[0].n);
      expect(evCount === 0, `event ip_denied tak terduga: ${evCount}`);
      return `http=${out.res.status} code=${out.body.error.code} attempts=${out.res.headers.get('x-router-attempts')} cooldown=null requests_err=${rows[0].err} event=0`;
    });

    await check('F38 (c) semua akun 403 IP access denied -> 503 NO_ACCOUNT all_throttled + Retry-After', async () => {
      f38Set(['code:403;ecode=ip_access_denied', 'code:403;ecode=ip_access_denied']);
      await fetch(`${F6_MOCK_BASE}/__stats?reset=1`);
      const out = await f37Chat();
      expect(out.res.status === 503 && out.body?.code === 'NO_ACCOUNT', `semua 403: ${out.res.status} ${out.raw.slice(0, 240)}`);
      expect(out.body?.detail?.reason === 'all_throttled', `detail: ${out.raw.slice(0, 240)}`);
      const retry = Number(out.res.headers.get('retry-after'));
      expect(Number.isFinite(retry) && retry >= 1, `Retry-After: ${out.res.headers.get('retry-after')}`);
      const rows = allSql('SELECT status, err FROM requests WHERE provider_slug = ? ORDER BY rowid ASC', [F36_PROVIDER]);
      expect(rows.length === 2 && rows.every((r) => r.status === 403 && r.err === 'ip_denied'), `baris requests: ${JSON.stringify(rows)}`);
      const cooled = allSql("SELECT COUNT(*) AS n FROM accounts WHERE provider_slug = ? AND cooldown_until > datetime('now')", [F36_PROVIDER])[0].n;
      expect(Number(cooled) === 2, `akun cooling=${cooled} (harus 2)`);
      return `http=${out.res.status} code=${out.body.code} reason=${out.body.detail.reason} retry_after=${retry} rows=${rows.length} cooling=${cooled}`;
    });
  } finally {
    runSql("UPDATE settings SET value = '0' WHERE key IN ('router_enabled', 'maintenance', 'purge_enabled')");
  }

  stopMock(mockChild);

  // Server F10/F11/F12 sudah selesai dipakai; matikan sebelum akses DB (purgeFixtures)
  // dan sebelum report, supaya tidak ada workerd yatim di akhir run.
  stopDev(child);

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

console.log('===== SMOKE aliasfarm (Fase 0 + Fase 2 + Fase 3 + Fase 4 + Fase 5 + Fase 6 + Fase 7 + Fase 8 + Fase 9 + Fase 10 + Fase 11 + Fase 12 + Fase 13 + Fase 14 + Fase 15 + Fase 16 + Fase 17 + Fase 18 + Fase 19 + Fase 20 + Fase 21 + Fase 24) =====');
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
