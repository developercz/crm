-- Šablony e-mailů ze stromu bloků s neměnnými verzemi (ADR-258, ADR-261).
CREATE SCHEMA IF NOT EXISTS templates;

CREATE TABLE templates.templates (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  default_locale text NOT NULL,
  locales text[] NOT NULL,
  current_version integer NOT NULL DEFAULT 1,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('templates.templates');

-- Verze obsahu. Aplikační role je smí číst, přidávat a po lhůtě uchování mazat, nikdy měnit (migrate.ts, IMMUTABLE_ROWS).
CREATE TABLE templates.template_versions (
  tenant_id uuid NOT NULL,
  template_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  content jsonb NOT NULL,
  locales text[] NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, template_id, version),
  FOREIGN KEY (tenant_id, template_id) REFERENCES templates.templates (tenant_id, id)
);
CREATE INDEX template_versions_created ON templates.template_versions (tenant_id, created_at);
SELECT platform.enable_tenant_isolation('templates.template_versions');

-- Připnutí verze kampaní nebo čekajícím testovacím odesláním. Cizí klíč bez kaskády zabrání smazání připnuté verze
-- i chybou úlohy uchování (ADR-261).
CREATE TABLE templates.version_pins (
  tenant_id uuid NOT NULL,
  template_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('campaign', 'test_send')),
  ref_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, template_id, version, kind, ref_id),
  FOREIGN KEY (tenant_id, template_id, version) REFERENCES templates.template_versions (tenant_id, template_id, version) ON DELETE RESTRICT
);
SELECT platform.enable_tenant_isolation('templates.version_pins');

-- Testovací odeslání (ADR-263). Adresa příjemce je ověřená adresa přihlášeného uživatele a po odeslání se vymaže.
CREATE TABLE templates.test_sends (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL,
  version integer NOT NULL,
  locale text NOT NULL,
  requested_by uuid NOT NULL,
  recipient text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'skipped')),
  skip_reason text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX test_sends_user_day ON templates.test_sends (tenant_id, requested_by, created_at);
SELECT platform.enable_tenant_isolation('templates.test_sends');
