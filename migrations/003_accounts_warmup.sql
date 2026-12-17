-- Fase 5 (M8): warmup_day boleh > 7 (cron warm->active saat warmup_day > 7)
-- dan daily_quota boleh NULL (NULL berarti kuota efektif 0 / tidak eligible).
-- SQLite tidak bisa mengubah CHECK / NOT NULL lewat ALTER TABLE, jadi tabel
-- dibangun ulang lalu data disalin. Tidak ada FK yang mengarah ke accounts.

CREATE TABLE accounts_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  alias             TEXT NOT NULL UNIQUE,
  provider_slug     TEXT NOT NULL,
  persona_id        INTEGER,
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
                      CHECK (warmup_day BETWEEN 1 AND 31),
  daily_quota       INTEGER DEFAULT 0,
  max_concurrency   INTEGER NOT NULL DEFAULT 1,
  used_today        INTEGER NOT NULL DEFAULT 0,
  used_total        INTEGER NOT NULL DEFAULT 0,
  cooldown_until    TEXT,
  inflight          INTEGER NOT NULL DEFAULT 0,
  session_pin       TEXT,
  card_id           INTEGER,
  phone_id          INTEGER,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  dormant_at        TEXT,
  purged_at         TEXT
);

INSERT INTO accounts_new (
  id, alias, provider_slug, persona_id, email,
  password_ct, password_iv, totp_secret_ct, totp_secret_iv,
  backup_codes_ct, backup_codes_iv, access_token, refresh_token,
  token_expires_at, session_blob, state, health, fail_count, probe_streak,
  last_checked, last_used, warmup_day, daily_quota, max_concurrency,
  used_today, used_total, cooldown_until, inflight, session_pin, card_id,
  phone_id, created_at, dormant_at, purged_at
)
SELECT
  id, alias, provider_slug, persona_id, email,
  password_ct, password_iv, totp_secret_ct, totp_secret_iv,
  backup_codes_ct, backup_codes_iv, access_token, refresh_token,
  token_expires_at, session_blob, state, health, fail_count, probe_streak,
  last_checked, last_used, warmup_day, daily_quota, max_concurrency,
  used_today, used_total, cooldown_until, inflight, session_pin, card_id,
  phone_id, created_at, dormant_at, purged_at
FROM accounts;

DROP TABLE accounts;
ALTER TABLE accounts_new RENAME TO accounts;

CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_persona
  ON accounts (provider_slug, persona_id)
  WHERE persona_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_pick
  ON accounts (provider_slug, state, health, used_today);
CREATE INDEX IF NOT EXISTS idx_accounts_probe
  ON accounts (state, health, last_checked);
CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts (provider_slug, state);
CREATE INDEX IF NOT EXISTS idx_accounts_cooldown ON accounts (cooldown_until);
-- Pra-Fase 6: index antrean "due" (lifecycle/warmup berikutnya per state).
CREATE INDEX IF NOT EXISTS idx_accounts_due ON accounts (state, warmup_day, last_checked);
-- Pra-Fase 7: antrean token yang akan kedaluwarsa.
CREATE INDEX IF NOT EXISTS idx_accounts_token ON accounts (token_expires_at);
