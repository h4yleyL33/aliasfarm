-- Fase 17 (M17): metrics_rollup per bucket waktu.
-- Skema 001 memakai PK (bucket, provider_slug) sehingga hanya bisa menyimpan
-- satu bucket '1h' dan satu '1d'. Tabel dibangun ulang dengan bucket_start
-- (jam: 'YYYY-MM-DD HH:00:00', hari: 'YYYY-MM-DD') di PK.
CREATE TABLE metrics_rollup_new (
  bucket        TEXT NOT NULL CHECK (bucket IN ('1h', '1d')),
  bucket_start  TEXT NOT NULL,
  provider_slug TEXT NOT NULL,
  requests      INTEGER NOT NULL DEFAULT 0,
  errors        INTEGER NOT NULL DEFAULT 0,
  p50           INTEGER,
  p95           INTEGER,
  tokens        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, bucket_start, provider_slug)
);

INSERT INTO metrics_rollup_new (bucket, bucket_start, provider_slug, requests, errors, p50, p95, tokens)
  SELECT bucket,
         CASE WHEN bucket = '1d'
              THEN strftime('%Y-%m-%d', 'now')
              ELSE strftime('%Y-%m-%d %H:00:00', 'now') END,
         provider_slug,
         requests,
         errors,
         p50,
         p95,
         COALESCE(tokens, 0)
    FROM metrics_rollup;

DROP TABLE metrics_rollup;
ALTER TABLE metrics_rollup_new RENAME TO metrics_rollup;
CREATE INDEX IF NOT EXISTS ix_metrics_rollup_start ON metrics_rollup (bucket_start);
CREATE INDEX IF NOT EXISTS ix_metrics_rollup_provider ON metrics_rollup (provider_slug, bucket_start);
