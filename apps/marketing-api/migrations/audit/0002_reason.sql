-- Důvod akce v auditu (ADR-298): kód z výčtu operace a volitelná poznámka bez osobních údajů, například u zastavení
-- a obnovení hromadného odesílání. Starší záznamy důvod nemají.
ALTER TABLE audit.log ADD COLUMN reason_code text CHECK (reason_code IS NULL OR reason_code ~ '^[a-z][a-z_]{1,39}$');
ALTER TABLE audit.log ADD COLUMN note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500);
