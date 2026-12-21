-- Klíče idempotence bez osobních údajů (ADR-142), vydání 1 úkolu B6. Místo těla odpovědi se ukládá odkaz na záznam
-- a opakovaný požadavek vrátí aktuální stav záznamu přes čtecí operaci modulu.
-- resource_id je id záznamu nebo kód (číselník, jazyk), proto text. result_ids nese další identifikátory složené
-- odpovědi a nezáporná celá čísla, například duplicate_candidate_ids u createLead nebo updated u markAllNotificationsRead.
-- problem_type a problem_key nesou typ problému a klíč textu chybové odpovědi bez výjimky, problem_args parametry textu
-- a chyby polí jako klíče s parametry, například nesplněné brány obchodu. Text se při opakování přeloží do aktuálního
-- jazyka uživatele. Tvar hodnot ověřuje kód před zápisem, parametry jsou jen kódy a čísla.
-- Sloupce jsou nulovatelné, staré pody je při rolling deploy ignorují. response_body zůstává kvůli řádkům starých podů,
-- vydání 2 ho vyprázdní a omezení CHECK zakáže (docs/provoz/technicka-uloziste.md).
ALTER TABLE platform.idempotency_keys ADD COLUMN resource_id text;
ALTER TABLE platform.idempotency_keys ADD COLUMN result_ids jsonb;
ALTER TABLE platform.idempotency_keys ADD COLUMN problem_type text;
ALTER TABLE platform.idempotency_keys ADD COLUMN problem_key text;
ALTER TABLE platform.idempotency_keys ADD COLUMN problem_args jsonb;
