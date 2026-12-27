-- Stabilní klíče pipeline a fází pro balíček konfigurace (ADR-211), čtou se jako coalesce(config_key, id::text).
-- Klíč fáze je jedinečný v pipeline.
ALTER TABLE deals.pipelines ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
ALTER TABLE deals.stages ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
CREATE UNIQUE INDEX pipelines_config_key ON deals.pipelines ((coalesce(config_key, id::text)));
CREATE UNIQUE INDEX stages_config_key ON deals.stages (pipeline_id, (coalesce(config_key, id::text)));
