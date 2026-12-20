-- Fase 27: extra_body JSON untuk adapter yang butuh field tambahan di body
-- (mis. Kiro /v1/responses membutuhkan profileArn). Nullable, tanpa rebuild.
ALTER TABLE adapters ADD COLUMN extra_body TEXT;
