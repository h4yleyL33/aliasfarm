-- Fase 18 (M6): kartu & telepon (cooldown_minutes) + kolom cached di metrics_rollup.
ALTER TABLE cards ADD COLUMN cooldown_minutes INTEGER NOT NULL DEFAULT 60;
ALTER TABLE phones ADD COLUMN cooldown_minutes INTEGER NOT NULL DEFAULT 60;
ALTER TABLE metrics_rollup ADD COLUMN cached INTEGER NOT NULL DEFAULT 0;
