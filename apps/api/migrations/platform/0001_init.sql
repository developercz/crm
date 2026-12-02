-- Platforma: outbox, inbox, idempotence, audit a oprávnění rolí (ADR-36, ADR-56, ADR-61).

CREATE TABLE platform.outbox (
  event_id uuid PRIMARY KEY,
  type text NOT NULL,
  version integer NOT NULL,
  producer text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL,
  occurred_at timestamptz NOT NULL,
  correlation_id text NOT NULL,
  causation_id uuid,
  actor jsonb NOT NULL,
  data jsonb NOT NULL,
  published_at timestamptz,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX outbox_unpublished ON platform.outbox (occurred_at) WHERE published_at IS NULL;
CREATE INDEX outbox_published ON platform.outbox (published_at) WHERE published_at IS NOT NULL;

-- Stav zpracování události každým odběratelem. status processed, failed nebo dead.
CREATE TABLE platform.inbox (
  handler text NOT NULL,
  event_id uuid NOT NULL,
  status text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  processed_at timestamptz,
  PRIMARY KEY (handler, event_id)
);
CREATE INDEX inbox_dead ON platform.inbox (handler) WHERE status = 'dead';

CREATE TABLE platform.idempotency_keys (
  user_id uuid NOT NULL,
  operation_id text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  status_code integer,
  response_body jsonb,
  response_headers jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, operation_id, key)
);
CREATE INDEX idempotency_created ON platform.idempotency_keys (created_at);

-- Audit nese jen názvy změněných polí, ne hodnoty.
CREATE TABLE platform.audit_events (
  id bigserial PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL,
  actor_id uuid,
  action text NOT NULL,
  outcome text NOT NULL DEFAULT 'success',
  entity_type text NOT NULL,
  entity_id text,
  changed_fields text[] NOT NULL DEFAULT '{}',
  reason text,
  correlation_id text
);
CREATE INDEX audit_entity ON platform.audit_events (entity_type, entity_id, occurred_at DESC);
CREATE INDEX audit_actor ON platform.audit_events (actor_id, occurred_at DESC);

-- Přiřazení oprávnění rolím. Chybějící řádek znamená výchozí přiřazení z katalogu v kontraktu.
CREATE TABLE platform.role_permissions (
  role text PRIMARY KEY,
  permissions text[] NOT NULL,
  version integer NOT NULL DEFAULT 1,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);
