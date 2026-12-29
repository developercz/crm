-- Formuláře přihlášení k odběru pro cizí weby (ADR-231).
CREATE SCHEMA IF NOT EXISTS forms;

CREATE TABLE forms.forms (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  locale text NOT NULL,
  purpose_ids uuid[] NOT NULL,
  fields text[] NOT NULL DEFAULT '{}',
  allowed_origins text[] NOT NULL DEFAULT '{}',
  allow_without_script boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('forms.forms');
