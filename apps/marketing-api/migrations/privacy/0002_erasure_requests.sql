-- Žádosti o výmaz odběratele bez vazby na CRM se schválením druhou osobou (ADR-225 bod 1, ADR-269, ADR-270).
-- Bez osobních údajů: id odběratele, kódy důvodů a id uživatelů. Důvod jako volný text se neukládá.
CREATE TABLE privacy.erasure_requests (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subscriber_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completed', 'rejected', 'withdrawn')),
  reason_code text NOT NULL CHECK (reason_code IN ('subject_request', 'objection', 'unlawful_processing', 'retention_expired')),
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  decided_by text,
  decided_at timestamptz,
  rejection_code text CHECK (rejection_code IN ('identity_not_verified', 'legal_retention', 'duplicate_request')),
  counts jsonb,
  journal_entry_id uuid,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  -- Schvaluje a zamítá jiný uživatel než žadatel, stažení dělá žadatel nebo schvalovatel (ADR-269).
  CHECK (state <> 'completed' OR (decided_by IS NOT NULL AND decided_by <> requested_by AND journal_entry_id IS NOT NULL)),
  CHECK (state <> 'rejected' OR (decided_by IS NOT NULL AND decided_by <> requested_by AND rejection_code IS NOT NULL)),
  CHECK ((state = 'pending') = (decided_at IS NULL))
);
-- Odběratel smí být nejvýš v jedné rozpracované žádosti (obdobně ADR-98).
CREATE UNIQUE INDEX erasure_requests_open ON privacy.erasure_requests (tenant_id, subscriber_id) WHERE state = 'pending';
CREATE UNIQUE INDEX erasure_requests_journal ON privacy.erasure_requests (tenant_id, journal_entry_id) WHERE journal_entry_id IS NOT NULL;
CREATE INDEX erasure_requests_created ON privacy.erasure_requests (tenant_id, requested_at DESC, id DESC);
SELECT platform.enable_tenant_isolation('privacy.erasure_requests');
