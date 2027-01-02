-- Uchování technických front (ADR-326, ADR-328). Úklid maže hotové položky outboxu a zpracované nebo vědomě nezpracované
-- položky inboxu po queue_retention_days po dávkách podle času zpracování. Částečné indexy drží výběr dávky i ukazatel
-- stáří nejstarší položky nad malou částí tabulky. Položky pending a dead index nemá, úklid je nemaže.
-- Marketing zatím nemá nasazená data (ADR-248 bod 4), index se proto zakládá v transakci migrace. Index nad tabulkou
-- s provozem by šel migrací mimo transakci jako v CRM (ADR-210), kterou Marketing zatím nemá.
CREATE INDEX outbox_done ON platform.outbox (tenant_id, done_at) WHERE status = 'done';
CREATE INDEX inbox_processed ON platform.inbox (tenant_id, processed_at) WHERE status IN ('done', 'ignored');
