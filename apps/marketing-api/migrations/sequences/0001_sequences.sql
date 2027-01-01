-- Automatické řady (ADR-300 až ADR-305). Řada má koncept a neměnné publikované verze, běh odběratele drží verzi, ve které
-- začal. Běhy jsou zároveň fronta plánovače kroků: splatné kroky vybírá materializovaná CTE se SKIP LOCKED nad indexem
-- due_at, takže plánovač nikdy neprochází všechny běhy. Běh ani historie kroků nenesou adresu ani obsah zpráv.
CREATE SCHEMA IF NOT EXISTS sequences;

CREATE TABLE sequences.sequences (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR length(description) <= 500),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  -- Koncept definice podle schématu SequenceDefinition, ověřený statickou kontrolou při každém uložení.
  draft jsonb NOT NULL,
  published_version integer CHECK (published_version IS NULL OR published_version >= 1),
  paused_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  CHECK (status <> 'draft' OR published_version IS NULL),
  CHECK (status NOT IN ('active', 'paused') OR published_version IS NOT NULL),
  CHECK ((status = 'paused') = (paused_at IS NOT NULL))
);
CREATE INDEX sequences_updated ON sequences.sequences (tenant_id, updated_at DESC, id);
SELECT platform.enable_tenant_isolation('sequences.sequences');

-- Publikovaná verze je neměnná (aplikační role ji smí jen číst a přidávat). Verze šablon kroků e-mailu jsou v definici
-- připnuté a zároveň připnuté v modulu šablon, takže je uchování nesmaže (ADR-261, ADR-301).
CREATE TABLE sequences.versions (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  sequence_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  -- Id verze je odkaz připnutí šablon v modulu šablon.
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  definition jsonb NOT NULL,
  purpose_key text NOT NULL CHECK (purpose_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  trigger_type text NOT NULL CHECK (trigger_type IN ('segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity', 'manual')),
  published_by text,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sequence_id, version),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, sequence_id) REFERENCES sequences.sequences (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('sequences.versions');

-- Běh odběratele v řadě. step_id je aktuální krok, step_state jeho stav a due_at čas, kdy ho plánovač zpracuje. Běh,
-- který čeká na výsledek zprávy v bráně odesílání nebo na událost bez lhůty, due_at nemá.
CREATE TABLE sequences.runs (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  sequence_id uuid NOT NULL,
  version integer NOT NULL,
  subscriber_id uuid NOT NULL,
  -- Účel souhlasu verze, aby odvolání souhlasu našlo běhy bez čtení definic.
  purpose_key text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity', 'manual')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'stopped')),
  step_id text,
  step_state text CHECK (step_state IS NULL OR step_state IN ('ready', 'waiting_time', 'waiting_event', 'waiting_delivery', 'crm_pending')),
  step_started_at timestamptz,
  due_at timestamptz,
  -- Splatnost odložená pozastavením řady, obnovení ji vrátí do due_at (ADR-304).
  paused_due_at timestamptz,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  steps_executed integer NOT NULL DEFAULT 0,
  exit_reason text CHECK (exit_reason IS NULL OR exit_reason IN ('completed', 'goal_met', 'wait_timeout', 'unsubscribed', 'consent_withdrawn', 'no_consent', 'suppressed', 'erased', 'locked', 'handed_over', 'replied', 'lead_status', 'manual', 'sequence_archived')),
  entered_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version_lock integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, sequence_id, version) REFERENCES sequences.versions (tenant_id, sequence_id, version),
  CHECK ((status = 'active') = (finished_at IS NULL)),
  CHECK ((status = 'active') = (exit_reason IS NULL)),
  CHECK (status = 'active' OR (due_at IS NULL AND paused_due_at IS NULL AND lease_until IS NULL AND step_state IS NULL)),
  CHECK (status <> 'active' OR step_state IS NOT NULL)
);
-- Fronta plánovače kroků: jen aktivní běhy se splatností.
CREATE INDEX runs_due ON sequences.runs (tenant_id, due_at) WHERE status = 'active' AND due_at IS NOT NULL;
-- Odběratel má v řadě nejvýš jeden aktivní běh.
CREATE UNIQUE INDEX runs_one_active ON sequences.runs (tenant_id, sequence_id, subscriber_id) WHERE status = 'active';
-- Zastavení a události podle odběratele, běhy na detailu odběratele a kontrola opakovaného vstupu.
CREATE INDEX runs_subscriber ON sequences.runs (tenant_id, subscriber_id, entered_at DESC);
-- Počty historie, pozastavení a archivace po řadách.
CREATE INDEX runs_sequence ON sequences.runs (tenant_id, sequence_id, status, version);
SELECT platform.enable_tenant_isolation('sequences.runs');

-- Historie kroků jen pro přidávání. Výsledek e-mailu má dva řádky (queued a potom sent nebo skipped).
CREATE TABLE sequences.run_steps (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('queued', 'sent', 'skipped', 'failed', 'done', 'then', 'else', 'event', 'timeout')),
  sequence_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email', 'wait', 'wait_event', 'branch', 'crm_task', 'crm_activity', 'exit')),
  detail_code text CHECK (detail_code IS NULL OR detail_code ~ '^[a-z][a-z0-9_]{0,59}$'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id, step_id, outcome),
  FOREIGN KEY (tenant_id, run_id) REFERENCES sequences.runs (tenant_id, id)
);
CREATE INDEX run_steps_sequence ON sequences.run_steps (tenant_id, sequence_id, version, step_id);
SELECT platform.enable_tenant_isolation('sequences.run_steps');

-- Členové segmentu spouštěče při posledním vyhodnocení. Nový člen vstoupí do řady, člen, který segment opustí, se
-- smaže, takže při opětovném vstupu do segmentu se zařadí znovu podle reentry (ADR-302).
CREATE TABLE sequences.segment_members (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  sequence_id uuid NOT NULL,
  subscriber_id uuid NOT NULL,
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, sequence_id, subscriber_id),
  FOREIGN KEY (tenant_id, sequence_id) REFERENCES sequences.sequences (tenant_id, id)
);
CREATE INDEX segment_members_seen ON sequences.segment_members (tenant_id, sequence_id, seen_at);
SELECT platform.enable_tenant_isolation('sequences.segment_members');

CREATE TABLE sequences.segment_checks (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  sequence_id uuid NOT NULL,
  segment_id uuid NOT NULL,
  checked_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, sequence_id),
  FOREIGN KEY (tenant_id, sequence_id) REFERENCES sequences.sequences (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('sequences.segment_checks');
