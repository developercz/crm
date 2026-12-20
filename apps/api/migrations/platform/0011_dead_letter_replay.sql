-- Dead letter a replay (ADR-135). Úklid po 30 dnech nesmaže událost, na kterou odkazuje položka inboxu ve stavu dead.
-- Index slouží podmínce úklidu a výpisu dead letter podle události.
CREATE INDEX inbox_dead_event ON platform.inbox (event_id) WHERE status = 'dead';
-- Odběratelé, kterým relay doručí přehranou událost. Vyplní ho replay-cli u už doručené události, relay pak událost
-- pošle jen jim a po doručení sloupec vynuluje. Ostatní odběratelé se znovu nespustí, i když jejich záznam processed
-- úklid po 30 dnech smazal. Null znamená běžné doručení všem odběratelům. Staré pody sloupec neznají a ignorují ho.
ALTER TABLE platform.outbox ADD COLUMN redelivery_handlers text[];
