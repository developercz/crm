-- Uložené reporty (ADR-184). Definice je jen popis dotazu nad sémantickou vrstvou bez dat a bez osobních údajů:
-- filtr s hodnotou nad osobním údajem API neuloží, proto modul nemá fázi výmazu (ADR-186).
CREATE SCHEMA IF NOT EXISTS reports;

CREATE TABLE reports.reports (
  id uuid PRIMARY KEY,
  entity text NOT NULL CHECK (entity ~ '^[a-z][a-z0-9_]{0,49}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  name_translations jsonb NOT NULL DEFAULT '{}',
  description text CHECK (description IS NULL OR length(description) <= 500),
  visibility text NOT NULL CHECK (visibility IN ('private', 'team', 'company')),
  team_id uuid,
  definition jsonb NOT NULL,
  created_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((visibility = 'team') = (team_id IS NOT NULL))
);
CREATE INDEX reports_private ON reports.reports (created_by) WHERE visibility = 'private' AND status = 'active';
CREATE INDEX reports_team ON reports.reports (team_id) WHERE visibility = 'team' AND status = 'active';
CREATE INDEX reports_company ON reports.reports (name) WHERE visibility = 'company' AND status = 'active';
