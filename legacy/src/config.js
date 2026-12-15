import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const int = (raw, fallback) => {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
};

const abs = (raw, fallback) =>
  path.isAbsolute(raw ?? '') ? raw : path.join(ROOT, raw || fallback);

export const cfg = {
  root: ROOT,
  mailfarmUrl: (process.env.MAILFARM_URL ?? '').replace(/\/+$/, ''),
  inboxToken: process.env.INBOX_TOKEN ?? '',
  mailDomain: process.env.MAIL_DOMAIN ?? '',
  farmKey: process.env.FARM_KEY ?? '',
  dbPath: abs(process.env.FARM_DB, './data/farm.db'),
  apiPort: int(process.env.FARM_API_PORT, 7788),
  apiToken: process.env.FARM_API_TOKEN ?? '',
  headless: (process.env.FARM_HEADLESS ?? '1') !== '0',
  chromeChannel: process.env.FARM_CHROME_CHANNEL ?? '',
  proxyUrl: process.env.PROXY_URL ?? '',
  signupMinDelay: int(process.env.SIGNUP_MIN_DELAY_MS, 45_000),
  signupMaxDelay: int(process.env.SIGNUP_MAX_DELAY_MS, 120_000),
  keepInterval: int(process.env.KEEP_INTERVAL_MS, 3_600_000),
  keepConcurrency: Math.max(1, int(process.env.KEEP_CONCURRENCY, 2)),
  sessionsDir: path.join(ROOT, 'sessions'),
  shotsDir: path.join(ROOT, 'screenshots'),
  providersDir: path.join(ROOT, 'providers'),
  dataDir: path.join(ROOT, 'data'),
};

for (const dir of [cfg.dataDir, cfg.sessionsDir, cfg.shotsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

export function requireMailfarm() {
  if (!cfg.mailfarmUrl) throw new Error('MAILFARM_URL belum diisi di .env');
  if (!cfg.inboxToken) throw new Error('INBOX_TOKEN belum diisi di .env');
}

export function requireFarmKey() {
  if (!cfg.farmKey || cfg.farmKey.length < 16) {
    throw new Error('FARM_KEY minimal 16 karakter, isi di .env');
  }
}

export function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
