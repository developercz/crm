-- Stabilní klíč rozložení stránky pro balíček konfigurace (ADR-211), čte se jako coalesce(config_key, id::text).
ALTER TABLE settings.page_layouts ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
CREATE UNIQUE INDEX page_layouts_config_key ON settings.page_layouts ((coalesce(config_key, id::text)));
