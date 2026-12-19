#!/usr/bin/env node
/**
 * Fase 24 — unit test redaksi log `src/lib/log.ts`.
 *
 * Modul dikompilasi dengan tsc ke folder sementara (pola sama seperti
 * `scripts/unit-secure.mjs`), lalu diuji dengan menangkap console.error/log.
 *
 * Kasus:
 *   1. field sensitif pada objek (password/totp/authorization/cookie/api_key)
 *      diganti [REDACTED]
 *   2. nilai secret environment yang muncul di string/error diganti [REDACTED]
 *   3. header Bearer & pola `password=...` di string diganti [REDACTED]
 *   4. Error + cause + objek melingkar tetap aman dan tidak membocorkan secret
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

const outDir = mkdtempSync(join(tmpdir(), 'aliasfarm-unit-log-'));
const tsc = spawnSync(process.execPath, [
  TSC_BIN,
  join(ROOT, 'src', 'lib', 'log.ts'),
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

const { logError, logInfo, redactString, redactValue, envSecretValues } = await import(
  pathToFileURL(join(outDir, 'log.js')).href
);

const secrets = {
  API_KEY: 'api_key_super_rahasia_12345',
  ROUTER_KEY: 'router_key_super_rahasia_67890',
  VAULT_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  WEBHOOK_SECRET: 'webhook_secret_rahasia_abcdef',
  TELEGRAM_TOKEN: '123456789:AA-telegram-token-rahasia',
};

function capture(fn) {
  const lines = [];
  const origError = console.error;
  const origLog = console.log;
  const origWarn = console.warn;
  const sink = (...args) => {
    lines.push(
      args
        .map((arg) => {
          if (typeof arg === 'string') return arg;
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        })
        .join(' '),
    );
  };
  console.error = sink;
  console.log = sink;
  console.warn = sink;
  try {
    fn();
  } finally {
    console.error = origError;
    console.log = origLog;
    console.warn = origWarn;
  }
  return lines.join('\n');
}

const leakedAny = (text) =>
  Object.values(secrets).some((value) => text.includes(value));

// ---------- kasus 1: field sensitif pada objek ----------
{
  const out = capture(() => {
    logError('unit_obj', secrets, {
      password: 'P@ssw0rd!',
      totp_secret: 'JBSWY3DPEHPK3PXP',
      authorization: 'Bearer tok-masih-rahasia',
      cookie: 'af_session=abc.def',
      api_key: 'kunci-langsung',
      backup_codes: ['1111-2222', '3333-4444'],
      aman: 'nilai-boleh-tampil',
    });
  });
  const ok =
    out.includes('[REDACTED]') &&
    out.includes('nilai-boleh-tampil') &&
    !out.includes('P@ssw0rd!') &&
    !out.includes('JBSWY3DPEHPK3PXP') &&
    !out.includes('tok-masih-rahasia') &&
    !out.includes('af_session=abc.def') &&
    !out.includes('kunci-langsung') &&
    !out.includes('1111-2222');
  report('redaksi field sensitif objek (password/totp/authorization/cookie/api_key/backup_codes)', ok, ok ? 'aman=true' : out.slice(0, 300));
}

// ---------- kasus 2: nilai secret env di string / error ----------
{
  const env = { API_KEY: secrets.API_KEY, ROUTER_KEY: secrets.ROUTER_KEY, VAULT_KEY: secrets.VAULT_KEY };
  const values = envSecretValues(env);
  const err = new Error(`gagal dengan API_KEY=${secrets.API_KEY} dan ${secrets.ROUTER_KEY}`);
  err.cause = { detail: `vault ${secrets.VAULT_KEY}` };
  const out = capture(() => logError('unit_err', env, err, `string ${secrets.API_KEY}`));
  const ok =
    values.length === 3 &&
    out.includes('[REDACTED]') &&
    !leakedAny(out) &&
    !out.includes('API_KEY=api_key_super') &&
    !out.includes(secrets.VAULT_KEY);
  report('redaksi nilai secret env di Error/cause/string', ok, ok ? `secret_env=${values.length} bocor=false` : out.slice(0, 300));
}

// ---------- kasus 3: Bearer & pola key=value di string ----------
{
  const raw = 'Authorization: Bearer abc123.def456 password=hunter2 totp_secret=ABCDEF cookie=af_session=xyz';
  const out = redactString(raw, []);
  const detail = JSON.stringify(out);
  const ok =
    !out.includes('abc123.def456') &&
    !out.includes('hunter2') &&
    !out.includes('ABCDEF') &&
    !out.includes('af_session=xyz') &&
    out.includes('[REDACTED]');
  report('redaksi string Bearer + password/totp_secret/cookie', ok, detail.slice(0, 220));
}

// ---------- kasus 4: Error + circular aman ----------
{
  const circular = { name: 'lingkar', password: 'rahasia-lingkar' };
  circular.self = circular;
  const out = capture(() => logError('unit_circular', secrets, circular));
  const safe = redactValue(circular, Object.values(secrets));
  const ok =
    out.includes('[CIRCULAR]') &&
    !out.includes('rahasia-lingkar') &&
    typeof safe === 'object' &&
    safe.password === '[REDACTED]' &&
    safe.name === 'lingkar';
  report('objek melingkar + field sensitif tetap aman', ok, ok ? 'circular=true rahasia=false' : out.slice(0, 300));
}

// ---------- kasus 5: logInfo / non-secret tetap tercetak ----------
{
  const out = capture(() => logInfo('cron_probe', secrets, { ok: 3, api_key: secrets.API_KEY }));
  const ok = out.includes('cron_probe') && out.includes('"ok":3') && !leakedAny(out);
  report('logInfo tetap mencatat data non-sensitif, secret diredaksi', ok, ok ? 'tercatat=true bocor=false' : out.slice(0, 200));
}

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log(`unit-log: ${pass} pass / ${fail} fail`);

rmSync(outDir, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
