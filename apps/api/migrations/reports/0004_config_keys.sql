-- Stabilní klíč firemního reportu a nástěnky pro balíček konfigurace (ADR-211), čte se jako coalesce(config_key, id::text).
ALTER TABLE reports.reports ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
ALTER TABLE reports.dashboards ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
CREATE UNIQUE INDEX reports_config_key ON reports.reports ((coalesce(config_key, id::text)));
CREATE UNIQUE INDEX dashboards_config_key ON reports.dashboards ((coalesce(config_key, id::text)));
