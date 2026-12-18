-- Filtr action v listAuditEvents s řazením od nejnovějších.
CREATE INDEX audit_action ON platform.audit_events (action, occurred_at DESC, id DESC);
