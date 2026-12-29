-- Synchronizace integrací (ADR-234) a preferovaný jazyk komunikace kontaktu (ADR-238).
-- Index podle času změny a id pro seznam s updated_since a řazením updated_at. Tabulka před pilotem nemá provozní data,
-- index se staví v transakci migrace stejně jako indexy seznamů v 0003. Nad naplněnou tabulkou by šel přes ADR-210.
-- Nulovatelný sloupec bez výchozí hodnoty, migrace je aditivní a online.
ALTER TABLE core.contacts ADD COLUMN preferred_locale text CHECK (preferred_locale IS NULL OR preferred_locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$');
CREATE INDEX contacts_sort_updated ON core.contacts (updated_at, id);
