-- Jádro: firmy (ADR-55, ADR-68).
CREATE SCHEMA IF NOT EXISTS core;

CREATE TABLE core.accounts (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  ico char(8) CHECK (ico ~ '^[0-9]{8}$'),
  dic text,
  erp_id text,
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  merged_into_id uuid REFERENCES core.accounts (id),
  custom jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- IČO je jedinečné mezi aktivními firmami, slouží k deduplikaci a spárování s ERP (ADR-55).
CREATE UNIQUE INDEX accounts_ico_active ON core.accounts (ico) WHERE status = 'active' AND ico IS NOT NULL;
CREATE UNIQUE INDEX accounts_erp_id ON core.accounts (erp_id) WHERE erp_id IS NOT NULL AND merged_into_id IS NULL;
CREATE INDEX accounts_owner ON core.accounts (owner_id);
CREATE INDEX accounts_list ON core.accounts (created_at DESC, id DESC);
CREATE INDEX accounts_name_search ON core.accounts (lower(name) text_pattern_ops);
