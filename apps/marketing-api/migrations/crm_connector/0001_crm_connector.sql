-- Konektor CRM: kopie kmenových údajů jen pro čtení, stav rekonciliace a žádosti o výmaz z CRM (ADR-224, ADR-225).
CREATE SCHEMA IF NOT EXISTS crm_connector;

CREATE TABLE crm_connector.records (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead')),
  crm_id uuid NOT NULL,
  record_version integer NOT NULL,
  email text,
  first_name text,
  last_name text,
  owner_id uuid,
  legal_entity_id uuid,
  crm_status text,
  merged_into_id uuid,
  anonymized boolean NOT NULL DEFAULT false,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, crm_type, crm_id)
);
SELECT platform.enable_tenant_isolation('crm_connector.records');

-- Stav rekonciliace kontaktů, leadů a oznámení výmazu (ADR-232, ADR-234).
CREATE TABLE crm_connector.sync_state (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  crm_type text NOT NULL CHECK (crm_type IN ('contact', 'lead', 'erasure_notice')),
  updated_since timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  PRIMARY KEY (tenant_id, crm_type)
);
SELECT platform.enable_tenant_isolation('crm_connector.sync_state');

CREATE TABLE crm_connector.erasure_requests (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  request_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('locked', 'released', 'completed', 'confirmed')),
  records jsonb NOT NULL,
  subscriber_ids uuid[] NOT NULL DEFAULT '{}',
  counts jsonb,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  confirmed_at timestamptz,
  PRIMARY KEY (tenant_id, request_id)
);
SELECT platform.enable_tenant_isolation('crm_connector.erasure_requests');
