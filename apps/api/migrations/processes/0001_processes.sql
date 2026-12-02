-- Procesy obchodu D8 (ADR-49, ADR-54, ADR-63, ADR-76, ADR-97).
CREATE SCHEMA IF NOT EXISTS processes;

-- Definice podprocesu, jedna na typ. Každá změna vytvoří novou verzi, běžící instance zůstávají na své (ADR-54).
CREATE TABLE processes.definitions (
  id uuid PRIMARY KEY,
  type text NOT NULL UNIQUE CHECK (type IN ('presales', 'discount_approval', 'legal_review')),
  name text NOT NULL,
  name_translations jsonb NOT NULL DEFAULT '{}',
  attachable_to text[] NOT NULL,
  stages jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE processes.definition_versions (
  definition_id uuid NOT NULL REFERENCES processes.definitions (id),
  version integer NOT NULL,
  name text NOT NULL,
  attachable_to text[] NOT NULL,
  stages jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (definition_id, version)
);

CREATE TABLE processes.instances (
  id uuid PRIMARY KEY,
  definition_id uuid NOT NULL REFERENCES processes.definitions (id),
  definition_version integer NOT NULL,
  type text NOT NULL,
  parent_type text NOT NULL CHECK (parent_type IN ('lead', 'deal')),
  parent_id uuid NOT NULL,
  transferred_from_lead_id uuid,
  subject_attachment_id uuid,
  policy_snapshot jsonb NOT NULL DEFAULT '{}',
  stage_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'completed', 'approved', 'rejected', 'cancelled', 'invalidated')),
  assignee_id uuid,
  assignee_role text,
  unassigned boolean NOT NULL DEFAULT false,
  requested_by uuid NOT NULL,
  due_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  FOREIGN KEY (definition_id, definition_version) REFERENCES processes.definition_versions (definition_id, version)
);
-- Na objektu smí běžet nejvýš jeden aktivní podproces každého typu.
CREATE UNIQUE INDEX instances_one_active ON processes.instances (parent_type, parent_id, type) WHERE status = 'active';
CREATE INDEX instances_parent ON processes.instances (parent_type, parent_id);
CREATE INDEX instances_assignee ON processes.instances (assignee_id) WHERE status = 'active';
CREATE INDEX instances_role ON processes.instances (assignee_role) WHERE status = 'active';
CREATE INDEX instances_list ON processes.instances (started_at DESC, id DESC);

CREATE TABLE processes.history (
  id bigserial PRIMARY KEY,
  process_id uuid NOT NULL REFERENCES processes.instances (id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  change_type text NOT NULL,
  from_stage_id uuid,
  to_stage_id uuid,
  assignee_id uuid,
  assignment_cause text,
  attachment_id uuid,
  level integer,
  decision text,
  envelope_status text,
  from_parent jsonb,
  comment text CHECK (comment IS NULL OR length(comment) <= 2000)
);
CREATE INDEX history_process ON processes.history (process_id, id);

-- Výchozí definice (ADR-63). Admin je může upravit, vznikne nová verze.
INSERT INTO processes.definitions (id, type, name, attachable_to, stages) VALUES
  ('7d1e0000-0000-4000-8000-000000000001', 'presales', 'Předprodej', '{lead,deal}', '[
    {"id": "7d1e0000-0000-4000-8000-000000000101", "name": "Analýza", "order": 10, "completion": "manual", "can_reject": true, "terminal_outcome": "none", "assignee_role": null, "assignee_user_id": null, "sla_hours": null},
    {"id": "7d1e0000-0000-4000-8000-000000000102", "name": "Dokončeno", "order": 20, "completion": "manual", "can_reject": false, "terminal_outcome": "completed", "assignee_role": null, "assignee_user_id": null, "sla_hours": null}]'),
  ('7d1e0000-0000-4000-8000-000000000002', 'legal_review', 'Právní kontrola', '{deal}', '[
    {"id": "7d1e0000-0000-4000-8000-000000000201", "name": "Posouzení", "order": 10, "completion": "manual", "can_reject": true, "terminal_outcome": "none", "assignee_role": null, "assignee_user_id": null, "sla_hours": null},
    {"id": "7d1e0000-0000-4000-8000-000000000202", "name": "Podpis", "order": 20, "completion": "signature", "can_reject": false, "terminal_outcome": "none", "assignee_role": null, "assignee_user_id": null, "sla_hours": null},
    {"id": "7d1e0000-0000-4000-8000-000000000203", "name": "Dokončeno", "order": 30, "completion": "manual", "can_reject": false, "terminal_outcome": "completed", "assignee_role": null, "assignee_user_id": null, "sla_hours": null}]'),
  ('7d1e0000-0000-4000-8000-000000000003', 'discount_approval', 'Schválení slevy', '{deal}', '[
    {"id": "7d1e0000-0000-4000-8000-000000000301", "name": "Schvalování", "order": 10, "completion": "manual", "can_reject": true, "terminal_outcome": "none", "assignee_role": null, "assignee_user_id": null, "sla_hours": null},
    {"id": "7d1e0000-0000-4000-8000-000000000302", "name": "Schváleno", "order": 20, "completion": "manual", "can_reject": false, "terminal_outcome": "approved", "assignee_role": null, "assignee_user_id": null, "sla_hours": null}]');

INSERT INTO processes.definition_versions (definition_id, version, name, attachable_to, stages)
SELECT id, version, name, attachable_to, stages FROM processes.definitions;
