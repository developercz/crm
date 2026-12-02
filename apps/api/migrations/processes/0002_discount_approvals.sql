-- Schvalování slev na více úrovních (ADR-50, ADR-65, ADR-72, ADR-76, ADR-77, ADR-81, ADR-86).
CREATE TABLE processes.discount_rules (
  id uuid PRIMARY KEY,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 5),
  combine text NOT NULL DEFAULT 'any' CHECK (combine IN ('any', 'all')),
  min_discount_percent numeric(5,2) CHECK (min_discount_percent BETWEEN 0 AND 100),
  min_discount_amounts jsonb,
  max_margin_percent numeric(5,2),
  approver jsonb NOT NULL,
  sla_hours integer CHECK (sla_hours IS NULL OR sla_hours >= 1),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Údaje schválení na instanci: snapshot obchodu a pravidla platná při spuštění.
ALTER TABLE processes.instances ADD COLUMN approval_snapshot jsonb;
ALTER TABLE processes.instances ADD COLUMN approval_rules jsonb;
ALTER TABLE processes.instances ADD COLUMN required_level integer;

CREATE TABLE processes.approval_steps (
  process_id uuid NOT NULL REFERENCES processes.instances (id),
  level integer NOT NULL,
  approver_kind text NOT NULL CHECK (approver_kind IN ('manager_level', 'role')),
  manager_level integer,
  approver_role text,
  approver_id uuid,
  assignment_cause text,
  unassigned boolean NOT NULL DEFAULT false,
  triggered_by text[] NOT NULL DEFAULT '{}',
  sla_hours integer,
  assigned_at timestamptz,
  due_at timestamptz,
  decision text NOT NULL DEFAULT 'waiting' CHECK (decision IN ('waiting', 'pending', 'approved', 'rejected')),
  decided_by uuid,
  decided_at timestamptz,
  comment text CHECK (comment IS NULL OR length(comment) <= 2000),
  PRIMARY KEY (process_id, level)
);
