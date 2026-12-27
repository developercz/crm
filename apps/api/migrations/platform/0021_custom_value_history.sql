-- Historie změn hodnot vlastních polí firem, kontaktů, leadů a obchodů (ADR-207). Samostatná tabulka, ne audit: audit hodnoty
-- nenese (ADR-198) a čte ho jen správce s citlivým crm:audit:read, historie hodnot se čte na detailu záznamu v rozsahu dat.
-- Tabulka je ve schématu platform jako metadata polí (ADR-197), protože zapisují core, leads a deals a sloučení duplicit
-- a o osobním údaji rozhoduje příznak pole v metadatech. Hodnoty anonymizuje výmaz ve fázi modulu, který entitu vlastní,
-- a starší záznamy maže úloha plánovače podle politiky custom_value_history_retention_days.
-- Nová tabulka, migrace je aditivní a online.
CREATE TABLE platform.custom_value_history (
  id bigserial PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('account', 'contact', 'lead', 'deal')),
  record_id uuid NOT NULL,
  field_key text NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  old_value jsonb,
  new_value jsonb,
  source text NOT NULL CHECK (source IN ('user', 'merge')),
  actor_id uuid,
  changed_at timestamptz NOT NULL DEFAULT now(),
  anonymized_at timestamptz,
  CHECK (anonymized_at IS NULL OR (old_value IS NULL AND new_value IS NULL))
);
-- Historie záznamu od nejnovější změny a anonymizace všech změn záznamu při výmazu.
CREATE INDEX custom_value_history_record ON platform.custom_value_history (entity, record_id, id DESC);
-- Úklid podle doby uchování.
CREATE INDEX custom_value_history_changed ON platform.custom_value_history (changed_at);
