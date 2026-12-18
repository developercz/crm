-- Inbox příchozích událostí z webhooků (ADR-25, ADR-141). Ukládá se jen výtah z povoleného seznamu polí bez osobních údajů (ADR-142).
-- Nejde o inbox odběratelů outboxu (platform.inbox).
CREATE SCHEMA IF NOT EXISTS inbound;

CREATE TABLE inbound.events (
  id uuid PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('docusign', 'graph', 'eshop', 'telephony')),
  operation_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  -- SHA-256 surového těla, hexadecimálně. Rozpoznává opakované doručení.
  body_hash text NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
  sender_event_id text CHECK (length(sender_event_id) <= 128),
  extract jsonb NOT NULL DEFAULT '{}',
  processed_at timestamptz,
  -- Kód výsledku zpracování, nikdy text výjimky (ADR-142).
  result text CHECK (length(result) <= 64)
);
CREATE UNIQUE INDEX inbound_events_body ON inbound.events (source, body_hash);
CREATE UNIQUE INDEX inbound_events_sender ON inbound.events (source, sender_event_id) WHERE sender_event_id IS NOT NULL;
CREATE INDEX inbound_events_cleanup ON inbound.events (processed_at) WHERE processed_at IS NOT NULL;
CREATE INDEX inbound_events_pending ON inbound.events (received_at) WHERE processed_at IS NULL;
