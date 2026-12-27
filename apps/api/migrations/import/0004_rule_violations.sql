-- Přehled porušení validačních pravidel ve zkušebním běhu importu (ADR-204). Jen id pravidla, entita a počet záznamů,
-- žádné hodnoty. Nový sloupec s konstantní výchozí hodnotou nepřepisuje tabulku, migrace je aditivní a online.
ALTER TABLE import.runs ADD COLUMN rule_violations jsonb NOT NULL DEFAULT '[]';
