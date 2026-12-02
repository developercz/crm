-- Politiky obchodních pravidel (ADR-62, ADR-74). Jeden řádek pro celou firmu, chybějící klíč má výchozí hodnotu z kontraktu.
CREATE TABLE settings.policies (
  id integer PRIMARY KEY CHECK (id = 1),
  values jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  changed_by uuid,
  changed_at timestamptz
);
INSERT INTO settings.policies (id) VALUES (1);
