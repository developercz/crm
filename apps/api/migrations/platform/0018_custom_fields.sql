-- Metadata vlastních polí firem, kontaktů, leadů a obchodů (ADR-196, ADR-197). Tabulka je ve schématu platform, protože
-- metadata potřebují moduly vlastnící entity (core, leads, deals) i rozšíření reports a modul nastavení je spravuje jen přes
-- funkce platformy, stejně jako feature flagy (ADR-137, ADR-139). Klíč je v rámci entity jedinečný navždy, archivace řádek
-- nemaže. Zápis funkcí platformy v téže transakci volá settingsChanged, takže cache metadat se zneplatní ve všech podech (ADR-136).
-- Nová tabulka, migrace je aditivní a online.
CREATE TABLE platform.custom_fields (
  id uuid PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('account', 'contact', 'lead', 'deal')),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  type text NOT NULL CHECK (type IN ('text', 'long_text', 'number', 'money', 'date', 'datetime', 'boolean', 'picklist', 'multi_picklist', 'user', 'record')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  label_translations jsonb NOT NULL DEFAULT '{}',
  help_text text CHECK (help_text IS NULL OR length(help_text) <= 200),
  help_text_translations jsonb NOT NULL DEFAULT '{}',
  required boolean NOT NULL DEFAULT false,
  default_value jsonb,
  personal boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 100000),
  options jsonb NOT NULL DEFAULT '[]',
  max_length integer CHECK (max_length IS NULL OR max_length BETWEEN 1 AND 100000),
  scale integer CHECK (scale IS NULL OR scale BETWEEN 0 AND 6),
  ref_entity text CHECK (ref_entity IS NULL OR ref_entity IN ('account', 'contact', 'lead', 'deal')),
  version integer NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  changed_at timestamptz,
  UNIQUE (entity, key),
  CHECK ((type = 'record') = (ref_entity IS NOT NULL)),
  CHECK (type = 'number' OR scale IS NULL),
  CHECK (type IN ('text', 'long_text') OR max_length IS NULL),
  CHECK (status = 'active' OR NOT required)
);
CREATE INDEX custom_fields_entity ON platform.custom_fields (entity, status, position);
