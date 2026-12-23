-- Role povolené pro řešitele fází definice podprocesu (ADR-175). Prázdný seznam znamená kteréhokoli držitele
-- crm:processes:write. Ukládá se i do verzí, protože běžící podproces se řídí verzí platnou při spuštění (ADR-54).
ALTER TABLE processes.definitions ADD COLUMN resolver_roles text[] NOT NULL DEFAULT '{}';
ALTER TABLE processes.definition_versions ADD COLUMN resolver_roles text[] NOT NULL DEFAULT '{}';
