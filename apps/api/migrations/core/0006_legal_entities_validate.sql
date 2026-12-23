-- Ověření cizích klíčů právního subjektu (ADR-176). Samostatná migrace, tedy samostatná transakce. VALIDATE CONSTRAINT
-- drží jen zámek SHARE UPDATE EXCLUSIVE, takže čtení i zápis firem a kontaktů během kontroly běží dál.
SET LOCAL lock_timeout = '5s';
ALTER TABLE core.accounts VALIDATE CONSTRAINT accounts_legal_entity_fk;
ALTER TABLE core.contacts VALIDATE CONSTRAINT contacts_legal_entity_fk;
