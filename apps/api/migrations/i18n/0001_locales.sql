-- Jazykové verze a překlady textů UI (ADR-96, ADR-108). Jazyk se nemaže, jen vypne.
CREATE SCHEMA IF NOT EXISTS i18n;

CREATE TABLE i18n.locales (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  enabled boolean NOT NULL DEFAULT false,
  fallback text CHECK (fallback IS NULL OR fallback ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  messages jsonb NOT NULL DEFAULT '{}',
  messages_version integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Výchozí jazyk firmy podle politiky default_locale (ADR-96).
INSERT INTO i18n.locales (id, code, name, enabled, fallback) VALUES (gen_random_uuid(), 'cs-CZ', 'Čeština', true, NULL);
