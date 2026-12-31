-- Segmenty odběratelů (ADR-282, ADR-284). Podmínka je strom jazyka @crm/conditions nad poli odběratele, které dodávají
-- moduly vlastnící data. Segment je dynamický, kampaň zachytí příjemce snímkem až v okamžiku odeslání (ADR-286).
-- Podmínka nenese hodnotu osobního údaje, jen dotaz na prázdnou nebo vyplněnou hodnotu (ADR-282).
CREATE SCHEMA IF NOT EXISTS segments;

CREATE TABLE segments.segments (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR length(description) <= 1000),
  condition jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX segments_updated ON segments.segments (tenant_id, updated_at DESC, id);
SELECT platform.enable_tenant_isolation('segments.segments');
