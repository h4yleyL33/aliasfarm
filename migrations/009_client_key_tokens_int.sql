-- aliasfarm v2.0 — migrasi 009 (Fase 12): tokens client_keys selalu integer (floor).
-- SQLite tidak mendukung ALTER COLUMN TYPE, jadi tabel dibangun ulang dengan
-- tokens INTEGER NOT NULL DEFAULT 0; nilai pecahan lama dipotong ke bawah.

CREATE TABLE client_keys_new (
  key         TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  scopes      TEXT NOT NULL DEFAULT '["chat","models"]',
  model_allow TEXT NOT NULL DEFAULT '[]',
  daily_cap   INTEGER NOT NULL DEFAULT 0,
  used_today  INTEGER NOT NULL DEFAULT 0,
  revoked     INTEGER NOT NULL DEFAULT 0,
  tokens      INTEGER NOT NULL DEFAULT 0,
  refilled_at TEXT
);

INSERT INTO client_keys_new (key, label, scopes, model_allow, daily_cap, used_today, revoked, tokens, refilled_at)
SELECT key, label, scopes, model_allow, daily_cap, used_today, revoked, CAST(tokens AS INTEGER), refilled_at
  FROM client_keys;

DROP TABLE client_keys;
ALTER TABLE client_keys_new RENAME TO client_keys;
