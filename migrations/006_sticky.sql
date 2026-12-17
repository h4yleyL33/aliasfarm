-- Fase 8 (M13): sticky session -> akun per provider (berlaku 10 menit).
CREATE TABLE IF NOT EXISTS sticky (
  session_hash  TEXT PRIMARY KEY,
  account_id    INTEGER NOT NULL,
  provider_slug TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sticky_expires ON sticky (expires_at);
CREATE INDEX IF NOT EXISTS idx_sticky_provider ON sticky (provider_slug, account_id);
