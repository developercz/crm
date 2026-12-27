-- Stabilní klíč validačního pravidla pro balíček konfigurace (ADR-211). Nulovatelný, aby migrace byla aditivní a staré pody
-- mohly dál vkládat řádky bez něj. Kód čte klíč jako coalesce(config_key, id::text), takže položka založená v prostředí
-- má klíč podle svého id a importovaná položka podle klíče ze zdrojového prostředí.
ALTER TABLE platform.validation_rules ADD COLUMN config_key text CHECK (config_key IS NULL OR config_key ~ '^[a-z0-9][a-z0-9_.:-]{0,79}$');
CREATE UNIQUE INDEX validation_rules_config_key ON platform.validation_rules ((coalesce(config_key, id::text)));
