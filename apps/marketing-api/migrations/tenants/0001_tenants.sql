-- Registr tenantů (ADR-229, ADR-241). Tenant se určuje z registru, ne z realmu. Tabulky registru mají RLS jen zapnutou
-- bez FORCE, aby funkce SECURITY DEFINER vlastníka schémat mohly tenanta najít dřív, než je v transakci nastavený.
-- Aplikační role vidí jen řádek svého tenanta.
CREATE SCHEMA IF NOT EXISTS tenants;

CREATE TABLE tenants.tenants (
  id uuid PRIMARY KEY,
  key text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9-]{1,39}$'),
  name text NOT NULL,
  default_locale text NOT NULL DEFAULT 'cs-CZ',
  time_zone text NOT NULL DEFAULT 'Europe/Prague',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tenants.tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants.tenants USING (id = platform.current_tenant()) WITH CHECK (id = platform.current_tenant());

-- Vydavatel tokenu (realm) a volitelná organizace Keycloaku přiřazené tenantovi (ADR-223 bod 3).
CREATE TABLE tenants.identities (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  issuer text NOT NULL,
  organization text NOT NULL DEFAULT '',
  PRIMARY KEY (issuer, organization)
);
ALTER TABLE tenants.identities ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants.identities USING (tenant_id = platform.current_tenant()) WITH CHECK (tenant_id = platform.current_tenant());

-- Tenant podle vydavatele a organizace z ověřeného tokenu. Jen aktivní tenant.
CREATE FUNCTION tenants.resolve_tenant(p_issuer text, p_organization text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT i.tenant_id FROM tenants.identities i JOIN tenants.tenants t ON t.id = i.tenant_id
    WHERE i.issuer = p_issuer AND i.organization = coalesce(p_organization, '') AND t.status = 'active'
  $$;

-- Aktivní tenanti pro worker, který zpracovává frontu a úlohy po tenantech.
CREATE FUNCTION tenants.active_tenant_ids() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT id FROM tenants.tenants WHERE status = 'active' ORDER BY id $$;

-- Jediný tenant první verze založený migrací (ADR-229 bod 4). Realm se přiřazuje v identities podle prostředí
-- skriptem nebo správcem, protože vydavatel tokenu se v prostředích liší.
INSERT INTO tenants.tenants (id, key, name) VALUES ('7e000000-0000-4000-8000-000000000001', 'default', 'Výchozí tenant');
