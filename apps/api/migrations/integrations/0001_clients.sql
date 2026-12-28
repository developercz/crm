-- Registr integračních klientů (ADR-214). Identitu a tajemství klienta drží Keycloak, CRM tajemství klienta neukládá.
-- Klient není subjekt výmazu a nenese osobní údaje, název a popis jsou obchodní označení integrace.
CREATE SCHEMA IF NOT EXISTS integrations;

CREATE TABLE integrations.clients (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR length(description) <= 500),
  keycloak_client_id text NOT NULL UNIQUE CHECK (keycloak_client_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  status text NOT NULL CHECK (status IN ('active', 'suspended')),
  permissions text[] NOT NULL DEFAULT '{}',
  data_scope text NOT NULL CHECK (data_scope IN ('own', 'team', 'all')),
  -- Cizí klíč jen do jádra (ADR-35).
  -- Výchozí subjekt stejně jako u záznamů jádra (ADR-176).
  legal_entity_id uuid NOT NULL DEFAULT 'e0000000-0000-4000-8000-000000000001' REFERENCES core.legal_entities (id),
  owner_id uuid NOT NULL,
  quota_per_minute integer CHECK (quota_per_minute IS NULL OR quota_per_minute BETWEEN 1 AND 60000),
  quota_burst integer CHECK (quota_burst IS NULL OR quota_burst BETWEEN 5 AND 10000),
  daily_limit integer CHECK (daily_limit IS NULL OR daily_limit BETWEEN 100 AND 10000000),
  -- sub účtu služby z prvního tokenu. Jiný sub se stejným client_id CRM odmítne (ADR-214).
  service_account_sub uuid,
  last_used_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  changed_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX integrations_clients_owner ON integrations.clients (owner_id);
