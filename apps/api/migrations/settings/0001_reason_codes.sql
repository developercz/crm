-- Číselníky důvodů (ADR-47). Kód je neměnný, položka se jen deaktivuje.
CREATE SCHEMA IF NOT EXISTS settings;

CREATE TABLE settings.reason_codes (
  list text NOT NULL CHECK (list IN ('lead_disqualification', 'deal_loss')),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{1,49}$'),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  label_translations jsonb NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  "order" integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (list, code)
);

-- Výchozí položky podle ADR-47.
INSERT INTO settings.reason_codes (list, code, label, "order") VALUES
  ('lead_disqualification', 'lost', 'Ztracen', 10),
  ('lead_disqualification', 'cannot_contact', 'Nelze kontaktovat', 20),
  ('lead_disqualification', 'no_longer_interested', 'Už nemá zájem', 30),
  ('lead_disqualification', 'cancelled', 'Zrušeno', 40),
  ('deal_loss', 'cancelled', 'Zrušeno', 10),
  ('deal_loss', 'out_sold', 'Prohra s konkurencí', 20),
  ('deal_loss', 'price', 'Cena', 30),
  ('deal_loss', 'no_decision', 'Bez rozhodnutí', 40);
