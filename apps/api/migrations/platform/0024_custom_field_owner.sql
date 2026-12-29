-- Vlastní pole spravovaná integrací (ADR-235). owner_client_id je id integračního klienta z registru modulu integrations,
-- který jako jediný hodnotu pole zapisuje. Cizí klíč do schématu modulu nevede (ADR-35), existenci klienta ověří modul
-- nastavení portem registru klientů při změně metadat. Pole spravované integrací nesmí být povinné ani mít výchozí hodnotu,
-- jinak by uživatel nemohl záznam založit nebo by hodnotu vyplnil někdo jiný než vlastník.
-- Historie hodnot dostane typ aktéra, protože hodnoty pole spravovaného integrací zapisuje klient, ne uživatel (ADR-207).
-- Nulovatelný sloupec a sloupec s výchozí hodnotou, migrace je aditivní a online.
ALTER TABLE platform.custom_fields ADD COLUMN owner_client_id uuid;
ALTER TABLE platform.custom_fields ADD CONSTRAINT custom_fields_owner_client CHECK (owner_client_id IS NULL OR (NOT required AND default_value IS NULL));
ALTER TABLE platform.custom_value_history ADD COLUMN actor_type text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'client'));
