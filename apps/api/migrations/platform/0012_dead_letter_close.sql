-- Uzavření položky dead letter, kterou nejde přehrát (ADR-158). replay-cli close nastaví status closed, čas a kód příčiny:
-- orphaned (událost v outboxu už neexistuje) nebo unknown_handler (odběratel není v registru). Řádek v inboxu zůstává
-- jako stopa, nepočítá se do crm_inbox_dead a relay ho nevolá. Text důvodu je jen v auditu.
ALTER TABLE platform.inbox ADD COLUMN closed_at timestamptz;
ALTER TABLE platform.inbox ADD COLUMN close_cause text CHECK (close_cause IN ('orphaned', 'unknown_handler'));
