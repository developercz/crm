-- Jádro: kontakty (ADR-59, ADR-68). Osobní údaje, modul jádra je v poslední fázi výmazu (ADR-67).
CREATE TABLE core.contacts (
  id uuid PRIMARY KEY,
  account_id uuid REFERENCES core.accounts (id),
  first_name text CHECK (first_name IS NULL OR length(first_name) <= 100),
  last_name text NOT NULL CHECK (length(last_name) BETWEEN 1 AND 100),
  email text,
  phone text CHECK (phone IS NULL OR phone ~ '^\+[0-9]{6,15}$'),
  owner_id uuid NOT NULL,
  master_source text NOT NULL DEFAULT 'crm' CHECK (master_source IN ('crm', 'eshop', 'telephony')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  merged_into_id uuid REFERENCES core.contacts (id),
  anonymized_at timestamptz,
  erasure_pending boolean NOT NULL DEFAULT false,
  custom jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_account ON core.contacts (account_id);
CREATE INDEX contacts_owner ON core.contacts (owner_id);
CREATE INDEX contacts_list ON core.contacts (created_at DESC, id DESC);
CREATE INDEX contacts_email ON core.contacts (lower(email));
CREATE INDEX contacts_phone ON core.contacts (phone);
CREATE INDEX contacts_name_search ON core.contacts (lower(last_name) text_pattern_ops);
