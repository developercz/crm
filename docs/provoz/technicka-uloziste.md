# Technická úložiště bez osobních údajů (B6)

Nasazení úkolu B6 ve dvou vydáních a provozní dopady. Řídí se ADR-142, ADR-59, ADR-67, ADR-117, ADR-128 a ADR-135.

## Co se mění

- `platform.inbox.last_error` ukládá jen `typ:kód:id pokusu`, například `DatabaseError:23505:<uuid>`. Jen písmena, číslice, tečka, podtržítko, dvojtečka a pomlčka, nejvýš 200 znaků. Kód `module_disabled` vypnutého modulu má stejný tvar. Podrobnosti chyby jsou v logu API v záznamu `odběratel události selhal` se stejným `attempt_id` (postup v `docs/provoz/dead-letter-replay.md`).
- `platform.idempotency_keys` neukládá tělo odpovědi. Ukládá stavový kód, hlavičky deklarované kontraktem kromě ETag, odkaz na záznam (`resource_id`, `result_ids`) a u chybové odpovědi bez výjimky typ problému, klíč textu a parametry (`problem_type`, `problem_key`, `problem_args`). Hodnoty jsou jen identifikátory, kódy a čísla, jiný tvar zápis odmítne chybou 500.
- Opakování požadavku se stejným Idempotency-Key vrátí uložený stavový kód a aktuální stav záznamu přes čtení modulu, s aktuálním ETag a hlavičkou `Idempotent-Replayed: true`. Záznam mimo rozsah dat uživatele dá 404 s touto hlavičkou. Popis je v kontraktu v1.26, odstavec Idempotence.
- Klíč idempotence se použije jen u operací, které hlavičku Idempotency-Key v kontraktu deklarují. Dřív se použil u každého požadavku kromě GET, který hlavičku poslal.
- Klíče se dál mažou po 24 hodinách v úloze `platform.housekeeping` po dávkách (ADR-326, `docs/provoz/uchovani-front.md`).

## Vydání 1

Migrace `platform/0013_idempotency_ref.sql` přidá nulovatelné sloupce. Je aditivní, staré pody je během rolling deploy ignorují.

Během rolling deploy platí:

- Řádek klíče, který zapsal starý pod, má `response_body`. Nový pod ho při opakování vrátí beze změny. Je to přechodová větev, vydání 2 ji odstraní.
- Řádek, který zapsal nový pod, `response_body` nemá. Opakování téhož požadavku na starém podu vrátí původní stavový kód s prázdným tělem. Týká se jen opakování během samotného rolling deploy, klient pak záznam načte znovu.
- Starý relay dál zapisuje do `last_error` text výjimky. Replay-cli ho vypíše jako `unclassified`.

## Vydání 2

Větev `feat/b6-vydani-2`. Migrace `platform/0014_technical_stores_no_pii.sql` vyprázdní `last_error` ve starém tvaru a přidá dvě omezení CHECK: `response_body IS NULL` a `last_error` jen v tvaru kódu. Kód přestane číst `response_body` a sloupec zmizí z typu databáze, takže ho kód nemůže zapsat. Sloupce zůstávají, protože DROP COLUMN pravidlo aditivních migrací zakazuje.

**Vydání 2 se smí sloučit do main až po nasazení vydání 1 do všech prostředí (dev, staging, prod).** Omezení CHECK by jinak shodilo každý POST s Idempotency-Key a každý zápis inboxu na podech bez vydání 1.

### Jak pořadí hlídá migrace

Ruční podmínka nestačí, protože povýšení do staging a prod kopíruje digest z dev (ADR-117) a prostředí může vydání 1 přeskočit. Proto migrace 0014 sama ověří, že v prostředí žádný pod bez vydání 1 nezapisuje:

- Pokud `platform.idempotency_keys` obsahuje řádek s `response_body`, migrace skončí chybou a nic nezmění. Takový řádek zapsal pod bez vydání 1 v posledních 24 hodinách, protože starší klíče úklid smazal.
- Hook PreSync tím zastaví celou synchronizaci ArgoCD a nové pody se nespustí. Prostředí zůstane na předchozí verzi.
- Prostředí, které vydání 1 přeskočilo a má provoz, migrace zastaví vždy. Prostředí s vydáním 1 projde nejpozději 24 hodin po skončení posledního starého podu.
- Nová databáze bez dat projde hned.

Mez kontroly: prostředí bez jediného požadavku s Idempotency-Key za posledních 24 hodin, které vydání 1 přeskočilo, projde. Starý pod by pak během rolling deploy selhal až na prvním POST, a to jen do svého ukončení. Inbox kontrolu nemá, protože starý tvar `last_error` u položek dead zůstává trvale a o běžících podech nic neříká.

### Postup

1. Ověřit, že vydání 1 běží ve všech prostředích: digest v `deploy/overlays/<prostředí>` obsahuje commit vydání 1 a `kubectl rollout status deploy/crm-api` je dokončený.
2. Počkat aspoň 24 hodin od dokončení rolling deploy v posledním prostředí. Stav ověří dotaz pod rolí jen pro čtení: `SELECT count(*) FROM platform.idempotency_keys WHERE response_body IS NOT NULL` vrací 0.
3. Sloučit `feat/b6-vydani-2`, nasadit do dev a povýšit obvyklým postupem.
4. Když migrace skončí chybou `B6 vydání 2`, nic se nezměnilo. Zjistit, který pod běží bez vydání 1, dokončit jeho nasazení, počkat 24 hodin a synchronizaci zopakovat.

## Co B6 neřeší

- Anonymizace názvu obchodu se jménem subjektu (ADR-142, poslední věta) čeká na stanovisko právníka k rozsahu (otevřené body B6-O4 až B6-O6 v zadání a D12). Výmaz zatím název obchodu nemění, jako před B6.
- `request_hash` zůstává 24 hodin jako otisk požadavku (B6-O2).
