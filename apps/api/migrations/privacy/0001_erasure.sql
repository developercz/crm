-- Žádosti o výmaz osobních údajů (ADR-59, ADR-67, ADR-83, ADR-89, ADR-98). Evidence nese jen identifikátory a kódy, žádný volný text o subjektu.
CREATE SCHEMA IF NOT EXISTS privacy;

CREATE TABLE privacy.erasure_requests (
  id uuid PRIMARY KEY,
  subject_type text NOT NULL CHECK (subject_type IN ('contact', 'lead')),
  subject_id uuid NOT NULL,
  requested_subject_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'withdrawn', 'approved', 'rejected', 'processing', 'completed', 'failed')),
  included_records jsonb NOT NULL,
  reason_code text NOT NULL,
  ticket_ref text,
  due_at timestamptz,
  overdue_notified_at timestamptz,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  decision_comment text CHECK (decision_comment IS NULL OR length(decision_comment) <= 2000),
  completed_at timestamptz,
  withdrawn_by uuid,
  withdrawn_at timestamptz,
  withdrawal jsonb,
  current_phase integer,
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX erasure_requests_list ON privacy.erasure_requests (requested_at DESC, id DESC);
CREATE INDEX erasure_requests_due ON privacy.erasure_requests (due_at) WHERE status = 'requested';

-- Zámek zahrnutých záznamů. Primární klíč zajistí, že záznam je jen v jedné neukončené žádosti (ADR-98).
CREATE TABLE privacy.locked_records (
  record_type text NOT NULL CHECK (record_type IN ('contact', 'lead')),
  record_id uuid NOT NULL,
  request_id uuid NOT NULL REFERENCES privacy.erasure_requests (id),
  PRIMARY KEY (record_type, record_id)
);
CREATE INDEX locked_records_request ON privacy.locked_records (request_id);

-- Průběh po modulech podle registru zachyceného při schválení (ADR-67).
CREATE TABLE privacy.module_runs (
  request_id uuid NOT NULL REFERENCES privacy.erasure_requests (id),
  module_id text NOT NULL,
  phase integer NOT NULL CHECK (phase >= 1),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'processing', 'completed', 'failed')),
  counts jsonb NOT NULL DEFAULT '{}',
  error_code text,
  deadline_at timestamptz,
  finished_at timestamptz,
  run_id uuid,
  PRIMARY KEY (request_id, module_id)
);
CREATE INDEX module_runs_deadline ON privacy.module_runs (deadline_at) WHERE status = 'processing';
