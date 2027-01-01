-- Ověření kontroly nejvýš jedné vazby úkolu (ADR-316) se zámkem, který neblokuje čtení ani zápis.
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks.tasks VALIDATE CONSTRAINT tasks_one_related;
