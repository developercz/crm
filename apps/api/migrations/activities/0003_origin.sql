-- Původ aktivity převedené modulem import (ADR-143). Sloupce nesou původ pro zobrazení. Jedinečnost systému, objektu
-- a id zdroje drží tabulka klíčů původu, protože jedinečný index partitionované tabulky musí obsahovat occurred_at (ADR-140).
-- source_system importované aktivity zůstává crm. Rozšíření výčtu source_system by vyžadovalo odebrat omezení CHECK,
-- což pravidlo aditivních migrací zakazuje, a původ převodu nese origin stejně jako u ostatních záznamů.
ALTER TABLE activities.activities ADD COLUMN origin_system text;
ALTER TABLE activities.activities ADD COLUMN origin_object text;
ALTER TABLE activities.activities ADD COLUMN origin_id text;

-- Jediné místo zápisu je recordSourceActivity v modulu activities, cizí klíč do aktivit nevzniká stejně jako u klíčů konektorů.
CREATE TABLE activities.origin_keys (
  origin_system text NOT NULL CHECK (origin_system ~ '^[a-z][a-z0-9_]*(:[A-Za-z0-9._-]{1,100})?$'),
  origin_object text NOT NULL CHECK (origin_object ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$'),
  origin_id text NOT NULL CHECK (length(origin_id) BETWEEN 1 AND 200),
  activity_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (origin_system, origin_object, origin_id)
);
