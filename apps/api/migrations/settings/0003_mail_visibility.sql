-- Náhled metadat e-mailů podřízených (ADR-42). Výchozí stav vypnuto, nastavení týmu má přednost před firmou.
CREATE TABLE settings.mail_visibility (
  scope_type text NOT NULL CHECK (scope_type IN ('company', 'team')),
  scope_key uuid NOT NULL,
  scope_id uuid,
  manager_metadata_visible boolean NOT NULL,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (scope_type, scope_key),
  CHECK ((scope_type = 'company') = (scope_id IS NULL))
);
