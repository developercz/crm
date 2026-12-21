-- Výsledek denní kontroly deníku výmazů (ADR-148, ADR-159). Jeden řádek na kontrolu, úloha privacy.erasure_journal_check
-- ho přepíše po každém úspěšném běhu a metriky na portu 9000 ho čtou ze všech podů. Nese jen počty a v problems klíče
-- objektů a id žádostí s důvodem, žádné osobní údaje.
CREATE TABLE privacy.journal_checks (
  check_name text PRIMARY KEY CHECK (check_name = 'erasure_journal'),
  checked_at timestamptz NOT NULL,
  completed integer NOT NULL CHECK (completed >= 0),
  missing integer NOT NULL CHECK (missing >= 0),
  legacy_only integer NOT NULL CHECK (legacy_only >= 0),
  invalid integer NOT NULL CHECK (invalid >= 0),
  conflict integer NOT NULL CHECK (conflict >= 0),
  problems jsonb NOT NULL DEFAULT '[]'::jsonb
);
