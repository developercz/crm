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

CREATE INDEX leads_sort_last_name ON leads.leads (last_name COLLATE "cs-x-icu", id);
-- Prázdné hodnoty jsou na konci v obou směrech, proto má každý směr vlastní index.
CREATE INDEX leads_sort_company_asc ON leads.leads (company_name COLLATE "cs-x-icu" ASC NULLS LAST, id ASC);
CREATE INDEX leads_sort_company_desc ON leads.leads (company_name COLLATE "cs-x-icu" DESC NULLS LAST, id DESC);
CREATE INDEX leads_sort_first_response ON leads.leads (first_response_due_at, id);
CREATE INDEX leads_converted_account ON leads.leads (converted_account_id) WHERE converted_account_id IS NOT NULL;
CREATE INDEX leads_converted_contact ON leads.leads (converted_contact_id) WHERE converted_contact_id IS NOT NULL;
CREATE INDEX leads_merged_into ON leads.leads (merged_into_id) WHERE merged_into_id IS NOT NULL;
