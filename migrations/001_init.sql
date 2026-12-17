-- aliasfarm v2.0 â€” migrasi 001: skema awal
-- Sumber kolom: PRD Â§7. Amandemen operator yang ikut di sini:
--   A4  aliases.degraded
--   A5  accounts.persona_id + UNIQUE parsial ux_accounts_persona
--   A6  seluruh CHECK
--   Â§2  bentuk baris dlq (sama dengan payload Cloudflare Queues)
--   PLAN Â§5.9  accounts.session_pin (sticky x-session-id)
-- Tidak ada kolom lain di luar itu.

-- ---------- 1. providers ----------

CREATE TABLE IF NOT EXISTS providers (
  slug           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  signup_url     TEXT,
  trial_kind     TEXT NOT NULL DEFAULT 'unknown'
                   CHECK (trial_kind IN ('durable', 'throwaway', 'unknown')),
  card_required  INTEGER NOT NULL DEFAULT 0,
  phone_required INTEGER NOT NULL DEFAULT 0,
  totp_required  INTEGER NOT NULL DEFAULT 0,
  credits        INTEGER,
  window_days    INTEGER,
  score          INTEGER NOT NULL DEFAULT 0
                   CHECK (score BETWEEN 0 AND 100),
  status         TEXT NOT NULL DEFAULT 'probe'
                   CHECK (status IN ('active', 'probe', 'skip', 'dead')),
  confidence     INTEGER NOT NULL DEFAULT 0
                   CHECK (confidence BETWEEN 0 AND 100),
  reviewed_at    TEXT,
  refresh_url    TEXT,
  health_url     TEXT,
  daily_cap      INTEGER,
  notes          TEXT
);

CREATE INDEX IF NOT EXISTS ix_providers_status ON providers (status, score);

-- ---------- 2. domains ----------

CREATE TABLE IF NOT EXISTS domains (
  domain     TEXT PRIMARY KEY,
  role       TEXT NOT NULL DEFAULT 'primary'
               CHECK (role IN ('primary', 'standby')),
  mx_ok      INTEGER NOT NULL DEFAULT 0,
  health     TEXT NOT NULL DEFAULT 'unknown',
  last_ok    TEXT,
  added_at   TEXT NOT NULL DEFAULT (datetime('now')),
  retired_at TEXT
);

CREATE INDEX IF NOT EXISTS ix_domains_role ON domains (role, mx_ok);

-- ---------- 3. personas ----------

CREATE TABLE IF NOT EXISTS personas (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  label     TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  dob       TEXT,
  timezone  TEXT,
  locale    TEXT,
  ua        TEXT,
  notes     TEXT
);

-- ---------- 4. aliases ----------

CREATE TABLE IF NOT EXISTS aliases (
  alias           TEXT PRIMARY KEY,
  domain          TEXT NOT NULL,
  provider_slug   TEXT,
  persona_id      INTEGER,
  recovery_alias  TEXT,
  recovery_depth  INTEGER NOT NULL DEFAULT 2,
  status          TEXT NOT NULL DEFAULT 'active',
  expires_at      TEXT,
  recycled_at     TEXT,
  note            TEXT,
  degraded        INTEGER NOT NULL DEFAULT 0,   -- A4: 1 = mode domain tunggal
  CHECK (recovery_alias IS NULL OR recovery_alias <> alias)   -- A6
);

CREATE INDEX IF NOT EXISTS ix_aliases_provider ON aliases (provider_slug, status);
CREATE INDEX IF NOT EXISTS ix_aliases_domain ON aliases (domain, status);
CREATE INDEX IF NOT EXISTS ix_aliases_persona ON aliases (persona_id);
CREATE INDEX IF NOT EXISTS ix_aliases_recovery ON aliases (recovery_alias);
CREATE INDEX IF NOT EXISTS ix_aliases_degraded ON aliases (degraded) WHERE degraded = 1;

-- ---------- 5. accounts ----------

