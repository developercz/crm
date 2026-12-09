-- Kdo a kdy naposledy změnil jazyk nebo jeho texty (ADR-123). Starší záznamy mají null.
ALTER TABLE i18n.locales ADD COLUMN changed_by uuid, ADD COLUMN changed_at timestamptz;
