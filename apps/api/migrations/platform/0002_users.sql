-- Uživatelé CRM z posledního přihlášení (ADR-90). Role přidává jen Terraform v Keycloaku,
-- CRM si pamatuje poslední známý stav kvůli řešitelům a upozornění na citlivý přístup.
CREATE TABLE platform.users (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  email text,
  roles text[] NOT NULL,
  sensitive_permissions text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_roles ON platform.users USING gin (roles);
