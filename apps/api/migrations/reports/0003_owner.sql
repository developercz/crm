-- Vlastník reportu a dashboardu (ADR-194). created_by zůstává autor, owned_by je vlastník (v API owner_id), podle kterého
-- se řídí soukromá viditelnost a správa, a mění se jen předáním vlastnictví. Název owned_by, ne owner_id, protože owner_id
-- v databázi znamená vlastníka obchodních dat s právním subjektem (ADR-176), ne vlastníka nastavení. Sloupec je nulovatelný,
-- aby migrace byla aditivní a staré pody při postupném nasazení mohly dál vkládat řádky bez něj. Kód čte vlastníka jako
-- coalesce(owned_by, created_by).
ALTER TABLE reports.reports ADD COLUMN owned_by uuid;
ALTER TABLE reports.dashboards ADD COLUMN owned_by uuid;
UPDATE reports.reports SET owned_by = created_by WHERE owned_by IS NULL;
UPDATE reports.dashboards SET owned_by = created_by WHERE owned_by IS NULL;
CREATE INDEX reports_owner_private ON reports.reports ((coalesce(owned_by, created_by))) WHERE visibility = 'private' AND status = 'active';
CREATE INDEX dashboards_owner_private ON reports.dashboards ((coalesce(owned_by, created_by))) WHERE visibility = 'private' AND status = 'active';
