-- Fase 14 (M18): backup & DR.
-- Tabel `backups` sudah ada sejak 001 dengan (key, size, sha256, created_at).
-- Migrasi ini menambahkan jenis backup (full/inc) dan cap waktu drill restore.
ALTER TABLE backups ADD COLUMN kind TEXT NOT NULL DEFAULT 'full';
ALTER TABLE backups ADD COLUMN drill_at TEXT;