CREATE TABLE IF NOT EXISTS accounts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  alias             TEXT NOT NULL UNIQUE,
  provider_slug     TEXT NOT NULL,
  persona_id        INTEGER,                    -- A5
  email             TEXT NOT NULL,
  password_ct       TEXT,
  password_iv       TEXT,
  totp_secret_ct    TEXT,
  totp_secret_iv    TEXT,
  backup_codes_ct   TEXT,
  backup_codes_iv   TEXT,
  access_token      TEXT,
  refresh_token     TEXT,
  token_expires_at  TEXT,
  session_blob      TEXT,
  state             TEXT NOT NULL DEFAULT 'created'
                      CHECK (state IN ('created', 'verified', 'onboarded', 'warm',
                                       'active', 'cooling', 'dormant', 'purged')),
  health            TEXT NOT NULL DEFAULT 'unknown'
                      CHECK (health IN ('ok', 'unknown', 'cooling', 'dead')),
  fail_count        INTEGER NOT NULL DEFAULT 0,
  probe_streak      INTEGER NOT NULL DEFAULT 0,
  last_checked      TEXT,
  last_used         TEXT,
  warmup_day        INTEGER NOT NULL DEFAULT 1
                      CHECK (warmup_day BETWEEN 1 AND 7),
  daily_quota       INTEGER NOT NULL DEFAULT 0,
  max_concurrency   INTEGER NOT NULL DEFAULT 1,
  used_today        INTEGER NOT NULL DEFAULT 0,
  used_total        INTEGER NOT NULL DEFAULT 0,
  cooldown_until    TEXT,
  inflight          INTEGER NOT NULL DEFAULT 0,
  session_pin       TEXT,                       -- PLAN Â§5.9
  card_id           INTEGER,
  phone_id          INTEGER,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  dormant_at        TEXT,
  purged_at         TEXT
);

-- A5: satu persona tidak boleh dipakai dua akun di provider yang sama
CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_persona
  ON accounts (provider_slug, persona_id)
  WHERE persona_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_pick
  ON accounts (provider_slug, state, health, used_today);
CREATE INDEX IF NOT EXISTS idx_accounts_probe
  ON accounts (state, health, last_checked);
CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts (provider_slug, state);
CREATE INDEX IF NOT EXISTS idx_accounts_cooldown ON accounts (cooldown_until);

-- ---------- 6. otps ----------

