import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { cfg } from './config.js';
import { open, seal } from './secret.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id                TEXT PRIMARY KEY,
  provider          TEXT NOT NULL,
  email             TEXT NOT NULL UNIQUE,
  alias             TEXT,
  password_enc      TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  plan              TEXT,
  policy            TEXT,
  note              TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  trial_ends_at     INTEGER,
  credits           REAL,
  quota_json        TEXT,
  credits_at        INTEGER,
  access_token_enc  TEXT,
  refresh_token_enc TEXT,
  token_expires_at  INTEGER,
  session_path      TEXT,
  proxy             TEXT,
  last_refresh_at   INTEGER,
  last_probe_at     INTEGER,
  fail_count        INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts (provider, status);

CREATE TABLE IF NOT EXISTS runs (
  id          TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  account_id  TEXT,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  log         TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_started ON runs (started_at DESC);

CREATE TABLE IF NOT EXISTS signals (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  payload     TEXT,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

export const db = new DatabaseSync(cfg.dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(SCHEMA);

const now = () => Date.now();

/* ---------------- accounts ---------------- */

export function createAccount({
  provider,
  email,
  alias,
  password,
  policy = 'durable',
  plan = null,
  note = null,
  proxy = null,
}) {
  const id = crypto.randomUUID();
  const ts = now();
  db.prepare(
    `INSERT INTO accounts (id, provider, email, alias, password_enc, status, plan, policy,
       note, created_at, updated_at, proxy)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    provider,
    email,
    alias,
    password ? seal(password) : null,
    plan,
    policy,
    note,
    ts,
    ts,
    proxy,
  );
  return getAccount(id);
}

export function getAccount(id) {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return row ? hydrate(row) : null;
}

export function findAccountByEmail(email) {
  const row = db.prepare('SELECT * FROM accounts WHERE lower(email) = lower(?)').get(email);
  return row ? hydrate(row) : null;
}

export function listAccounts({ provider, status, limit = 500 } = {}) {
  const where = [];
  const binds = [];
  if (provider) {
    where.push('provider = ?');
    binds.push(provider);
  }
  if (status) {
    where.push('status = ?');
    binds.push(status);
  }
  const sql = `SELECT * FROM accounts ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC LIMIT ?`;
  return db
    .prepare(sql)
    .all(...binds, limit)
    .map(hydrate);
}

export function updateAccount(id, patch) {
  const allowed = [
    'status', 'plan', 'policy', 'note', 'trial_ends_at', 'credits', 'quota_json',
    'credits_at', 'token_expires_at', 'session_path', 'proxy', 'last_refresh_at',
    'last_probe_at', 'fail_count', 'last_error', 'alias',
  ];
  const sets = [];
  const binds = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!allowed.includes(k)) continue;
    sets.push(`${k} = ?`);
    binds.push(v);
  }
  // field terenkripsi
  if ('password' in patch) {
    sets.push('password_enc = ?');
    binds.push(patch.password ? seal(patch.password) : null);
  }
  if ('accessToken' in patch) {
    sets.push('access_token_enc = ?');
    binds.push(patch.accessToken ? seal(patch.accessToken) : null);
  }
  if ('refreshToken' in patch) {
    sets.push('refresh_token_enc = ?');
    binds.push(patch.refreshToken ? seal(patch.refreshToken) : null);
  }
  if (!sets.length) return getAccount(id);
  sets.push('updated_at = ?');
  binds.push(now(), id);
  db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).run(...binds);
  return getAccount(id);
}

export function accountSummary() {
  const rows = db.prepare('SELECT provider, status, COUNT(*) AS n FROM accounts GROUP BY provider, status').all();
  const out = {};
  for (const row of rows) {
    out[row.provider] ??= {};
    out[row.provider][row.status] = row.n;
  }
  return out;
}

function hydrate(row) {
  return {
    ...row,
    password: open(row.password_enc),
    accessToken: open(row.access_token_enc),
    refreshToken: open(row.refresh_token_enc),
    quota: row.quota_json ? safeJson(row.quota_json) : null,
    password_enc: undefined,
    access_token_enc: undefined,
    refresh_token_enc: undefined,
    quota_json: undefined,
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ---------------- runs ---------------- */

export function startRun({ provider, accountId = null, kind }) {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO runs (id, provider, account_id, kind, status, started_at, log)
     VALUES (?, ?, ?, ?, 'running', ?, '')`,
  ).run(id, provider, accountId, kind, now());
  return id;
}

export function appendRunLog(id, line) {
  const stamp = new Date().toISOString().slice(11, 19);
  db.prepare('UPDATE runs SET log = COALESCE(log, "") || ? WHERE id = ?').run(`[${stamp}] ${line}\n`, id);
}

export function endRun(id, status, tail = null) {
  db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?').run(status, now(), id);
  if (tail) appendRunLog(id, tail);
}

export function listRuns(limit = 40) {
  return db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit);
}

/* ---------------- signals (handoff manual) ---------------- */

export function sendSignal(kind, payload = '') {
  db.prepare('INSERT INTO signals (id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
    crypto.randomUUID(),
    kind,
    payload,
    now(),
  );
}

export function takeSignal(kind) {
  const row = db.prepare('SELECT * FROM signals WHERE kind = ? ORDER BY created_at ASC LIMIT 1').get(kind);
  if (!row) return null;
  db.prepare('DELETE FROM signals WHERE id = ?').run(row.id);
  return row;
}

export function waitSignal(kind, timeoutMs, onTick) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const row = takeSignal(kind);
      if (row) return resolve(row);
      if (Date.now() - started > timeoutMs) return resolve(null);
      onTick?.();
      setTimeout(tick, 700);
    };
    tick();
  });
}

/* ---------------- kv ---------------- */

export function kvGet(key, fallback = null) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  if (!row) return fallback;
  return safeJson(row.value) ?? fallback;
}

export function kvSet(key, value) {
  db.prepare(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value ?? null));
}

export function kvIncr(key) {
  const current = Number(kvGet(key, 0)) || 0;
  kvSet(key, current + 1);
  return current + 1;
}
