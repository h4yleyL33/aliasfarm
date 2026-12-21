-- Fase 34: antrean pendaftaran akun TokenRouter otomatis dari dashboard.
-- Worker membuat job (alias + password tersegel); agen lokal (Playwright)
-- mengklaim job lewat API admin, menjalankan signup + Turnstile + OTP, lalu
-- melaporkan API key. Saat selesai Worker membuat baris `accounts`.

CREATE TABLE IF NOT EXISTS signup_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_slug TEXT NOT NULL DEFAULT 'tokenrouter',
  alias         TEXT NOT NULL,
  password_ct   TEXT NOT NULL,
  password_iv   TEXT NOT NULL,
  key_version   INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'done', 'failed')),
  stage         TEXT NOT NULL DEFAULT 'menunggu',
  error         TEXT,
  account_id    INTEGER,
  attempts      INTEGER NOT NULL DEFAULT 0,
  user_id       TEXT,
  token_id      TEXT,
  verify_status INTEGER,
  claimed_at    TEXT,
  finished_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_signup_jobs_status ON signup_jobs (status, id);
CREATE INDEX IF NOT EXISTS ix_signup_jobs_alias ON signup_jobs (alias);
