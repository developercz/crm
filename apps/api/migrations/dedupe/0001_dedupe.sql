-- Deduplikace a vazby záznamů (ADR-68, ADR-79, ADR-82). incoming obsahuje osobní údaje, modul je v první fázi výmazu (ADR-83).
CREATE SCHEMA IF NOT EXISTS dedupe;

CREATE TABLE dedupe.candidates (
  id bigserial PRIMARY KEY,
  entity_type text NOT NULL CHECK (entity_type IN ('account', 'contact', 'lead')),
  incoming jsonb NOT NULL DEFAULT '{}',
  record_id uuid,
  candidate_id uuid NOT NULL,
  score numeric(3,2) NOT NULL CHECK (score BETWEEN 0 AND 1),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
  resolution jsonb,
  decided_by uuid,
  decided_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, record_id, candidate_id)
);
CREATE INDEX candidates_open ON dedupe.candidates (status, id);

-- Dvojice je seřazená, aby stejná vazba nevznikla dvakrát v opačném pořadí.
CREATE TABLE dedupe.record_links (
  id uuid PRIMARY KEY,
  entity_type text NOT NULL CHECK (entity_type IN ('account', 'contact', 'lead')),
  record_a uuid NOT NULL,
  record_b uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('dedupe', 'manual')),
  dedupe_candidate_id bigint REFERENCES dedupe.candidates (id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  removal_cause text CHECK (removal_cause IN ('manual', 'merged', 'duplicate')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  CHECK (record_a < record_b)
);
CREATE UNIQUE INDEX record_links_active ON dedupe.record_links (entity_type, record_a, record_b) WHERE status = 'active';
CREATE INDEX record_links_a ON dedupe.record_links (record_a);
CREATE INDEX record_links_b ON dedupe.record_links (record_b);
