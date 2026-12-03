-- Úkoly. Úkoly ze systému mají source_ref, aby vznikly jen jednou (ADR-84).
CREATE SCHEMA IF NOT EXISTS tasks;

CREATE TABLE tasks.tasks (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  assignee_id uuid NOT NULL,
  deal_id uuid,
  account_id uuid,
  lead_id uuid,
  created_by uuid,
  source_ref text UNIQUE,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(deal_id, account_id, lead_id) <= 1)
);
CREATE INDEX tasks_assignee ON tasks.tasks (assignee_id, status, due_at);
CREATE INDEX tasks_list ON tasks.tasks (due_at, id);
