-- Ověření cizího klíče kalendáře právního subjektu (ADR-178). Samostatná transakce se zámkem SHARE UPDATE EXCLUSIVE.
SET LOCAL lock_timeout = '5s';
ALTER TABLE core.legal_entities VALIDATE CONSTRAINT legal_entities_calendar_fk;
