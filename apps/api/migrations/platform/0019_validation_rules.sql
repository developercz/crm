-- Validační pravidla firem, kontaktů, leadů a obchodů (ADR-200, ADR-201). Tabulka je ve schématu platform, protože pravidla
-- vyhodnocují moduly vlastnící entity (core, leads, deals) v transakci zápisu a modul nastavení je spravuje jen přes funkce
-- platformy, stejně jako metadata vlastních polí (ADR-197). Podmínka je strom JSON jazyka podmínek, ověřený při uložení.
-- Nová tabulka, migrace je aditivní a online.
CREATE TABLE platform.validation_rules (
  id uuid PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('account', 'contact', 'lead', 'deal')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text CHECK (description IS NULL OR length(description) <= 1000),
  active boolean NOT NULL DEFAULT true,
  operations text[] NOT NULL CHECK (cardinality(operations) BETWEEN 1 AND 3 AND operations <@ ARRAY['create', 'update', 'transition']),
  condition jsonb NOT NULL,
  error_field text NOT NULL CHECK (length(error_field) BETWEEN 1 AND 100),
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 300),
  message_translations jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  changed_at timestamptz,
  CHECK (entity IN ('lead', 'deal') OR NOT ('transition' = ANY (operations)))
);
-- Zápis záznamu čte jen aktivní pravidla své entity.
CREATE INDEX validation_rules_active ON platform.validation_rules (entity) WHERE active;
