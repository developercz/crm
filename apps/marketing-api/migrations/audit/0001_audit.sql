-- Audit bez osobních údajů a bez těla požadavků. Pro aplikační roli jen pro přidávání (ADR-131, ADR-149).
CREATE SCHEMA IF NOT EXISTS audit;

CREATE TABLE audit.log (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'client', 'system', 'public')),
  actor_id text,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied')),
  changed_fields text[] NOT NULL DEFAULT '{}',
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX audit_created ON audit.log (tenant_id, created_at DESC, id DESC);
SELECT platform.enable_tenant_isolation('audit.log');
