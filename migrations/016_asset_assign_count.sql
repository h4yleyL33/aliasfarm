-- Fase 18 klarifikasi: kolom `uses` diganti nama menjadi `assign_count`.
ALTER TABLE cards RENAME COLUMN uses TO assign_count;
ALTER TABLE phones RENAME COLUMN uses TO assign_count;
