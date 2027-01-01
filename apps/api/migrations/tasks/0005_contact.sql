-- Úkol navázaný na kontakt (ADR-316, kontrakt v1.57). Nový sloupec je nulovatelný bez výchozí hodnoty, takže se tabulka
-- nepřepisuje. Kontrola nejvýš jedné vazby vzniká NOT VALID bez čtení tabulky a ověří ji další migrace ve vlastní
-- transakci. Původní kontrola tří vazeb zůstává, nová ji rozšiřuje o kontakt (aditivně, bez zrušení).
SET LOCAL lock_timeout = '5s';
ALTER TABLE tasks.tasks ADD COLUMN contact_id uuid;
ALTER TABLE tasks.tasks ADD CONSTRAINT tasks_one_related CHECK (num_nonnulls(deal_id, account_id, lead_id, contact_id) <= 1) NOT VALID;
-- Úkoly kontaktu pro jeho stránku, výmaz a sloučení. Řazení listTasks je podle due_at a id (ADR-118).
CREATE INDEX tasks_contact ON tasks.tasks (contact_id, due_at, id) WHERE contact_id IS NOT NULL;
