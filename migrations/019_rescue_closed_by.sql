-- Fase 20 closure: penutupan item rescue mencatat aktor (manual | probe).
ALTER TABLE rescue_queue ADD COLUMN closed_by TEXT;
