-- crm:no-transaction
-- Úklid historie doručení v konečném stavu podle webhook_delivery_retention_days po dávkách a ukazatel stáří nejstarší
-- položky (ADR-326). Dead letter, čekající a opakovaná doručení index nemá, úklid je nemaže. Index za provozu (ADR-210).
CREATE INDEX CONCURRENTLY IF NOT EXISTS webhooks_deliveries_finished ON webhooks.deliveries (created_at) WHERE status IN ('succeeded', 'skipped', 'closed');
