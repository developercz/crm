-- Observabilita (ADR-321, ADR-323). Kontext stopy W3C původce zprávy outboxu, aby zpracování ve workeru navázalo
-- odkazem na požadavek, který zprávu zařadil. Sloupec nese jen traceparent ve tvaru W3C, nic jiného.
ALTER TABLE platform.outbox ADD COLUMN traceparent text CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

-- Ukazatel marketing_dead_letter_items čte položky v dead letter při každém sběru. Hotové položky zůstávají v tabulce,
-- proto částečný index, aby sběr nečetl celou frontu.
CREATE INDEX outbox_dead ON platform.outbox (tenant_id, type) WHERE status = 'dead';
CREATE INDEX inbox_dead ON platform.inbox (tenant_id, type) WHERE status = 'dead';
