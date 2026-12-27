-- Přenos vlastních polí leadu do nové firmy, kontaktu a obchodu při konverzi (ADR-203). Jeden řádek konfigurace s verzí
-- pro If-Match, stejně jako politiky. Typy zdroje a cíle ověřují funkce platformy při uložení proti platform.custom_fields.
-- Nová tabulka, migrace je aditivní a online.
CREATE TABLE platform.lead_conversion_mapping (
  id smallint PRIMARY KEY CHECK (id = 1),
  items jsonb NOT NULL DEFAULT '[]',
  version integer NOT NULL,
  changed_by uuid,
  changed_at timestamptz
);
INSERT INTO platform.lead_conversion_mapping (id, items, version) VALUES (1, '[]', 1);
