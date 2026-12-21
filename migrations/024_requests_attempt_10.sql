-- Fase 36: perbaikan 503 NO_ACCOUNT all_throttled.
-- Pool kandidat kini 60 akun dan router boleh failover hingga 10 percobaan
-- upstream nyata dalam satu request. requests.attempt dinaikkan dari 1..5
-- menjadi 1..10 agar percobaan ke-6..10 bisa dicatat.
CREATE TABLE requests_new (
  client            TEXT,
  model_alias       TEXT,
  provider_slug     TEXT,
  account_id        INTEGER,
  attempt           INTEGER NOT NULL
                      CHECK (attempt BETWEEN 1 AND 10),
  status            INTEGER,
  latency_ms        INTEGER,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  cached            INTEGER NOT NULL DEFAULT 0,
  err               TEXT,
  ts                TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO requests_new (
  client, model_alias, provider_slug, account_id, attempt, status,
  latency_ms, prompt_tokens, completion_tokens, cached, err, ts
)
SELECT
  client, model_alias, provider_slug, account_id, attempt, status,
  latency_ms, prompt_tokens, completion_tokens, cached, err, ts
FROM requests;

DROP TABLE requests;
ALTER TABLE requests_new RENAME TO requests;

CREATE INDEX IF NOT EXISTS ix_requests_ts ON requests (ts);
CREATE INDEX IF NOT EXISTS ix_requests_provider ON requests (provider_slug, ts DESC);
CREATE INDEX IF NOT EXISTS ix_requests_account ON requests (account_id, ts DESC);
