-- Politiky tenanta a povolené původy formulářů (CLAUDE.md, ADR-231).
CREATE SCHEMA IF NOT EXISTS settings;

CREATE TABLE settings.policy_state (
  tenant_id uuid PRIMARY KEY REFERENCES tenants.tenants (id),
  version integer NOT NULL DEFAULT 1,
  changed_by uuid,
  changed_at timestamptz
);
SELECT platform.enable_tenant_isolation('settings.policy_state');

CREATE TABLE settings.policies (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  key text NOT NULL,
  value jsonb NOT NULL,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);
SELECT platform.enable_tenant_isolation('settings.policies');

CREATE TABLE settings.allowed_origins (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  origin text NOT NULL CHECK (origin ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX allowed_origins_active ON settings.allowed_origins (tenant_id, origin) WHERE removed_at IS NULL;
SELECT platform.enable_tenant_isolation('settings.allowed_origins');
