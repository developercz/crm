-- Modul import (ADR-143): mapování zdrojů, běhy, problémy běhů a plánované záznamy zkušebního běhu.
-- Hodnoty polí ze zdroje se v modulu neukládají. Problémy a plánované záznamy nesou id záznamu ve zdroji, které může
-- identifikovat osobu, proto má modul fázi výmazu (ADR-107).
CREATE SCHEMA IF NOT EXISTS import;

-- Celé mapování zdroje jako dokument s verzí. Běh si zachytí kopii při založení.
CREATE TABLE import.mappings (
  source text PRIMARY KEY CHECK (source ~ '^[a-z][a-z0-9_]{0,49}$'),
  version integer NOT NULL CHECK (version >= 1),
  document jsonb NOT NULL,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE import.runs (
  id uuid PRIMARY KEY,
  source text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_]{0,49}$'),
  mode text NOT NULL CHECK (mode IN ('dry_run', 'live')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'stopped', 'failed', 'cancelled')),
  stop_reason text CHECK (stop_reason IS NULL OR length(stop_reason) <= 100),
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 100),
  scope jsonb NOT NULL,
  mapping jsonb NOT NULL,
  mapping_version integer NOT NULL CHECK (mapping_version >= 0),
  dry_run_id uuid REFERENCES import.runs (id),
  source_account_id text CHECK (source_account_id IS NULL OR length(source_account_id) <= 100),
  default_owner_id uuid,
  default_phone_prefix text NOT NULL CHECK (default_phone_prefix ~ '^\+[1-9][0-9]{0,3}$'),
  -- Druh záznamů, který se právě převádí, a kurzor stránky zdroje. Kurzor je token zdroje bez osobních údajů.
  current_object text,
  cursor text CHECK (cursor IS NULL OR length(cursor) <= 2000),
  counts jsonb NOT NULL,
  issue_count integer NOT NULL DEFAULT 0,
  -- Po sobě jdoucí průchody pracovníka, které skončily přechodnou chybou zdroje. Po limitu běh selže.
  failures integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  CHECK (mode = 'dry_run' OR dry_run_id IS NOT NULL)
);
-- Najednou smí čekat nebo běžet jen jeden běh, ostrý běh tedy nejvýš jeden v celé aplikaci (zadání C6).
CREATE UNIQUE INDEX runs_one_active ON import.runs ((true)) WHERE status IN ('queued', 'running');
CREATE INDEX runs_list ON import.runs (created_at DESC, id DESC);

-- Problémy běhu jen s klíčem textu, polem a id ve zdroji, nikdy s hodnotou pole (ADR-143).
CREATE TABLE import.run_issues (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES import.runs (id),
  severity text NOT NULL CHECK (severity IN ('error', 'warning')),
  object text NOT NULL CHECK (length(object) <= 50),
  source_object text CHECK (source_object IS NULL OR length(source_object) <= 100),
  source_id text CHECK (source_id IS NULL OR length(source_id) <= 200),
  field text CHECK (field IS NULL OR length(field) <= 100),
  code text NOT NULL CHECK (length(code) <= 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_issues_run ON import.run_issues (run_id, id);
CREATE INDEX run_issues_source ON import.run_issues (source_object, source_id) WHERE source_id IS NOT NULL;

-- Záznamy, které by zkušební běh založil. Zkušební běh každou stránku vrací zpět, takže vazba na záznam z dřívější stránky
-- se ověří podle tohoto seznamu. Po skončení běhu se seznam smaže.
CREATE TABLE import.run_planned (
  run_id uuid NOT NULL REFERENCES import.runs (id),
  source_object text NOT NULL CHECK (length(source_object) <= 100),
  source_id text NOT NULL CHECK (length(source_id) <= 200),
  PRIMARY KEY (run_id, source_object, source_id)
);
