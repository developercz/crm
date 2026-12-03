-- Nastavení uživatele (ADR-96). Zatím jen zvolený jazyk, null znamená výchozí jazyk firmy.
CREATE TABLE platform.user_preferences (
  user_id uuid PRIMARY KEY REFERENCES platform.users (id),
  locale text CHECK (locale IS NULL OR locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);
