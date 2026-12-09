-- Kdo a kdy naposledy změnil pipeline (ADR-123). Starší záznamy mají null.
ALTER TABLE deals.pipelines ADD COLUMN changed_by uuid, ADD COLUMN changed_at timestamptz;
