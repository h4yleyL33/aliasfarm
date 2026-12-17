#!/usr/bin/env node
/**
 * Bukti Fase 8: `curl -N` menerima chunk SSE bertahap (bukan satu blok).
 *
 * Menjalankan mock-provider (8788) + wrangler dev (8791), menyiapkan fixture
 * f08s-* langsung di D1 lokal, lalu memanggil POST /v1/chat/completions
 * `stream:true` dengan curl.exe -N dan mencatat stempel waktu tiap `data:`.
 * Fixture dibersihkan dan settings dipulihkan di akhir.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDatabase } from './lib/d1.mjs';
import { IS_WIN, readDevVars } from './lib/env.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = 'http://127.0.0.1:8788';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = spawn(process.execPath, [join(ROOT, 'scripts', 'mock-provider.mjs')], {
  cwd: ROOT,
  env: { ...process.env, MOCK_PORT: '8788', MOCK_HOST: '127.0.0.1', MOCK_UA: 'mock/1' },
  stdio: 'ignore',
});
const bin = join(ROOT, 'node_modules', '.bin', IS_WIN ? 'wrangler.cmd' : 'wrangler');
const dev = spawn(bin, ['dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1'], {
  cwd: ROOT,
  shell: IS_WIN,
  env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1', CI: '1' },
  stdio: 'ignore',
});

function kill(child) {
  if (!child || child.killed) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
}

async function waitUrl(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return true;
    } catch {
      // belum siap
    }
    await sleep(250);
  }
  throw new Error(`tidak siap: ${url}`);
}

function withDb(fn) {
  const { db } = openLocalDatabase(ROOT);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const PROVIDER = 'f08s-r';
const ALIAS = 'f08s-r/m1';
let settingsBefore = [];

try {
  await waitUrl(`${MOCK}/health`);
  await waitUrl(`${BASE}/api/health`);
  const routerKey = readDevVars(ROOT).ROUTER_KEY ?? '';

  withDb((db) => {
    const cleanup = () => {
      db.exec("DELETE FROM sticky WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM requests WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM model_map WHERE alias LIKE 'f08s-%'");
      db.exec("DELETE FROM adapters WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM accounts WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM providers WHERE slug LIKE 'f08s-%'");
    };
    cleanup();
    settingsBefore = db.prepare("SELECT key, value FROM settings WHERE key IN ('router_enabled','maintenance') ORDER BY key").all();
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'router_enabled'").run();
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'maintenance'").run();
    db.prepare("INSERT INTO providers (slug, name, trial_kind, score, status) VALUES (?, 'F08 Stream', 'unknown', 60, 'active')").run(PROVIDER);
    db.prepare(
      `INSERT INTO adapters (provider_slug, base_url, auth_style, extra_headers, timeout_ms, enabled)
       VALUES (?, ?, 'bearer', ?, 5000, 1)`,
    ).run(PROVIDER, MOCK, JSON.stringify({ 'x-mock-ua': 'mock/1' }));
    db.prepare(
      "INSERT INTO model_map (alias, provider_slug, upstream_model, tier, cache_ttl, enabled) VALUES (?, ?, 'up-model-1', 'cheap', 0, 1)",
    ).run(ALIAS, PROVIDER);
    db.prepare(
      `INSERT INTO accounts (alias, provider_slug, email, state, health, warmup_day, daily_quota, max_concurrency, access_token, used_today)
       VALUES ('f08s-a1@f08.test', ?, 'f08s-a1@f08.test', 'active', 'ok', 8, 100, 2, 'code:200', 0)`,
    ).run(PROVIDER);
  });

  // curl.exe -N: -s buang progres, -D - tampilkan header, -N tanpa buffering.
  const curl = 'C:\\Windows\\system32\\curl.exe';
  const args = [
    '-s',
    '-N',
    '-D',
    '-',
    '-H',
    `Authorization: Bearer ${routerKey}`,
    '-H',
    'Content-Type: application/json',
    '-d',
    JSON.stringify({ model: ALIAS, stream: true, messages: [{ role: 'user', content: 'halo' }] }),
    `${BASE}/v1/chat/completions`,
  ];
  console.log(`curl.exe ${args.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
  if (!existsSync(curl)) throw new Error('curl.exe tidak ditemukan');
  const started = Date.now();
  const child = spawn(curl, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    buffer += text;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data: ')) {
        const ms = String(Date.now() - started).padStart(4, ' ');
        console.log(`[+${ms}ms] ${line}`);
      }
    }
  });
  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  const headersEnd = buffer.indexOf('\r\n\r\n');
  const headers = (headersEnd > 0 ? buffer.slice(0, headersEnd) : buffer).split(/\r\n/);
  console.log('--- header respons ---');
  for (const h of headers) {
    if (/^(HTTP\/|content-type|x-router-)/i.test(h)) console.log(h);
  }
  console.log(`curl_exit=${exitCode}`);

  const final = withDb((db) =>
    db.prepare("SELECT used_today, used_total, inflight FROM accounts WHERE provider_slug = 'f08s-r'").get(),
  );
  console.log(`akun_after: ${JSON.stringify(final)}`);
} finally {
  try {
    withDb((db) => {
      for (const row of settingsBefore) {
        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(row.value, row.key);
      }
      db.exec("DELETE FROM sticky WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM requests WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM model_map WHERE alias LIKE 'f08s-%'");
      db.exec("DELETE FROM adapters WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM accounts WHERE provider_slug LIKE 'f08s-%'");
      db.exec("DELETE FROM providers WHERE slug LIKE 'f08s-%'");
    });
  } catch {
    // DB mungkin belum terbuka
  }
  kill(dev);
  kill(mock);
  await sleep(800);
}
