-- crm:no-transaction
-- Úklid uzavřených položek dead letter po 30 dnech od uzavření podle closed_at (ADR-158, ADR-327). Index za provozu
-- nad velkou tabulkou inboxu (ADR-210).
CREATE INDEX CONCURRENTLY IF NOT EXISTS inbox_closed ON platform.inbox (closed_at) WHERE status = 'closed';
