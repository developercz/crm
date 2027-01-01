-- Ověření kontroly zdroje leadu (ADR-317) se zámkem, který neblokuje čtení ani zápis.
SET LOCAL lock_timeout = '5s';
ALTER TABLE leads.leads VALIDATE CONSTRAINT leads_source_values;
