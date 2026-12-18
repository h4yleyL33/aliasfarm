-- Fase 16 (M16): alert & insiden.
-- `alerts` sudah ada sejak 001 (id, kind, severity, ref, body, sent_at,
-- dedupe_key, silenced_until). Migrasi ini menambah kolom pengiriman/retry,
-- penghitung dedupe, dan cap waktu pembuatan.
ALTER TABLE alerts ADD COLUMN error TEXT;
ALTER TABLE alerts ADD COLUMN suppressed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE alerts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE alerts ADD COLUMN created_at TEXT;
UPDATE alerts SET created_at = datetime('now') WHERE created_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_alerts_created ON alerts (created_at DESC);
