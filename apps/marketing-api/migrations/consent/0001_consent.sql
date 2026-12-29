-- Účely souhlasu s verzovanými texty, stav souhlasu a neměnné důkazy (ADR-227).
CREATE SCHEMA IF NOT EXISTS consent;

CREATE TABLE consent.purposes (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  type text NOT NULL CHECK (type IN ('marketing', 'tracking')),
  legal_basis text NOT NULL CHECK (legal_basis IN ('consent', 'customer_exemption')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  current_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key),
  -- Měření nikdy nestojí na výjimce pro vlastní zákazníky (ADR-227 bod 5).
  CHECK (NOT (type = 'tracking' AND legal_basis = 'customer_exemption'))
);
SELECT platform.enable_tenant_isolation('consent.purposes');

CREATE TABLE consent.purpose_versions (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  purpose_id uuid NOT NULL,
  version integer NOT NULL,
  texts jsonb NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, purpose_id, version),
  FOREIGN KEY (tenant_id, purpose_id) REFERENCES consent.purposes (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('consent.purpose_versions');

-- Aktuální stav odběratele vůči účelu. Řádek bez záznamu je stav none.
CREATE TABLE consent.states (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  subscriber_id uuid NOT NULL,
  purpose_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('none', 'pending', 'granted', 'withdrawn', 'objected')),
  purpose_version integer,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subscriber_id, purpose_id),
  FOREIGN KEY (tenant_id, purpose_id) REFERENCES consent.purposes (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('consent.states');

-- Neměnný důkaz. Aplikační role smí jen číst a přidávat (ADR-227 bod 2). Bez IP adresy a user agenta (P5).
CREATE TABLE consent.evidence (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subscriber_id uuid NOT NULL,
  purpose_id uuid NOT NULL,
  purpose_key text NOT NULL,
  action text NOT NULL CHECK (action IN ('request', 'grant', 'withdraw', 'unsubscribe', 'object')),
  state_after text NOT NULL CHECK (state_after IN ('none', 'pending', 'granted', 'withdrawn', 'objected')),
  purpose_version integer NOT NULL,
  locale text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('form', 'double_opt_in', 'preference_center', 'one_click', 'admin', 'complaint', 'erasure', 'journal_replay')),
  form_id uuid,
  doi_request_id uuid,
  doi_confirmed_at timestamptz,
  actor_id text,
  journal_entry_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX evidence_subscriber ON consent.evidence (tenant_id, subscriber_id, occurred_at DESC);
SELECT platform.enable_tenant_isolation('consent.evidence');

-- Žádost double opt-in. Token odkazu je podepsaný id žádosti, v databázi se token neukládá (ADR-241).
CREATE TABLE consent.doi_requests (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subscriber_id uuid NOT NULL,
  purpose_ids uuid[] NOT NULL,
  form_id uuid,
  locale text NOT NULL,
  message_id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX doi_requests_subscriber ON consent.doi_requests (tenant_id, subscriber_id);
SELECT platform.enable_tenant_isolation('consent.doi_requests');

-- Položky deníku souhlasů přehrané po obnově ze zálohy. Opakovaný běh nástroje je tak idempotentní (ADR-243).
CREATE TABLE consent.journal_replays (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  entry_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'already_applied', 'missing_subscriber', 'skipped')),
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entry_id)
);
SELECT platform.enable_tenant_isolation('consent.journal_replays');
