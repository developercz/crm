-- Ověření kontroly formátu měny (ADR-181, ADR-182) se zámkem, který neblokuje čtení ani zápis.
SET LOCAL lock_timeout = '5s';
ALTER TABLE deals.deals VALIDATE CONSTRAINT deals_currency_format;
