-- Důvod zrušení vazby z pevného číselníku v kontraktu (ADR-171). Volný text důvodu zůstává jen v auditu a k zamčenému
-- ani anonymizovanému záznamu se nezapisuje. Starší vazby mají kód prázdný.
ALTER TABLE dedupe.record_links
  ADD COLUMN removal_reason_code text CHECK (removal_reason_code IN ('not_related', 'created_by_mistake', 'relationship_ended'));
