-- Fase 7 (M9): probing & anomali.
-- accounts.cooling_at mencatat kapan akun masuk cooling (dasar cooling -> dormant
-- setelah 7 hari). probe_streak sudah ada di 001/003 dengan definisi yang sama
-- (INTEGER NOT NULL DEFAULT 0), jadi tidak ditambah ulang lewat ALTER TABLE
-- (SQLite menolak kolom duplikat); db-verify memastikan kolom itu benar.

ALTER TABLE accounts ADD COLUMN cooling_at TEXT;
