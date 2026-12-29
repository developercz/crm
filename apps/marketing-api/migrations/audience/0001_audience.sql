-- Odběratelé (ADR-224 bod 1). Adresa je příjemce, otisk HMAC klíčem tenanta slouží ke shodě bez čtení adresy
-- a k potlačení po výmazu (ADR-225 bod 3). Kmenové údaje kontaktu vlastní CRM, odběratel nese jen odkaz.
CREATE SCHEMA IF NOT EXISTS audience;

CREATE TABLE audience.subscribers (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  email text,
  email_hash bytea,
  -- Jméno z formuláře u odběratele bez vazby na CRM. U propojeného odběratele vlastní jméno CRM (ADR-224 bod 1).
  first_name text,
  last_name text,
  locale text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'erased')),
  source text NOT NULL CHECK (source IN ('form', 'crm', 'api')),
  crm_contact_id uuid,
  crm_lead_id uuid,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  erased_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'erased') = (email IS NULL)),
  CHECK ((email IS NULL) = (email_hash IS NULL))
);
CREATE UNIQUE INDEX subscribers_email_hash ON audience.subscribers (tenant_id, email_hash) WHERE email_hash IS NOT NULL;
CREATE INDEX subscribers_crm_contact ON audience.subscribers (tenant_id, crm_contact_id) WHERE crm_contact_id IS NOT NULL;
CREATE INDEX subscribers_crm_lead ON audience.subscribers (tenant_id, crm_lead_id) WHERE crm_lead_id IS NOT NULL;
CREATE INDEX subscribers_created ON audience.subscribers (tenant_id, created_at DESC, id DESC);
SELECT platform.enable_tenant_isolation('audience.subscribers');

-- Zámky výmazu z CRM. Zamčenému odběrateli se nic neodešle a nic se mu nepředá (ADR-225 bod 3).
CREATE TABLE audience.erasure_locks (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  subscriber_id uuid NOT NULL,
  request_id uuid NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subscriber_id, request_id)
);
SELECT platform.enable_tenant_isolation('audience.erasure_locks');
