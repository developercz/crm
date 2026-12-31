-- Kampaně (ADR-285 až ADR-287). Kampaň má připnutou verzi šablony (ADR-261), segment, účel souhlasu a čas odeslání
-- plánovaný v pásmu tenanta. Snímek příjemců vznikne v okamžiku odeslání a nese jen id odběratele, ne adresu ani obsah.
CREATE SCHEMA IF NOT EXISTS campaigns;

CREATE TABLE campaigns.campaigns (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed')),
  template_id uuid NOT NULL,
  template_version integer NOT NULL CHECK (template_version >= 1),
  segment_id uuid NOT NULL,
  purpose_key text NOT NULL CHECK (purpose_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  -- Okamžik odeslání v UTC, zadaný místní čas a pásmo tenanta v okamžiku plánování.
  scheduled_at timestamptz,
  scheduled_local text CHECK (scheduled_local IS NULL OR scheduled_local ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$'),
  time_zone text,
  snapshot_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  failure_code text CHECK (failure_code IS NULL OR failure_code IN ('segment_invalid', 'segment_archived', 'template_invalid', 'purpose_invalid', 'sender_identity_missing', 'sender_not_configured', 'too_many_recipients')),
  -- Odběratelé segmentu vynechaní při snímku, jen počty (ADR-287).
  excluded_no_consent integer NOT NULL DEFAULT 0,
  excluded_suppressed integer NOT NULL DEFAULT 0,
  excluded_locked integer NOT NULL DEFAULT 0,
  -- Pokusy o snímek po vypršení času dotazu (segment_statement_timeout_ms).
  snapshot_attempts integer NOT NULL DEFAULT 0,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL),
  CHECK ((status = 'failed') = (failure_code IS NOT NULL))
);
CREATE INDEX campaigns_due ON campaigns.campaigns (tenant_id, scheduled_at) WHERE status = 'scheduled';
CREATE INDEX campaigns_updated ON campaigns.campaigns (tenant_id, updated_at DESC, id);
SELECT platform.enable_tenant_isolation('campaigns.campaigns');

-- Příjemce ze snímku. Id příjemce je idempotentní id zprávy u poskytovatele. Adresa, jméno ani obsah se neukládají.
CREATE TABLE campaigns.recipients (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  subscriber_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'skipped', 'failed', 'cancelled')),
  skip_reason text CHECK (skip_reason IS NULL OR skip_reason IN ('no_consent', 'suppressed', 'locked', 'erased')),
  failure_code text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, campaign_id, subscriber_id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaigns.campaigns (tenant_id, id),
  CHECK ((status = 'skipped') = (skip_reason IS NOT NULL)),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX recipients_campaign_status ON campaigns.recipients (tenant_id, campaign_id, status);
-- Počítaná pole zapojení pro segmenty (campaigns_received_30d, last_campaign_sent_at).
CREATE INDEX recipients_subscriber_sent ON campaigns.recipients (tenant_id, subscriber_id, sent_at) WHERE status = 'sent';
SELECT platform.enable_tenant_isolation('campaigns.recipients');
