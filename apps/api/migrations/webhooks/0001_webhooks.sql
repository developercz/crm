-- Odchozí webhooky (ADR-217 až ADR-219). Odběr patří integračnímu klientovi, doručení nese jen identifikátory a kódy,
-- tělo odpovědi příjemce se neukládá. Tajemství je šifrované klíčem ze správce klíčů (AES-256-GCM, ADR-30).
CREATE SCHEMA IF NOT EXISTS webhooks;

CREATE TABLE webhooks.subscriptions (
  id uuid PRIMARY KEY,
  -- Klient z registru modulu integrations. Cizí klíč mimo jádro nejde (ADR-35), existenci ověřuje modul.
  client_id uuid NOT NULL,
  url text NOT NULL CHECK (length(url) <= 2000 AND url LIKE 'https://%'),
  event_types text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 50),
  status text NOT NULL CHECK (status IN ('active', 'paused', 'suspended', 'archived')),
  suspended_reason text CHECK (suspended_reason IS NULL OR suspended_reason IN ('failing', 'gone')),
  description text CHECK (description IS NULL OR length(description) <= 500),
  -- Šifrované tajemství: id klíče a base64 z IV, šifrového textu a tagu. Předchozí tajemství po rotaci do vypršení.
  secret_key_id text NOT NULL,
  secret_ciphertext text NOT NULL,
  previous_secret_key_id text,
  previous_secret_ciphertext text,
  previous_secret_expires_at timestamptz,
  secret_rotated_at timestamptz,
  failing_since timestamptz,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX webhooks_subscriptions_client ON webhooks.subscriptions (client_id) WHERE status <> 'archived';
CREATE INDEX webhooks_subscriptions_types ON webhooks.subscriptions USING gin (event_types) WHERE status = 'active';

CREATE TABLE webhooks.deliveries (
  id uuid PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES webhooks.subscriptions (id),
  event_id uuid,
  event_type text NOT NULL,
  event_version integer NOT NULL,
  aggregate_type text,
  aggregate_id uuid,
  aggregate_version integer,
  occurred_at timestamptz NOT NULL,
  ping boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('pending', 'retrying', 'succeeded', 'dead', 'skipped', 'closed')),
  skip_reason text CHECK (skip_reason IS NULL OR skip_reason IN ('permission_missing', 'out_of_scope', 'event_not_subscribed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  lease_until timestamptz,
  last_status_code integer,
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$'),
  last_duration_ms integer,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Jedna událost jednomu odběru nejvýš jednou, opakované zpracování odběratele outboxu nic nezdvojí (ADR-135).
  UNIQUE (subscription_id, event_id)
);
CREATE INDEX webhooks_deliveries_due ON webhooks.deliveries (next_attempt_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX webhooks_deliveries_subscription ON webhooks.deliveries (subscription_id, created_at DESC, id DESC);
CREATE INDEX webhooks_deliveries_dead ON webhooks.deliveries (subscription_id) WHERE status = 'dead';

CREATE TABLE webhooks.attempts (
  delivery_id uuid NOT NULL REFERENCES webhooks.deliveries (id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  started_at timestamptz NOT NULL,
  duration_ms integer NOT NULL,
  status_code integer,
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,60}$'),
  outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  PRIMARY KEY (delivery_id, attempt)
);
