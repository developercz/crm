-- Skórování leadů (ADR-310 až ADR-314). Pravidla bodů jsou data tenanta, skóre odběratele je přesná hodnota s časem
-- posledního přepočtu a celé skóre pro segmenty, historie nese jen body a zdroj bez osobních údajů. Výčty, které mohou
-- růst (událost, zdroj, kód), hlídá kontrakt a sdílený balíček @crm/scoring, databáze jen tvar kódu, aby nová hodnota
-- nepotřebovala zrušit kontrolu (migrace jsou jen aditivní).
CREATE SCHEMA IF NOT EXISTS scoring;

CREATE TABLE scoring.rules (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR length(description) <= 500),
  event text NOT NULL CHECK (event ~ '^[a-z][a-z_]{0,39}$'),
  definition jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX rules_event ON scoring.rules (tenant_id, event) WHERE status = 'active';
SELECT platform.enable_tenant_isolation('scoring.rules');

-- Skóre a stav předání odběratele. value je přesná hodnota v čase value_at, score celé skóre, které čtou segmenty.
CREATE TABLE scoring.scores (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  subscriber_id uuid NOT NULL,
  value double precision NOT NULL DEFAULT 0 CHECK (value >= 0),
  score integer NOT NULL DEFAULT 0 CHECK (score >= 0),
  value_at timestamptz NOT NULL DEFAULT now(),
  won_at timestamptz,
  handover_state text NOT NULL DEFAULT 'none' CHECK (handover_state IN ('none', 'pending', 'done', 'blocked', 'failed')),
  handover_code text CHECK (handover_code IS NULL OR handover_code ~ '^[a-z][a-z0-9_]{0,59}$'),
  handover_seq integer NOT NULL DEFAULT 0,
  crm_type text CHECK (crm_type IS NULL OR crm_type IN ('contact', 'lead')),
  crm_id uuid,
  handover_requested_at timestamptz,
  handover_completed_at timestamptz,
  blocked_at timestamptz,
  crm_synced_score integer,
  crm_sync_pending boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subscriber_id),
  CHECK ((crm_type IS NULL) = (crm_id IS NULL))
);
CREATE INDEX scores_decay ON scoring.scores (tenant_id, value_at) WHERE value > 0;
CREATE INDEX scores_handover ON scoring.scores (tenant_id, handover_state, blocked_at);
SELECT platform.enable_tenant_isolation('scoring.scores');

-- Historie bodů. source_ref je klíč idempotence zdroje (id události měření, id běhu a kroku, id události CRM), takže
-- opakované zpracování body nepřičte podruhé. Neobsahuje zprávu, odkaz, adresu ani obsah.
CREATE TABLE scoring.history (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subscriber_id uuid NOT NULL,
  source text NOT NULL CHECK (source ~ '^[a-z][a-z_]{0,39}$'),
  rule_id uuid,
  sequence_id uuid,
  points integer NOT NULL,
  capped boolean NOT NULL DEFAULT false,
  source_ref text CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX history_source_ref ON scoring.history (tenant_id, source, source_ref, coalesce(rule_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE source_ref IS NOT NULL;
CREATE INDEX history_subscriber ON scoring.history (tenant_id, subscriber_id, occurred_at DESC);
CREATE INDEX history_rule_cap ON scoring.history (tenant_id, rule_id, subscriber_id, occurred_at) WHERE rule_id IS NOT NULL;
CREATE INDEX history_retention ON scoring.history (tenant_id, occurred_at);
SELECT platform.enable_tenant_isolation('scoring.history');

-- Přepočet skóre z historie (ADR-311). Naráz běží nejvýš jeden, stránky zpracuje outbox po id odběratele.
CREATE TABLE scoring.recalculations (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  requested_by text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  subscribers integer NOT NULL DEFAULT 0,
  changed integer NOT NULL DEFAULT 0,
  handovers integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE UNIQUE INDEX recalculations_running ON scoring.recalculations (tenant_id) WHERE status = 'running';
CREATE INDEX recalculations_requested ON scoring.recalculations (tenant_id, requested_at DESC);
SELECT platform.enable_tenant_isolation('scoring.recalculations');
