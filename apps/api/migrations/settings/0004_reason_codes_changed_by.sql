-- Kdo a kdy naposledy změnil položku číselníku (ADR-123). Starší záznamy mají null.
ALTER TABLE settings.reason_codes ADD COLUMN changed_by uuid, ADD COLUMN changed_at timestamptz;
