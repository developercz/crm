-- Týmy (ADR-70). Tým se nemaže, jen archivuje.
CREATE TABLE org.teams (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE org.assignments ADD CONSTRAINT assignments_team_fk FOREIGN KEY (team_id) REFERENCES org.teams (id);
CREATE INDEX assignments_user ON org.assignments (user_id, valid_from);
CREATE INDEX assignments_manager ON org.assignments (manager_id);
