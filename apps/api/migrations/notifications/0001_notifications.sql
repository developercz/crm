-- Upozornění v aplikaci (ADR-122). Nesou jen identifikátory a kódy, text skládá UI.
-- Jedna událost vytvoří pro jednoho příjemce nejvýš jedno upozornění.
CREATE SCHEMA IF NOT EXISTS notifications;

CREATE TABLE notifications.notifications (
  id uuid PRIMARY KEY,
  recipient_id uuid NOT NULL,
  kind text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  source_event_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE (source_event_id, recipient_id)
);
CREATE INDEX notifications_recipient ON notifications.notifications (recipient_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread ON notifications.notifications (recipient_id) WHERE read_at IS NULL;
CREATE INDEX notifications_created ON notifications.notifications (created_at);
