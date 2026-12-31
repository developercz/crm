-- Atributy odběratele (ADR-266). Definice atributu má klíč, typ a zdroj. Atribut se zdrojem crm plní jen konektor CRM
-- podle mapování, Marketing ho sám nemění (ADR-224 bod 1). Hodnota se váže na záznam CRM, ze kterého pochází, aby
-- zrušení odkazu, sloučení a výmaz odebraly právě hodnoty toho záznamu.
CREATE TABLE audience.attributes (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  type text NOT NULL CHECK (type IN ('string', 'number', 'boolean', 'date', 'datetime', 'string_list')),
  source text NOT NULL CHECK (source IN ('crm')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key)
);
SELECT platform.enable_tenant_isolation('audience.attributes');

-- Hodnota atributu z jednoho záznamu CRM. U odběratele propojeného s kontaktem i leadem platí hodnota z kontaktu.
CREATE TABLE audience.subscriber_attributes (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  subscriber_id uuid NOT NULL,
  attribute_id uuid NOT NULL,
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  crm_id uuid NOT NULL,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subscriber_id, attribute_id, crm_type),
  -- Smazání nepotvrzeného odběratele (ADR-231 bod 3) smaže i jeho hodnoty.
  FOREIGN KEY (tenant_id, subscriber_id) REFERENCES audience.subscribers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, attribute_id) REFERENCES audience.attributes (tenant_id, id)
);
CREATE INDEX subscriber_attributes_crm ON audience.subscriber_attributes (tenant_id, crm_type, crm_id);
CREATE INDEX subscriber_attributes_attribute ON audience.subscriber_attributes (tenant_id, attribute_id);
SELECT platform.enable_tenant_isolation('audience.subscriber_attributes');

-- Původ zámku výmazu: žádost z CRM, nebo žádost v Marketingu o odběratele bez vazby na CRM (ADR-269).
ALTER TABLE audience.erasure_locks ADD COLUMN origin text NOT NULL DEFAULT 'crm' CHECK (origin IN ('crm', 'marketing'));
