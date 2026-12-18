-- aliasfarm v2.0 — migrasi 010 (Fase 12 closure): throttle login dashboard.
-- Setiap kegagalan POST /api/login dicatat per IP; 3 kegagalan dalam 60 detik
-- dari IP yang sama memicu delay 1 detik untuk setiap attempt berikutnya.
-- ts disimpan sebagai epoch detik (INTEGER) supaya pruning murah.

CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_failures_ip_ts ON login_failures (ip, ts);
