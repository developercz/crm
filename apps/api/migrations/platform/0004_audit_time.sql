-- Výpis auditu od nejnovějších bez filtru (listAuditEvents).
CREATE INDEX audit_time ON platform.audit_events (occurred_at DESC, id DESC);
