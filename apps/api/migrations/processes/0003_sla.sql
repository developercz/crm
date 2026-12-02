-- Okamžik, kdy uplynula lhůta aktuální fáze nebo úrovně, aby se upozornění poslalo jen jednou (ADR-93).
ALTER TABLE processes.instances ADD COLUMN sla_breached_at timestamptz;
CREATE INDEX instances_due ON processes.instances (due_at) WHERE status = 'active' AND sla_breached_at IS NULL;
