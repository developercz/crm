-- Žádosti o změnu citlivých oprávnění rolí se schválením druhou osobou (ADR-78, ADR-90).
CREATE SCHEMA IF NOT EXISTS access;

CREATE TABLE access.role_permission_changes (
  id uuid PRIMARY KEY,
  role text NOT NULL,
  added text[] NOT NULL,
  removed text[] NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'withdrawn')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_comment text,
  version integer NOT NULL DEFAULT 1
);
-- Na roli smí běžet jen jedna čekající žádost.
CREATE UNIQUE INDEX role_changes_one_pending ON access.role_permission_changes (role) WHERE status = 'pending';
