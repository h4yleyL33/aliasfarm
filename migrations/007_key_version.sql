-- Fase 10 (M19): versi kunci vault per baris untuk rotasi VAULT_KEY.
-- Baris lama otomatis di versi 1 (kunci tunggal VAULT_KEY sebelum ring).
ALTER TABLE accounts ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1;