CREATE TABLE IF NOT EXISTS otps (
  alias         TEXT NOT NULL,
  provider_slug TEXT,
  code          TEXT,
  subject       TEXT,
  raw           TEXT,
  score         INTEGER,
  received_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_otps_alias ON otps (alias, received_at DESC);

-- ---------- 7. parsers ----------

CREATE TABLE IF NOT EXISTS parsers (
  provider_slug TEXT PRIMARY KEY,
  regex         TEXT NOT NULL,
  priority_field TEXT NOT NULL DEFAULT 'any'
                   CHECK (priority_field IN ('subject', 'body', 'any')),
  enabled       INTEGER NOT NULL DEFAULT 1
);

-- ---------- 8. cards ----------

CREATE TABLE IF NOT EXISTS cards (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  label          TEXT NOT NULL,
  last4          TEXT NOT NULL,
  bin            TEXT,
  exp_month      INTEGER,
  exp_year       INTEGER,
  max_uses       INTEGER,
  uses           INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  notes          TEXT
);

-- ---------- 9. phones ----------

CREATE TABLE IF NOT EXISTS phones (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  label          TEXT NOT NULL,
  e164           TEXT NOT NULL,
  provider       TEXT,
  max_uses       INTEGER,
  uses           INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT
);

-- ---------- 10. credits_ledger ----------

CREATE TABLE IF NOT EXISTS credits_ledger (
  account_id    INTEGER NOT NULL,
  delta         INTEGER NOT NULL,
  reason        TEXT NOT NULL,
  balance_after INTEGER NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_credits_ledger_account
  ON credits_ledger (account_id, created_at DESC);

-- ---------- 11. adapters ----------

CREATE TABLE IF NOT EXISTS adapters (
  provider_slug TEXT PRIMARY KEY,
  base_url      TEXT,
  auth_style    TEXT NOT NULL DEFAULT 'none'
                  CHECK (auth_style IN ('bearer', 'header', 'query', 'none')),
  auth_name     TEXT,
  extra_headers TEXT,
  stream_style  TEXT,
  timeout_ms    INTEGER NOT NULL DEFAULT 120000,
  enabled       INTEGER NOT NULL DEFAULT 0,
  notes         TEXT
);

-- ---------- 12. model_map ----------

CREATE TABLE IF NOT EXISTS model_map (
  alias          TEXT PRIMARY KEY,
  provider_slug  TEXT NOT NULL,
  upstream_model TEXT,
  tier           TEXT NOT NULL DEFAULT 'standard'
                   CHECK (tier IN ('cheap', 'standard', 'expensive')),
  cache_ttl      INTEGER NOT NULL DEFAULT 0,
  enabled        INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS ix_model_map_provider ON model_map (provider_slug, enabled);

-- ---------- 13. client_keys ----------

CREATE TABLE IF NOT EXISTS client_keys (
  key         TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  scopes      TEXT NOT NULL DEFAULT '["chat","models"]',
  model_allow TEXT NOT NULL DEFAULT '[]',
  daily_cap   INTEGER NOT NULL DEFAULT 0,
  used_today  INTEGER NOT NULL DEFAULT 0,
  revoked     INTEGER NOT NULL DEFAULT 0
);

-- ---------- 14. circuits ----------

CREATE TABLE IF NOT EXISTS circuits (
  provider_slug TEXT PRIMARY KEY,
  state         TEXT NOT NULL DEFAULT 'closed'
                  CHECK (state IN ('closed', 'open', 'half_open')),
  fails         INTEGER NOT NULL DEFAULT 0,
  opened_at     TEXT,
  probe_at      TEXT
);

-- ---------- 15. cache ----------

CREATE TABLE IF NOT EXISTS cache (
  key           TEXT PRIMARY KEY,
  provider_slug TEXT,
  body          TEXT NOT NULL,
  status        INTEGER NOT NULL DEFAULT 200,
  expires_at    TEXT NOT NULL,
  hits          INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ix_cache_expires ON cache (expires_at);

-- ---------- 16. requests ----------

CREATE TABLE IF NOT EXISTS requests (
  client            TEXT,
  model_alias       TEXT,
  provider_slug     TEXT,
  account_id        INTEGER,
  attempt           INTEGER NOT NULL
                      CHECK (attempt BETWEEN 1 AND 3),   -- A6
  status            INTEGER,
  latency_ms        INTEGER,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  cached            INTEGER NOT NULL DEFAULT 0,
  err               TEXT,
  ts                TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_requests_ts ON requests (ts);
CREATE INDEX IF NOT EXISTS ix_requests_provider ON requests (provider_slug, ts DESC);
CREATE INDEX IF NOT EXISTS ix_requests_account ON requests (account_id, ts DESC);

-- ---------- 17. alerts ----------

CREATE TABLE IF NOT EXISTS alerts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL,
  severity       TEXT NOT NULL,
  ref            TEXT,
  body           TEXT,
  sent_at        TEXT,
  dedupe_key     TEXT,
  silenced_until TEXT
);

CREATE INDEX IF NOT EXISTS ix_alerts_dedupe ON alerts (dedupe_key, sent_at DESC);
CREATE INDEX IF NOT EXISTS ix_alerts_sent ON alerts (sent_at DESC);

-- ---------- 18. incidents ----------

CREATE TABLE IF NOT EXISTS incidents (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  severity   TEXT NOT NULL,
  opened_at  TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at  TEXT,
  timeline   TEXT
);

-- ---------- 19. webhooks ----------

CREATE TABLE IF NOT EXISTS webhooks (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  url     TEXT NOT NULL,
  secret  TEXT NOT NULL,
  events  TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  fails   INTEGER NOT NULL DEFAULT 0
);

-- ---------- 20. dlq ----------
-- Bentuk baris = payload Cloudflare Queues, supaya bisa ditukar tanpa migrasi (keputusan Â§2).

CREATE TABLE IF NOT EXISTS dlq (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event           TEXT NOT NULL,
  webhook_id      INTEGER,
  body_json       TEXT NOT NULL,
  headers_json    TEXT NOT NULL DEFAULT '{}',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  signature_ts    TEXT
);

CREATE INDEX IF NOT EXISTS ix_dlq_next ON dlq (next_attempt_at) WHERE attempts < 5;

-- ---------- 21. metrics_rollup ----------

CREATE TABLE IF NOT EXISTS metrics_rollup (
  bucket        TEXT NOT NULL CHECK (bucket IN ('1h', '1d')),
  provider_slug TEXT NOT NULL,
  requests      INTEGER NOT NULL DEFAULT 0,
  errors        INTEGER NOT NULL DEFAULT 0,
  p50           INTEGER,
  p95           INTEGER,
  tokens        INTEGER,
  PRIMARY KEY (bucket, provider_slug)
);

-- ---------- 22. rescue_queue ----------

CREATE TABLE IF NOT EXISTS rescue_queue (
  account_id INTEGER PRIMARY KEY,
  reason     TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending'
               CHECK (state IN ('pending', 'working', 'done', 'abandoned')),
  checklist  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_rescue_state ON rescue_queue (state, created_at);

-- ---------- 23. backups ----------

CREATE TABLE IF NOT EXISTS backups (
  key        TEXT PRIMARY KEY,
  size       INTEGER NOT NULL DEFAULT 0,
  sha256     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------- 24. events ----------
-- Append-only. Kolom tidak dirinci PRD Â§7; bentuk minimal yang dipakai M8/M15/SSE.

CREATE TABLE IF NOT EXISTS events (
  kind       TEXT NOT NULL,
  ref        TEXT,
  body       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_events_created ON events (created_at DESC);
CREATE INDEX IF NOT EXISTS ix_events_kind ON events (kind, created_at DESC);

-- ---------- 25. settings ----------

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------- 26. migrations ----------
-- Tabel aplikasi. Berdampingan dengan d1_migrations milik wrangler (PLAN Â§4.3).

CREATE TABLE IF NOT EXISTS migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO migrations (version) VALUES (1);
