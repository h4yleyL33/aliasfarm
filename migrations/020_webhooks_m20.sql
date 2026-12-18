-- Fase 21 (M20): antrean kirim webhook + penanda nasib DLQ.
-- webhooks & dlq sudah ada di 001; di sini ditambah antrean pengiriman
-- (retry berjenjang) dan kolom status/replayed_at untuk replay DLQ.

CREATE TABLE IF NOT EXISTS webhook_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id      INTEGER NOT NULL,
  event           TEXT NOT NULL,
  body_json       TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  signature_ts    TEXT
);

CREATE INDEX IF NOT EXISTS ix_webhook_queue_next ON webhook_queue (next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_webhook_queue_webhook ON webhook_queue (webhook_id);

ALTER TABLE dlq ADD COLUMN status TEXT NOT NULL DEFAULT 'dead';
ALTER TABLE dlq ADD COLUMN replayed_at TEXT;
