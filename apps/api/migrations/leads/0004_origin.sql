-- Původ záznamu převedeného modulem import (ADR-143). Jedinečný index zaručuje, že opakovaný běh záznam nezdvojí.
-- Původ zůstává i po sloučení a anonymizaci (zadání C6, R3).
ALTER TABLE leads.leads ADD COLUMN origin_system text;
ALTER TABLE leads.leads ADD COLUMN origin_object text;
ALTER TABLE leads.leads ADD COLUMN origin_id text;
ALTER TABLE leads.leads ADD CONSTRAINT leads_origin CHECK (
  (origin_system IS NULL AND origin_object IS NULL AND origin_id IS NULL)
  OR (origin_system ~ '^[a-z][a-z0-9_]*(:[A-Za-z0-9._-]{1,100})?$' AND origin_object ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$' AND length(origin_id) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX leads_origin_key ON leads.leads (origin_system, origin_object, origin_id) WHERE origin_system IS NOT NULL;
