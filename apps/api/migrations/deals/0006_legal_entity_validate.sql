-- Ověření cizího klíče právního subjektu (ADR-176) se zámkem, který neblokuje čtení ani zápis.
SET LOCAL lock_timeout = '5s';
ALTER TABLE deals.deals VALIDATE CONSTRAINT deals_legal_entity_fk;
