-- Leady (ADR-31, ADR-44, ADR-69). Osobní údaje, modul vlastní subjekt lead a je v poslední fázi výmazu (ADR-67).
CREATE SCHEMA IF NOT EXISTS leads;

CREATE TABLE leads.leads (
  id uuid PRIMARY KEY,
  first_name text,
  last_name text NOT NULL CHECK (length(last_name) BETWEEN 1 AND 200),
  company_name text,
  email text,
  phone text,
  source text NOT NULL CHECK (source IN ('web', 'eshop', 'manual', 'import', 'referral')),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'qualified', 'disqualified', 'converted')),
  owner_id uuid,
  disqualification_reason_code text,
  disqualification_note text CHECK (disqualification_note IS NULL OR length(disqualification_note) <= 500),
  first_response_due_at timestamptz NOT NULL,
  merged_into_id uuid REFERENCES leads.leads (id),
  anonymized_at timestamptz,
  erasure_pending boolean NOT NULL DEFAULT false,
  converted_account_id uuid,
  converted_contact_id uuid,
  converted_deal_id uuid,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'disqualified' OR disqualification_reason_code IS NOT NULL),
  CHECK (status <> 'qualified' OR owner_id IS NOT NULL)
);
CREATE INDEX leads_owner ON leads.leads (owner_id);
CREATE INDEX leads_list ON leads.leads (created_at DESC, id DESC);
CREATE INDEX leads_status ON leads.leads (status);
