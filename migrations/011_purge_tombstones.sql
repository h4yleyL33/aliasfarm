-- aliasfarm v2.0 — migrasi 011 (Fase 13 — M11 purge & arsip).
-- Tombstone mencatat alias yang sudah dipurge (alias kedaluwarsa atau akun
-- throwaway dormant > 90 hari). Alias yang dipurge tidak boleh dipakai ulang
-- selama 30 hari; baris tombstone disimpan 90 hari lalu dibersihkan saat apply.
-- `archive_key` terisi untuk purge akun (objek R2 berisi baris JSON lengkap
-- dengan field terenkripsi tetap terenkripsi), NULL untuk purge alias saja.

CREATE TABLE IF NOT EXISTS tombstones (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  alias         TEXT NOT NULL,
  provider_slug TEXT,
  reason        TEXT NOT NULL,
  archive_key   TEXT,
  deleted_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS ix_tombstones_alias ON tombstones (alias, deleted_at);
CREATE INDEX IF NOT EXISTS ix_tombstones_deleted ON tombstones (deleted_at);
