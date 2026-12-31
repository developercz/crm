-- Mapování polí CRM na atributy odběratele (ADR-265 až ADR-268). Jen směr z CRM do Marketingu (ADR-224).

-- Katalog polí entity načtený z CRM workerem. Nese jen metadata polí (klíč, typ, popisek, příznak osobního údaje),
-- žádné hodnoty záznamů.
CREATE TABLE crm_connector.field_catalog (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  fields jsonb NOT NULL DEFAULT '[]',
  fetched_at timestamptz,
  error_code text,
  refresh_requested_at timestamptz,
  PRIMARY KEY (tenant_id, crm_type)
);
SELECT platform.enable_tenant_isolation('crm_connector.field_catalog');

CREATE TABLE crm_connector.field_mappings (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  crm_field text NOT NULL,
  crm_field_type text NOT NULL,
  attribute_key text NOT NULL,
  attribute_type text NOT NULL CHECK (attribute_type IN ('string', 'number', 'boolean', 'date', 'datetime', 'string_list')),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  label text NOT NULL,
  purposes text[] NOT NULL CHECK (cardinality(purposes) > 0 AND purposes <@ ARRAY['segmentation', 'personalization']),
  personal boolean NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);
-- Pole entity se mapuje nejvýš jednou a atribut má z entity nejvýš jeden zdroj (minimalizace, jeden vlastník hodnoty).
CREATE UNIQUE INDEX field_mappings_field ON crm_connector.field_mappings (tenant_id, crm_type, crm_field) WHERE status = 'active';
CREATE UNIQUE INDEX field_mappings_attribute ON crm_connector.field_mappings (tenant_id, crm_type, attribute_key) WHERE status = 'active';
SELECT platform.enable_tenant_isolation('crm_connector.field_mappings');

-- Varování k nepřevedené hodnotě: záznam CRM a kód, nikdy hodnota (ADR-267). Přijatá nebo prázdná hodnota varování smaže.
CREATE TABLE crm_connector.mapping_warnings (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  mapping_id uuid NOT NULL,
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  crm_id uuid NOT NULL,
  code text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mapping_id, crm_type, crm_id),
  FOREIGN KEY (tenant_id, mapping_id) REFERENCES crm_connector.field_mappings (tenant_id, id)
);
CREATE INDEX mapping_warnings_record ON crm_connector.mapping_warnings (tenant_id, crm_type, crm_id);
SELECT platform.enable_tenant_isolation('crm_connector.mapping_warnings');

-- Náhled dopadu mapování, jen počty (ADR-267).
CREATE TABLE crm_connector.mapping_previews (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  crm_field text NOT NULL,
  attribute_type text NOT NULL,
  currency text,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
  sampled integer NOT NULL DEFAULT 0,
  accepted integer NOT NULL DEFAULT 0,
  empty integer NOT NULL DEFAULT 0,
  rejected jsonb NOT NULL DEFAULT '{}',
  linked_subscribers integer NOT NULL DEFAULT 0,
  error_code text,
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX mapping_previews_created ON crm_connector.mapping_previews (tenant_id, created_at DESC);
SELECT platform.enable_tenant_isolation('crm_connector.mapping_previews');

-- Přepočet atributů stávajících odběratelů (ADR-268). Nejvýš jeden rozpracovaný na tenanta.
CREATE TABLE crm_connector.attribute_recalculations (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  records integer NOT NULL DEFAULT 0,
  subscribers integer NOT NULL DEFAULT 0,
  accepted integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  removed integer NOT NULL DEFAULT 0,
  error_code text,
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX attribute_recalculations_open ON crm_connector.attribute_recalculations (tenant_id) WHERE state IN ('queued', 'running');
CREATE INDEX attribute_recalculations_created ON crm_connector.attribute_recalculations (tenant_id, created_at DESC);
SELECT platform.enable_tenant_isolation('crm_connector.attribute_recalculations');
