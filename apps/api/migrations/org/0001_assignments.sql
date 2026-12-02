-- Organizace: přiřazení s platností (ADR-58, ADR-70). API přibude s modulem organizace.
CREATE SCHEMA IF NOT EXISTS org;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE org.assignments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  manager_id uuid,
  team_id uuid,
  valid_from date NOT NULL,
  valid_to date,
  reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  -- Intervaly jednoho uživatele se nepřekrývají (ADR-58).
  EXCLUDE USING gist (user_id WITH =, daterange(valid_from, valid_to, '[]') WITH &&)
);
CREATE INDEX assignments_team ON org.assignments (team_id);
