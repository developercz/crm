-- Indexy pro řazení seznamu a filtry (ADR-125).
-- Index řazení textu používá kolaci cs-x-icu, kterou volí sortedPage pro výchozí default_locale cs-CZ (ADR-125).
-- Postgres bez ICU je chyba nasazení, migrace proto skončí chybou a index tiše nevynechá.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_collation WHERE collname = 'cs-x-icu') THEN
    RAISE EXCEPTION 'Postgres nemá kolaci cs-x-icu, instance musí být sestavená s podporou ICU (ADR-125)';
  END IF;
END
$$;

CREATE INDEX deals_sort_name ON deals.deals (name COLLATE "cs-x-icu", id);
-- Částka se řadí číselně bez ohledu na měnu (ADR-77).
CREATE INDEX deals_sort_amount ON deals.deals (amount, id);
CREATE INDEX deals_sort_close_asc ON deals.deals (expected_close_date ASC NULLS LAST, id ASC);
CREATE INDEX deals_sort_close_desc ON deals.deals (expected_close_date DESC NULLS LAST, id DESC);
CREATE INDEX deals_pipeline ON deals.deals (pipeline_id);
CREATE INDEX deals_primary_contact ON deals.deals (primary_contact_id) WHERE primary_contact_id IS NOT NULL;
