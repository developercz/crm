-- Indexy pro řazení seznamů a filtry kontraktu (ADR-125).
-- Index řazení textu používá kolaci cs-x-icu, kterou volí sortedPage pro výchozí default_locale cs-CZ (ADR-125).
-- Postgres bez ICU je chyba nasazení, migrace proto skončí chybou a index tiše nevynechá.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_collation WHERE collname = 'cs-x-icu') THEN
    RAISE EXCEPTION 'Postgres nemá kolaci cs-x-icu, instance musí být sestavená s podporou ICU (ADR-125)';
  END IF;
END
$$;

CREATE INDEX accounts_sort_name ON core.accounts (name COLLATE "cs-x-icu", id);
-- Filtr q v listAccounts spojuje začátek názvu a přesné IČO přes OR, každá větev potřebuje vlastní index.
CREATE INDEX accounts_ico ON core.accounts (ico) WHERE ico IS NOT NULL;
CREATE INDEX contacts_sort_last_name ON core.contacts (last_name COLLATE "cs-x-icu", id);
-- Sloučené kontakty v rozsahu výmazu (ADR-83).
CREATE INDEX contacts_merged_into ON core.contacts (merged_into_id) WHERE merged_into_id IS NOT NULL;
