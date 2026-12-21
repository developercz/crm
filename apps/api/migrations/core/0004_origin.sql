-- Původ záznamu převedeného modulem import (ADR-143). Systém zdroje s id účtu, objekt a id záznamu ve zdroji.
-- Jedinečný index zaručuje, že opakovaný běh importu záznam nezdvojí. Původ zůstává i po sloučení a anonymizaci,
-- aby import vymazanou nebo sloučenou osobu ze zdroje znovu nezaložil (zadání C6, R3).
ALTER TABLE core.accounts ADD COLUMN origin_system text;
ALTER TABLE core.accounts ADD COLUMN origin_object text;
ALTER TABLE core.accounts ADD COLUMN origin_id text;
ALTER TABLE core.accounts ADD CONSTRAINT accounts_origin CHECK (
  (origin_system IS NULL AND origin_object IS NULL AND origin_id IS NULL)
  OR (origin_system ~ '^[a-z][a-z0-9_]*(:[A-Za-z0-9._-]{1,100})?$' AND origin_object ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$' AND length(origin_id) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX accounts_origin_key ON core.accounts (origin_system, origin_object, origin_id) WHERE origin_system IS NOT NULL;

ALTER TABLE core.contacts ADD COLUMN origin_system text;
ALTER TABLE core.contacts ADD COLUMN origin_object text;
ALTER TABLE core.contacts ADD COLUMN origin_id text;
ALTER TABLE core.contacts ADD CONSTRAINT contacts_origin CHECK (
  (origin_system IS NULL AND origin_object IS NULL AND origin_id IS NULL)
  OR (origin_system ~ '^[a-z][a-z0-9_]*(:[A-Za-z0-9._-]{1,100})?$' AND origin_object ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$' AND length(origin_id) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX contacts_origin_key ON core.contacts (origin_system, origin_object, origin_id) WHERE origin_system IS NOT NULL;
