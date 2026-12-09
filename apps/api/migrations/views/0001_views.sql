-- Uložené pohledy seznamů (ADR-121). Filtry jsou parametry seznamu bez volného textu, pohled nenese osobní údaje.
CREATE SCHEMA IF NOT EXISTS views;

CREATE TABLE views.views (
  id uuid PRIMARY KEY,
  entity_type text NOT NULL CHECK (entity_type IN ('account', 'contact', 'lead', 'deal')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  name_translations jsonb NOT NULL DEFAULT '{}',
  visibility text NOT NULL CHECK (visibility IN ('private', 'team')),
  team_id uuid,
  filters jsonb NOT NULL DEFAULT '{}',
  columns jsonb NOT NULL DEFAULT '[]',
  created_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((visibility = 'team') = (team_id IS NOT NULL))
);
CREATE INDEX views_private ON views.views (created_by, entity_type) WHERE visibility = 'private' AND status = 'active';
CREATE INDEX views_team ON views.views (team_id, entity_type) WHERE visibility = 'team' AND status = 'active';
