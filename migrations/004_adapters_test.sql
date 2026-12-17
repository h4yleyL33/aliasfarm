-- Fase 6 (M12): hasil tes adapter disimpan supaya PATCH enabled=1 bisa
-- menolak adapter yang belum pernah lolos tes (409 NEED_TEST).
-- ADD COLUMN dipakai karena SQLite tidak perlu rebuild untuk kolom nullable.

ALTER TABLE adapters ADD COLUMN last_test_at TEXT;
ALTER TABLE adapters ADD COLUMN last_test_status INTEGER;
