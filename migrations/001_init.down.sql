-- aliasfarm v2.0 — down untuk 001 (dipakai scripts/db-reset.mjs dan drill Fase 14)
-- Urutan DROP: tabel yang punya referensi logis dulu, providers/migrations terakhir.
-- File ini BUKAN migrasi naik: wrangler hanya boleh menerapkan 001 dan 002.

DROP TABLE IF EXISTS requests;
DROP TABLE IF EXISTS credits_ledger;
DROP TABLE IF EXISTS rescue_queue;
DROP TABLE IF EXISTS accounts;
DROP TABLE IF EXISTS aliases;
DROP TABLE IF EXISTS otps;
DROP TABLE IF EXISTS parsers;
DROP TABLE IF EXISTS model_map;
DROP TABLE IF EXISTS adapters;
DROP TABLE IF EXISTS circuits;
DROP TABLE IF EXISTS cache;
DROP TABLE IF EXISTS alerts;
DROP TABLE IF EXISTS incidents;
DROP TABLE IF EXISTS webhooks;
DROP TABLE IF EXISTS dlq;
DROP TABLE IF EXISTS metrics_rollup;
DROP TABLE IF EXISTS backups;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS client_keys;
DROP TABLE IF EXISTS cards;
DROP TABLE IF EXISTS phones;
DROP TABLE IF EXISTS personas;
DROP TABLE IF EXISTS domains;
DROP TABLE IF EXISTS providers;
DROP TABLE IF EXISTS settings;
DROP TABLE IF EXISTS migrations;
