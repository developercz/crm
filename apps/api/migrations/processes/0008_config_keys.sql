-- Stabilní klíč pravidla slev pro balíček konfigurace (ADR-211), čte se jako coalesce(config_key, id::text). Definice podprocesu
-- má klíč typ (jedna definice na typ) a fáze definice klíč ve vlastnosti key uvnitř JSON fází.
ALTER TABLE processes.discount_rules ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
CREATE UNIQUE INDEX discount_rules_config_key ON processes.discount_rules ((coalesce(config_key, id::text)));
