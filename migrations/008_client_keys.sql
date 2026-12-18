-- aliasfarm v2.0 — migrasi 008 (Fase 11): token bucket per client key
-- Kolom baru: tokens (sisa token bucket) + refilled_at (waktu terakhir refill).
-- Baris lama (bila ada) diisi ulang ke kondisi awal min(daily_cap, 5).

ALTER TABLE client_keys ADD COLUMN tokens REAL NOT NULL DEFAULT 0;
ALTER TABLE client_keys ADD COLUMN refilled_at TEXT;

UPDATE client_keys
   SET tokens = MIN(daily_cap, 5),
       refilled_at = datetime('now')
 WHERE refilled_at IS NULL;
