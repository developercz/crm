-- Dohledání podprocesů přenesených nebo přesunutých z leadu při výmazu (ADR-89).
CREATE INDEX instances_transferred_lead ON processes.instances (transferred_from_lead_id) WHERE transferred_from_lead_id IS NOT NULL;
CREATE INDEX history_from_parent ON processes.history ((from_parent->>'parent_id')) WHERE from_parent IS NOT NULL;
