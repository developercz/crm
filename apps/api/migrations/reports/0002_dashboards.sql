-- Uložené dashboardy (ADR-190). Dashboard nese jen rozložení komponent nad uloženými reporty a výchozí filtr dashboardu
-- s id týmu, uživatele, subjektu nebo záznamu, nikdy jméno ani jiný osobní údaj, proto modul fázi výmazu dál nemá.
-- Komponenty jsou pole v jsonb, protože se mění vždy celé rozložení s jednou verzí a If-Match. Odkaz na report hlídá API
-- při uložení a report se nemaže, jen archivuje, takže komponenta archivovaného reportu se zobrazí jako nedostupná.
CREATE TABLE reports.dashboards (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  name_translations jsonb NOT NULL DEFAULT '{}',
  description text CHECK (description IS NULL OR length(description) <= 500),
  visibility text NOT NULL CHECK (visibility IN ('private', 'team', 'company')),
  team_id uuid,
  filter jsonb NOT NULL DEFAULT '{}',
  components jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(components) = 'array' AND jsonb_array_length(components) <= 20),
  created_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((visibility = 'team') = (team_id IS NOT NULL))
);
CREATE INDEX dashboards_private ON reports.dashboards (created_by) WHERE visibility = 'private' AND status = 'active';
CREATE INDEX dashboards_team ON reports.dashboards (team_id) WHERE visibility = 'team' AND status = 'active';
CREATE INDEX dashboards_company ON reports.dashboards (name) WHERE visibility = 'company' AND status = 'active';
