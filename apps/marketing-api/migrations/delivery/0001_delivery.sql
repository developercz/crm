-- Doručení: potlačovací seznam, zprávy, denní čítač potvrzení a blokace odesílání po obnově (ADR-226, ADR-243).
CREATE SCHEMA IF NOT EXISTS delivery;

-- Adresa jen jako klíčovaný otisk HMAC, aby potlačení přežilo výmaz odběratele (ADR-225 bod 3).
CREATE TABLE delivery.suppressions (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  email_hash bytea NOT NULL,
  reason text NOT NULL CHECK (reason IN ('manual', 'hard_bounce', 'soft_bounce', 'complaint', 'erasure')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX suppressions_active ON delivery.suppressions (tenant_id, email_hash) WHERE removed_at IS NULL;
CREATE INDEX suppressions_created ON delivery.suppressions (tenant_id, created_at DESC, id DESC);
SELECT platform.enable_tenant_isolation('delivery.suppressions');

-- Odeslané a čekající zprávy. Id zprávy je idempotentní klíč u poskytovatele. Obsah ani adresa se neukládají.
CREATE TABLE delivery.messages (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('doi_confirmation')),
  stream text NOT NULL CHECK (stream IN ('transactional', 'bulk')),
  subscriber_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'skipped', 'delivered', 'bounced', 'complained')),
  skip_reason text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX messages_provider ON delivery.messages (tenant_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
SELECT platform.enable_tenant_isolation('delivery.messages');

-- Potvrzovací zprávy na adresu za den (ADR-231 bod 4). Den podle času tenanta.
CREATE TABLE delivery.doi_daily (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  email_hash bytea NOT NULL,
  day date NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, email_hash, day)
);
SELECT platform.enable_tenant_isolation('delivery.doi_daily');

-- Dočasné odrazy za 30 dní pro potlačení po soft_bounce_suppress_after (ADR-226 bod 5).
CREATE TABLE delivery.soft_bounces (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  email_hash bytea NOT NULL,
  occurred_at timestamptz NOT NULL,
  provider_event_id text NOT NULL,
  PRIMARY KEY (tenant_id, provider_event_id)
);
CREATE INDEX soft_bounces_hash ON delivery.soft_bounces (tenant_id, email_hash, occurred_at);
SELECT platform.enable_tenant_isolation('delivery.soft_bounces');

-- Blokace odesílání. Po obnově ze zálohy zůstává blocked_restore, dokud nástroj neprehraje deníky (ADR-243).
CREATE TABLE delivery.sending_gate (
  tenant_id uuid PRIMARY KEY REFERENCES tenants.tenants (id),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'blocked_restore')),
  restore_point timestamptz,
  changed_at timestamptz NOT NULL DEFAULT now()
);
SELECT platform.enable_tenant_isolation('delivery.sending_gate');
