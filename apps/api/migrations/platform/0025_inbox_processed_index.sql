-- crm:no-transaction
-- Úklid zpracovaných položek inboxu po 30 dnech po dávkách podle processed_at a ukazatel stáří nejstarší položky
-- (ADR-61, ADR-326). Inbox je velká tabulka s jedním řádkem na odběratele a událost, proto index za provozu (ADR-210).
CREATE INDEX CONCURRENTLY IF NOT EXISTS inbox_processed ON platform.inbox (processed_at) WHERE status = 'processed';
