-- Kdo a kdy naposledy změnil definici podprocesu a pravidlo slevy (ADR-123). Starší záznamy mají null.
ALTER TABLE processes.definitions ADD COLUMN changed_by uuid, ADD COLUMN changed_at timestamptz;
ALTER TABLE processes.discount_rules ADD COLUMN changed_by uuid, ADD COLUMN changed_at timestamptz;
