-- Synchronizace integrací (ADR-234) a preferovaný jazyk komunikace leadu (ADR-238), stejně jako core 0009.
ALTER TABLE leads.leads ADD COLUMN preferred_locale text CHECK (preferred_locale IS NULL OR preferred_locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$');
CREATE INDEX leads_sort_updated ON leads.leads (updated_at, id);
