-- Fase 20 (M10): rescue_queue dengan id PK + closed_at + satu item terbuka per akun.
-- Tabel lama memakai account_id sebagai PK sehingga hanya satu item seumur akun.

CREATE TABLE rescue_queue_m20 (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending'
               CHECK (state IN ('pending', 'working', 'done', 'abandoned')),
  checklist  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at  TEXT
);

INSERT INTO rescue_queue_m20 (account_id, reason, state, checklist, created_at)
SELECT account_id, reason, state, checklist, created_at FROM rescue_queue;

DROP TABLE rescue_queue;
ALTER TABLE rescue_queue_m20 RENAME TO rescue_queue;

CREATE INDEX IF NOT EXISTS ix_rescue_state ON rescue_queue (state, created_at);
CREATE INDEX IF NOT EXISTS ix_rescue_account ON rescue_queue (account_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS ux_rescue_open_account
  ON rescue_queue (account_id) WHERE state IN ('pending', 'working');
