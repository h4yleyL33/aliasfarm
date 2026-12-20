-- Fase 29: pool maksimal 5 akun x max_concurrency 2 = 10 slot paralel.
-- requests.attempt ikut dinaikkan dari 1..3 menjadi 1..5 agar router bisa
-- mencoba seluruh 5 kandidat akun dalam satu request (failover + inflight skip).
CREATE TABLE requests_new (
  client            TEXT,
  model_alias       TEXT,
  provider_slug     TEXT,
  account_id        INTEGER,
  attempt           INTEGER NOT NULL
                      CHECK (attempt BETWEEN 1 AND 5),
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
