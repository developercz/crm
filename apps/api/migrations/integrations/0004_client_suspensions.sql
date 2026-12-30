-- Období pozastavení integračního klienta (ADR-257). Prominout potvrzení výmazu nesmí ten, kdo klienta pozastavil
-- v rozhodném okně účasti, proto registr drží každé období pozastavení s tím, kdo ho zahájil a kdo ho ukončil.
-- changed_by klienta to nenahradí, protože ho přepíše každá další úprava. Nová tabulka, migrace je aditivní a online.
CREATE TABLE integrations.client_suspensions (
  id bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES integrations.clients (id),
  suspended_at timestamptz NOT NULL,
  -- Id uživatele CRM jako v auditu. null jen u pozastavení bez záznamu, kdo ho provedl (origin unknown).
  suspended_by uuid,
  activated_at timestamptz,
  activated_by uuid,
  -- api zapsala operace pozastavení, audit převzala tato migrace z auditu, unknown pozastavení bez záznamu.
  origin text NOT NULL CHECK (origin IN ('api', 'audit', 'unknown')),
  CHECK ((suspended_by IS NULL) = (origin = 'unknown')),
  CHECK (activated_at IS NULL OR activated_at >= suspended_at),
  CHECK (activated_at IS NOT NULL OR activated_by IS NULL)
);
-- Nejvýš jedno trvající pozastavení klienta.
CREATE UNIQUE INDEX client_suspensions_open ON integrations.client_suspensions (client_id) WHERE activated_at IS NULL;
CREATE INDEX client_suspensions_client ON integrations.client_suspensions (client_id, activated_at);

-- Starší pozastavení z auditu. Operace úpravy klienta zapisuje integration.client_suspended a integration.client_activated
-- ve stejné transakci jako změnu stavu a audit jde jen přidávat, takže pořadí událostí klienta je úplná historie jeho stavu.
-- Pozastavení končí následující aktivací. Poslední pozastavení klienta, který je dnes pozastavený, trvá. Ostatní případy
-- (pozastavení bez aktivace u dnes aktivního klienta, dvě pozastavení po sobě) vznikly mimo API a jejich konec není známý,
-- proto se ukončí časem migrace, aby zůstaly v rozhodném okně všech dřívějších účastí (fail-closed).
INSERT INTO integrations.client_suspensions (client_id, suspended_at, suspended_by, activated_at, activated_by, origin)
SELECT
  e.client_id,
  e.occurred_at,
  e.actor_id,
  CASE
    WHEN e.next_action = 'integration.client_activated' THEN greatest(e.next_at, e.occurred_at)
    WHEN e.next_action IS NULL AND c.status = 'suspended' THEN NULL
    ELSE greatest(now(), e.occurred_at)
  END,
  CASE WHEN e.next_action = 'integration.client_activated' THEN e.next_actor END,
  'audit'
FROM (
  SELECT
    a.entity_id::uuid AS client_id,
    a.occurred_at,
    a.actor_id,
    a.action,
    lead(a.action) OVER w AS next_action,
    lead(a.occurred_at) OVER w AS next_at,
    lead(a.actor_id) OVER w AS next_actor
  FROM platform.audit_events a
  WHERE a.entity_type = 'integration_client'
    AND a.outcome = 'success'
    AND a.action IN ('integration.client_suspended', 'integration.client_activated')
    AND a.entity_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  WINDOW w AS (PARTITION BY a.entity_id ORDER BY a.occurred_at, a.id)
) e
JOIN integrations.clients c ON c.id = e.client_id
WHERE e.action = 'integration.client_suspended' AND e.actor_id IS NOT NULL;

-- Pozastavený klient bez trvajícího pozastavení v auditu má pozastavení bez záznamu, kdo ho provedl. Prominout jeho
-- potvrzení pak nesmí nikdo, dokud pozastavení trvá v rozhodném okně (ADR-257, fail-closed).
INSERT INTO integrations.client_suspensions (client_id, suspended_at, suspended_by, activated_at, activated_by, origin)
SELECT c.id, coalesce(c.changed_at, c.created_at), NULL, NULL, NULL, 'unknown'
FROM integrations.clients c
WHERE c.status = 'suspended'
  AND NOT EXISTS (SELECT 1 FROM integrations.client_suspensions s WHERE s.client_id = c.id AND s.activated_at IS NULL);
