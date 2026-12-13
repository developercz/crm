# Implementační zadání: události a soukromí (B1, B6, B10, B12)

Stav: návrh zadání pro vývojový tým, 12. 12. 2026. Ověřeno proti kódu v commitu 555eef2.

Zdroje:
- registr rozhodnutí `docs/adr/adr-register.md` (ADR-135 až ADR-142 schválená 12. 12. 2026, ADR-143 a ADR-144 navržená)
- backlog `docs/plan/backlog-po-revizi.md`, úkoly B1, B6, B10 a B12
- nálezy `docs/architektura/registr-modulu.md` (N4, N6), `docs/data/datovy-model.md` (sekce 5.4 a 5.5), `docs/bezpecnost/threat-model.md` (T15, T28, O9, O12, P3)
- kontrakt `docs/api/crm-openapi-v1.21.yaml`, katalog `docs/events/README.md`, pravidla `CLAUDE.md`

Pravidla pro všechny čtyři úkoly:
- Zadání nepředepisuje kód. Názvy funkcí, tabulek, sloupců a rozhraní jsou návrh, tým je smí změnit, pokud zachová chování a kritéria přijetí.
- Kódovat se začne až po pokynu vlastníka „kóduj“ (`CLAUDE.md`, závazná pravidla).
- Migrace jsou jen aditivní. `apps/api/src/platform/migrate.ts:25-30` zakazuje DROP tabulky, sloupce, schématu, indexu, typu, pohledu a omezení, ALTER COLUMN TYPE a SET NOT NULL, RENAME a TRUNCATE. `migrate.ts:59-60` takovou migraci odmítne a test `apps/api/test/architecture.test.ts:53-60` ji zachytí v CI. Povolené jsou ADD COLUMN, CREATE INDEX, ADD CONSTRAINT a UPDATE dat. Každý soubor běží ve vlastní transakci (`migrate.ts:61-74`), proto CREATE INDEX CONCURRENTLY použít nejde.
- Migrace běží jako PreSync hook před rolling deploy (`deploy/base/migrate-job.yaml:1-8`). Staré pody tedy chvíli běží nad novým schématem. Každá migrace v tomto zadání s tím počítá.
- Čísla nových souborů migrací (0006 a dál ve složce `apps/api/migrations/platform`) se přidělí při sloučení. B2, B3 a B14 přidávají migrace souběžně.

## 0. Závislosti a společné změny

| Společná změna | Úkoly | Poznámka |
|---|---|---|
| Katalog událostí verze 0.8 | B1 (pravidlo uchování), B10 (tabulka a producenti) | Jedna verze katalogu, kdo slučuje druhý, doplní changelog. |
| Kontrakt v1.22 | B6 (idempotence), B3 (ADR-137 operace flagů) | Buď jedna verze v1.22 pro oba úkoly, nebo v1.22 a v1.23 za sebou. Rozhodne vlastník podle pořadí prací. |
| `OutboxRelay` v `apps/api/src/platform/events.ts` | B1 (cílené doručení), B6 (last_error), B3 (pozastavení handlerů vypnutého modulu) | Měnit v pořadí B1, B6, B3, aby se konflikty řešily jednou. |
| Porty mezi moduly (ADR-139) | B6 (název obchodu, jména subjektu z leads), B5 | Část B6 o názvu obchodu potřebuje port z B5, jinak by deals četly cizí schéma. |

Doporučené pořadí: B10 a B1 hned (B10 nemá závislost, B1 jen ADR-135), B12, potom B6 ve dvou vydáních.

---

## B1. Dead letter, replay-cli a alert (ADR-135)

### B1.1 Cíl a ADR

ADR-135 (`docs/adr/adr-register.md:120`) upřesňuje ADR-36 a ADR-61:
- úklid po 30 dnech nesmaže událost v outboxu, na kterou odkazuje položka inboxu ve stavu dead
- replay je nástroj replay-cli pro admina s přístupem k nasazení, ne operace API
- replay vrátí zvolené položky handleru z dead do failed, relay je zpracuje znovu a každé přehrání se audituje
- počet položek dead je metrika s alertem při hodnotě vyšší než nula

Cíl: položka dead letter jde přehrát kdykoli, i po 30 dnech, a přehrání zasáhne jen zvoleného odběratele.

### B1.2 Současný stav

- Relay po vyčerpání pokusů zapíše inbox se stavem dead (`apps/api/src/platform/events.ts:185-188`, `maxAttempts` 5 na `:120`). Proměnná `pending` zůstane false, takže událost dostane `published_at` (`events.ts:191-203`), jako by byla doručená.
- Úklid maže outbox podle `published_at` starší 30 dní bez ohledu na inbox (`apps/api/src/platform/scheduler.ts:83`). Komentář `scheduler.ts:78` tvrdí „Dead letter zůstává“, platí to ale jen pro řádek inboxu, ne pro data události. Po 30 dnech zůstane inbox dead jen s názvem odběratele a `event_id` (nález `docs/data/datovy-model.md`, sekce 5.4).
- Inbox processed se maže po 30 dnech nezávisle na outboxu (`scheduler.ts:84`). Pro replay starší události to má důsledek popsaný v B1.3: ostatní odběratelé už nemají záznam o zpracování.
- Replay v kódu není. Komentář `events.ts:109` na něj odkazuje.
- Metrika existuje: `crm_inbox_dead` (`apps/api/src/platform/metrics.ts:52-64`). Alert v repozitáři není, `deploy/` neobsahuje žádné pravidlo pro Prometheus.
- Mezi inboxem a outboxem není cizí klíč (`apps/api/migrations/platform/0001_init.sql:24-33`). Index `inbox_dead` je jen nad `handler` (`0001_init.sql:33`), dotaz podle `event_id` a stavu dead index nemá.
- Test `apps/api/test/scheduler.test.ts:144-150` se jmenuje „dead letter ponechá“, ale nic takového neověřuje. Test `apps/api/test/outbox.test.ts:46-74` ověřuje přechod do dead a dokonce očekává `published_at` nenulové (`:72`).
- Katalog říká „Replay funguje v tomto okně“ (`docs/events/README.md:29`), tedy jen 30 dní, a „stáří hlídá alert“. ADR-135 obojí mění.

### B1.3 Změny po souborech

`apps/api/src/platform/scheduler.ts`
- `housekeepingJob` (`:79-88`): mazání outboxu vynechá události, na které odkazuje aspoň jeden řádek `platform.inbox` se stavem dead. Mazání inboxu processed zůstane. Komentář na `:78` opravit podle ADR-135.

`apps/api/src/platform/events.ts`
- Nový sloupec outboxu `redelivery_handlers` (viz migrace). Když je vyplněný, `deliver` (`:156-204`) doručí událost jen odběratelům z tohoto seznamu a po doručení sloupec vynuluje. Důvod: u události starší 30 dní úklid smazal záznamy processed ostatních odběratelů (`scheduler.ts:84`), takže běžné rozeslání by je spustilo znovu (například `dedupe.detect` by založil další kandidáty). Navíc by událost dostal i odběratel přidaný po jejím vzniku, což dnes relay nedělá.
- Výpočet odstupu dalšího pokusu (`:197-198`) používá `outbox.attempts`. Replay ho vynuluje, aby přehraná položka nezačínala s dlouhým odstupem.
- Komentář `:108-109` doplnit o odkaz na replay-cli a ADR-135.

Nový soubor `apps/api/src/platform/dead-letter.ts` (název je návrh)
- Funkce `listDeadLetters` vrátí položky dead: handler, `event_id`, typ a verzi události, `occurred_at`, počet pokusů, kód chyby z `last_error` a příznak, zda řádek outboxu existuje. Žádná data z `data` události.
- Funkce `replayDeadLetters` pro zvolené položky (handler a `event_id`, nebo všechny dead položky jednoho handleru) v jedné transakci na událost:
  - zamkne řádky inboxu se stavem dead (FOR UPDATE), jiný stav nemění
  - ověří, že řádek outboxu existuje. Pokud ne (položka osiřela před opravou úklidu), nic nezmění a nahlásí ji
  - ověří, že handler je v aktuálním registru (`eventHandlersOf` z `apps/api/src/platform/erasure.ts:59-61`). Neznámý handler odmítne, jinak by položka zůstala ve stavu failed navždy (`docs/data/datovy-model.md`, sekce 5.4, poslední odrážka)
  - inbox nastaví na failed s `attempts` 0 a `last_error` null
  - v outboxu nastaví `published_at` a `lease_until` na null, `attempts` na 0 a do `redelivery_handlers` přidá zvolené handlery
  - zapíše audit přes `writeAudit` (`apps/api/src/platform/audit.ts:16-31`): akce `platform.dead_letter_replayed`, typ entity `inbox`, id entity složené z handleru a `event_id`, důvod je číslo požadavku nebo incidentu z povinného parametru
- Funkce vrací souhrn: přehráno, osiřelé, odmítnuté s důvodem.

Nový soubor `apps/api/src/replay-cli.ts`
- Vzor je `apps/api/src/reapply-erasures-cli.ts:1-19` a `apps/api/src/migrate-cli.ts`. Příkazy `list` a `replay`. `replay` vyžaduje parametr důvodu a parametr s id uživatele CRM, který přehrání provádí. CLI ověří, že uživatel je v `platform.users` aktivní a má roli admin (`apps/api/migrations/platform/0002_users.sql:3-12`), a použije ho jako `actor_id` auditu s `actor_type` user.
- Výstup jen identifikátory, typy, počty a kódy. Konec s nenulovým kódem, když něco osiřelo nebo bylo odmítnuto.
- `apps/api/package.json`: skript `replay` po vzoru `migrate`. `tsconfig.build.json` bere celé `src`, takže `dist/replay-cli.js` se do image dostane bez změny `Dockerfile` (`Dockerfile:24`).

`apps/api/src/platform/metrics.ts`
- `crm_inbox_dead` (`:63-64`) rozdělit štítkem `handler`. Názvy handlerů nejsou osobní údaje a alert pak řekne, který odběratel selhává. Celkový součet zůstane dostupný přes agregaci v Prometheu.

`deploy/`
- Pravidlo alertu `crm_inbox_dead > 0` jako PrometheusRule v `deploy/base`. Podmínka: v clusteru je Prometheus Operator a CI validace overlay zná jeho CRD (viz otevřený bod B1-O1).

Nový provozní postup `docs/provoz/dead-letter-replay.md`
- Kdy přehrát, jak spustit `node dist/replay-cli.js` jako Job v image API se stejným digestem a tajemstvím `crm-api` (stejně jako `docs/provoz/obnova-ze-zalohy.md:14`), jak ověřit audit a metriku. Upozornit, že replay se nesmí spustit během rolling deploy (riziko B1.8).

`docs/events/README.md`
- Pravidlo uchování (`:29`): zpracované události 30 dní, událost s položkou dead zůstává, dokud ji replay nevyřeší, replay funguje i po 30 dnech, alert hlídá počet dead vyšší než nula (ADR-135). Changelog 0.8 (společně s B10).

### B1.4 Migrace

Nový soubor v `apps/api/migrations/platform` (pracovní název `0006_dead_letter_replay.sql`):
- přidat do `platform.outbox` nulovatelný sloupec `redelivery_handlers` typu pole textů bez výchozí hodnoty
- přidat částečný index nad `platform.inbox (event_id)` s podmínkou status dead pro dotaz úklidu

Obojí je aditivní a projde `findDestructive`. Index vzniká v transakci migrace bez CONCURRENTLY. Inbox drží jen 30 dní provozu (`docs/data/datovy-model.md:623`), krátký zámek je přijatelný. Staré pody nový sloupec ignorují.

### B1.5 Kontrakt a katalog

- Kontrakt `docs/api/crm-openapi-v1.21.yaml` se nemění. ADR-135 operaci replay v API výslovně zamítá. Trasa mimo kontrakt by navíc zastavila start (`apps/api/src/app.ts:78-84`).
- Katalog: pravidlo uchování podle B1.3. Schémata událostí se nemění.

### B1.6 Testy, které by nález odhalily

Integrační (Postgres z `TEST_DATABASE_URL`):
- `scheduler.test.ts`: položka dead, událost s `published_at` před 31 dny, běh `platform.housekeeping`, řádek outboxu musí zůstat. Dnes selže na `scheduler.ts:83`.
- Totéž pro událost bez dead položky: smaže se (úklid dál funguje).
- Nový `dead-letter.test.ts`: handler selže do dead (vzor `outbox.test.ts:46-74`), událost se zestárne na 40 dní, inbox processed jiného odběratele téže události se smaže úklidem, replay, handler už uspěje, `relay.tick`. Očekává se processed u zvoleného handleru, druhý odběratel se nespustí, `redelivery_handlers` je po doručení null, audit `platform.dead_letter_replayed` s důvodem a `actor_id`. Pokrývá kritérium backlogu „replay ověřený testem včetně události starší než 30 dní“.
- Replay položky, jejíž outbox už neexistuje: nic se nezmění, souhrn ji vrátí jako osiřelou.
- Replay neznámého handleru a replay položky, která není dead: odmítnuto, beze změny.
- Opakovaný replay téže položky: druhý běh nic nezmění, protože položka už není dead.
- Metrika: `crm_inbox_dead{handler=...}` ukazuje správný počet před a po replay (management aplikace z `metrics.ts:40`).
- `outbox.test.ts:72`: očekávání zůstává, doplnit, že řádek přežije úklid.

Unit:
- CLI odmítne chybějící důvod, chybějícího nebo neaktivního uživatele a uživatele bez role admin.

Architektonické:
- Žádný nový test není potřeba. Že replay není v API, hlídá existující kontrola tras proti kontraktu (`app.ts:78-84`, ADR-94).

### B1.7 Kritéria přijetí

- Úklid nesmaže událost s položkou dead. Ověřeno testem.
- Replay položky starší než 30 dní doručí událost jen zvolenému handleru a ostatní odběratelé se nespustí.
- Každé přehrání má audit s uživatelem a důvodem.
- `crm_inbox_dead` má štítek handler a alert se spustí při hodnotě vyšší než nula (ověřeno ve staging).
- Postup `docs/provoz/dead-letter-replay.md` existuje a katalog uvádí pravidlo podle ADR-135.

### B1.8 Rizika

- Během rolling deploy staré pody `redelivery_handlers` neznají a doručily by přehranou událost všem odběratelům. Replay spouštět až po dokončení nasazení, postup to musí uvádět.
- Identitu operátora CLI zadává operátor sám. Kryje to jen přístup k nasazení a audit Kubernetes, kdo Job vytvořil. Silnější vazba na Keycloak není v ADR-135.
- Odběratel, který není idempotentní, při replay po částečném úspěchu zopakuje vedlejší účinek. Katalog idempotenci vyžaduje (`docs/events/README.md:11`), replay ji neověřuje.
- Událost držená kvůli dead může být starší než 30 dní. Události nenesou osobní údaje (ADR-61), výjimkou jsou jen identifikátory.
- Změna se potká s B3 (ADR-137 chce u vypnutého modulu stav failed bez započtení pokusů) ve stejné funkci `deliver`.

### B1.9 Odhad

3 až 4 MD (backlog 2 až 4). Úklid a migrace 0,5, cílené doručení v relay 0,5 až 1, dead-letter a CLI s auditem 1, testy 1, alert a provozní postup 0,5.

### B1.10 Otevřené body

- B1-O1: Repozitář neobsahuje žádný alert ani PrometheusRule a CI validuje overlay (`.github/workflows/ci.yml`) bez známých CRD. Kde se alerty spravují (v `deploy/`, nebo v repozitáři monitoringu), z kódu ani ADR zjistit nejde.
- B1-O2: Katalog na `docs/events/README.md:29` slibuje alert na stáří položek, ADR-135 na počet. Zadání se drží ADR-135. Vlastník rozhodne, zda chce oba alerty.

---

## B6. Technická úložiště bez osobních údajů (ADR-142)

### B6.1 Cíl a ADR

ADR-142 (`docs/adr/adr-register.md:127`) upřesňuje ADR-59 a ADR-67:
- `inbox.last_error` ukládá jen typ chyby, kód a identifikátor korelace, ne text výjimky
- klíče idempotence ukládají jen stav, hlavičky a identifikátor vytvořeného záznamu a opakovaný požadavek vrátí aktuální stav záznamu přes čtecí operaci modulu
- platforma se tím zapojí do výmazu bez vlastní fáze
- název obchodu se při výmazu anonymizuje, pokud obsahuje jméno subjektu, rozsah určí stanovisko právníka k ADR-59

Cíl: po výmazu nezůstane v `platform.inbox` ani `platform.idempotency_keys` nic, co subjekt identifikuje (kritérium backlogu, kapitola 5), a opakovaný požadavek nevrátí neanonymizovanou kopii.

### B6.2 Současný stav

Inbox:
- `events.ts:187` zapisuje `String(e).slice(0, 1000)` do `last_error`. Text výjimky může nést hodnoty řádku (nález `docs/data/datovy-model.md:596`). Řádky dead se nemažou a výmaz je nečistí.
- Relay chybu odběratele nikam neloguje, jediný záznam je `last_error`. `onError` v `events.ts:123-128` dostává jen chyby celého `tick`.
- Vzor správného zápisu už existuje: `errorCode` v `apps/api/src/platform/erasure.ts:9-12` a `logError` v `apps/api/src/app.ts:42-50` (ADR-128).

Idempotence:
- Tabulka `platform.idempotency_keys` má `response_body` a `response_headers` (`apps/api/migrations/platform/0001_init.sql:35-46`, typ v `apps/api/src/platform/db.ts:35-44`).
- `store` ukládá celé tělo odpovědi (`apps/api/src/platform/idempotency.ts:50-61`), `reserve` ho při opakování vrátí (`idempotency.ts:23-48`). Volá se z `app.ts:217-228`. Opakování nese hlavičku `Idempotent-Replayed: true` (`app.ts:223`), ověřuje to `apps/api/test/accounts.test.ts:64-73`.
- Klíče se mažou po 24 hodinách (`scheduler.ts:85`). Lhůtu neuvádí ADR ani kontrakt (`docs/data/datovy-model.md:586`).
- Nálezy: O9 a T15 v `docs/bezpecnost/threat-model.md:207` a `:154`, `docs/data/datovy-model.md:597`.
- Oprávnění se ověřuje před rezervací klíče (`app.ts:148` před `:222`), takže opakování po odebrání oprávnění už dnes vrátí 403.
- Chybové odpovědi bez výjimky se ukládají také. Jediný zdroj je `apps/api/src/modules/attachments/index.ts:81` (typ a klíč textu, bez parametrů, například `:209`, `:226`). Hlavičky odpovědí všech operací jsou dnes jen `ETag`.

Kontrakt:
- `docs/api/crm-openapi-v1.21.yaml:102-103` říká jen, že POST vyžaduje Idempotency-Key. Parametr `IdempotencyKey` je na `:231-235`. Chování opakování, hlavička `Idempotent-Replayed`, problémy `idempotency-key-reused` (422) a `idempotency-in-progress` (409) z `apps/api/src/platform/problem.ts:52-53` ani lhůta 24 hodin v kontraktu nejsou.
- Idempotency-Key má 44 operací. U 12 z nich kontrakt nemá čtecí operaci jednoho záznamu: `createActivity`, `createView`, `archiveView`, `markNotificationRead`, `markAllNotificationsRead`, `decideDedupeCandidate`, `createRecordLink`, `removeRecordLink`, `createReasonCode`, `createLocale`, `setMailVisibility` a `setMailbox` (poslední zatím bez implementace).
- Odpovědi, které nejsou jeden záznam: `createLead` (lead a `duplicate_candidate_ids`), `convertLead` (lead, `account_id`, `contact_id`, `deal_id`, `transferred_process_ids`, `cancelled_process_ids`), `markAllNotificationsRead` (`updated`) a `initAttachmentUpload` (`AttachmentUpload` s předpodepsanou `upload_url` a `expires_at`).

Název obchodu:
- Výmaz v modulu deals ve fázi 3 maže jen `loss_note`, `hold_reason`, důvody historie a důvody auditu (`apps/api/src/modules/deals/index.ts:73-87`). `deals.deals.name` je volný text do 200 znaků (`apps/api/migrations/deals/0001_pipelines_deals.sql:32`). ADR-128 řeší jen název obchodu z konverze (`docs/data/datovy-model.md:598`).
- Fáze 3 běží před fází 4, kde `core` a `leads` subjekt anonymizují (`apps/api/src/modules/leads/index.ts:186`, `apps/api/src/modules/core/index.ts:18`), takže jméno subjektu je ve fázi 3 ještě dostupné.
- `deals` deklaruje závislost na `core`, ne na `leads` (`deals/index.ts:66`). Leady závisejí na obchodech.

Klient `apps/web`:
- `apps/web/src/api/client.ts:28-29` a `:74` posílají klíč, který drží volající po dobu jednoho pokusu.
- `apps/web/src/api/useRecordChange.ts:7-10` a `:20-27`: klíč se mění jen po úspěchu, odpověď nahradí záznam v cache. Komentář slibuje „vrátí uložený výsledek“.
- Klíč na pokus drží i `ConvertDialog.tsx:47-52`, `CreateDealDialog.tsx:40-44`, `CreateLeadDialog.tsx:20`, `StartProcessDialog.tsx:36-40`, `TaskList.tsx:112-116`, `DealsBoard.tsx:35-38`, `NotificationBell.tsx:41-42` a `ViewPicker.tsx:90`, `:186` (vše v `apps/web/src/features`). `attachments/upload.ts:22` a `:24` generují nový klíč při každém volání, opakování se tam neuplatní.
- Typy se generují z kontraktu (`apps/web/package.json:6`). Testovací API `apps/web/test/fakeApi.ts` opakování nenapodobuje.

### B6.3 Změny po souborech: inbox

`apps/api/src/platform/events.ts`
- `deliver` a `recordInbox` (`:181-189`, `:206-219`): místo textu výjimky se uloží řetězec ve tvaru typ, kód a identifikátor korelace, jen ze znaků písmena, číslice, tečka, podtržítko, dvojtečka a pomlčka, nejvýš 200 znaků. Typ je název třídy chyby nebo `DatabaseError`, kód je SQLSTATE nebo `code` chyby podle stejného pravidla jako `errorCode` (`erasure.ts:9-12`), jinak `handler_error`. Identifikátor korelace je nové id pokusu.
- Relay dostane logger. Chyba odběratele se zaloguje přes `logError` (`app.ts:42-50`) s názvem handleru, `event_id`, `correlation_id` události a stejným id pokusu, aby šlo z inboxu dohledat záznam v logu.

Nový sdílený modul `apps/api/src/platform/errors.ts` (návrh)
- Přesunout sem `errorCode` z `erasure.ts:9-12` a přidat funkci, která sestaví bezpečný řetězec pro inbox. Používají ji relay i účastník výmazu.

`apps/api/src/main.ts:41` a `apps/api/test/helpers.ts`
- Předat relay logger (`app.log`).

### B6.4 Změny po souborech: idempotence

Princip: tělo odpovědi se neukládá. Uloží se stav, povolené hlavičky a odkaz na záznam. Opakování znovu načte aktuální stav záznamu tou čtecí cestou, kterou má modul pro daný záznam, včetně oprávnění a rozsahu dat.

`apps/api/src/platform/modules.ts`
- Nový typ `ReplaySpec` pro operaci se zápisem a nové pole `replays` v `ModuleDefinition` (`:68-84`), klíčem je `operationId`. Spec má dvě části:
  - `ref`: z kontextu a výsledku zápisu vytáhne odkaz na záznam, tedy `resource_id` a volitelně `result_ids` (jen identifikátory a celá čísla, například `account_id`, `duplicate_candidate_ids` nebo `updated`)
  - čtení: buď `readOperation` s `operationId` čtecí operace z kontraktu, nebo funkce modulu, která podle odkazu vrátí `HandlerResult` stejného tvaru jako původní odpověď
- U 32 operací s čtecí operací v kontraktu spec jen odkáže na existující GET (například `createAccount` a `archiveAccount` na `getAccount`, operace podprocesů na `getProcess`). U 12 operací bez čtecí operace modul přidá interní čtecí funkci, která použije stejné sestavení odpovědi jako zápis.
- `checkRegistry` (`:86-116`) nehlídá kontrakt, proto úplnost hlídá architektonický test (B6.8).

`apps/api/src/platform/idempotency.ts`
- `StoredResponse` (`:5`) nahradit záznamem se stavem, povolenými hlavičkami, odkazem a u chybové odpovědi typem problému a klíčem textu.
- `store` (`:50-61`) přestane zapisovat `response_body`. Hodnoty odkazu ověří proti povolenému tvaru (UUID, kód ze znaků písmena, číslice, tečka, podtržítko, dvojtečka a pomlčka, nezáporné celé číslo) a jiný tvar odmítne chybou 500, aby se do tabulky nedostal volný text.
- `reserve` (`:23-48`) vrátí uložený záznam beze změny chování pro 422 a 409.
- Ukládané hlavičky: jen ty, které kontrakt u odpovědi deklaruje, kromě `ETag`. `ETag` se při opakování bere z aktuálního čtení. Dnes tedy nezůstane žádná.

`apps/api/src/app.ts`
- `handle` (`:217-228`): při prvním požadavku po zápisu zavolá `ref` ze spec operace a uloží odkaz. Při opakování:
  - uložený stav 2xx: ověří oprávnění čtecí operace stejně jako `deps.permissions.authorize` (`:148`), zavolá čtení v téže transakci se stejným `principal` a rozsahem dat a vrátí uložený stavový kód, aktuální tělo, aktuální `ETag` a `Idempotent-Replayed: true`. Pro složené odpovědi doplní pole z `result_ids`.
  - čtení vrátí 404 (záznam mezitím zmizel z rozsahu dat): vrátí 404 s `Idempotent-Replayed: true`.
  - uložená chybová odpověď: sestaví `ProblemError` z typu a klíče textu a přeloží ji jako dnes `localized` (`:232-240`), tedy v aktuálním jazyce uživatele.
- Řádek uložený starým podem během nasazení má `response_body` a nemá odkaz. Do vydání s druhou migrací (B6.6) ho `handle` vrátí jako dnes. Je to přechodová větev, druhé vydání ji odstraní.

`apps/api/src/platform/db.ts:35-44`
- Typ tabulky doplnit o nové sloupce. `response_body` zůstává v typu kvůli přechodu, po druhém vydání se z kódu nesmí zapisovat (hlídá to omezení z B6.6).

Moduly (`apps/api/src/modules/*/index.ts`)
- Každý modul doplní `replays` pro své operace s Idempotency-Key. Zvláštní případy:
  - `leads`, `createLead`: čtení přes `getLead`, `duplicate_candidate_ids` z `result_ids`.
  - `leads`, `convertLead`: čtení přes `getLead`, `account_id`, `contact_id`, `deal_id`, `transferred_process_ids` a `cancelled_process_ids` z `result_ids`.
  - `notifications`, `markAllNotificationsRead`: tělo jen z `result_ids` (`updated`), bez čtení.
  - `attachments`, `initAttachmentUpload`: verze ve stavu čekajícím na nahrání dostane novou předpodepsanou URL a `expires_at` pro tutéž verzi. Nový záznam nevznikne. Po dokončení nahrání viz otevřený bod B6-O3.
  - `privacy`, operace žádostí o výmaz: čtení přes `getErasureRequest`. Žádost osobní údaje nedrží (`apps/api/src/modules/privacy/index.ts:320-321`).

`apps/api/src/platform/scheduler.ts:85`
- Beze změny. Lhůta 24 hodin se nově uvede v kontraktu.

### B6.5 Změny po souborech: název obchodu

`apps/api/src/modules/deals/index.ts`
- `erase` (`:73-87`): u zasažených obchodů (hlavní kontakt z výmazu a obchody z konverze leadu z výmazu, stejná množina jako dnes) porovná název obchodu se jménem a příjmením subjektu a zahrnutých záznamů. Porovnání bez diakritiky a velikosti písmen (rozšíření `unaccent` už existuje, `apps/api/migrations/platform/0005_unaccent.sql`). Při shodě nahradí název hodnotou podle ADR-128, tedy názvem firmy obchodu, nikdy jménem osoby, zvýší `version` a `updated_at`. Výsledek doplní počet do `counts` (ADR-107), například pod klíčem `deal_names`.
- Opakované spuštění nic nezmění, protože nahrazený název už jméno neobsahuje (idempotence podle `apps/api/src/platform/modules.ts:56-58`).
- Jména kontaktů dodá `core` funkcí platformy nebo portem, jména leadů port, který vlastní `deals` a implementuje `leads` (ADR-139, úkol B5). Přímé čtení `core.contacts` nebo `leads.leads` z modulu deals je podle ADR-139 zakázané.
- Název firmy dodá `core` stejným způsobem.

### B6.6 Migrace

Vydání 1, nový soubor v `apps/api/migrations/platform` (pracovní název `0007_idempotency_ref.sql`):
- přidat do `platform.idempotency_keys` nulovatelné sloupce `resource_id` (text, kvůli kódům číselníků, jazyků a rolí), `result_ids` (jsonb), `problem_type` (text) a `problem_key` (text)
- aditivní, staré pody nové sloupce ignorují

Vydání 2, až všechny pody běží s kódem vydání 1 (pracovní název `0008_technical_stores_no_pii.sql`):
- vynulovat `platform.idempotency_keys.response_body` u všech řádků
- vynulovat `platform.inbox.last_error` u řádků, které neodpovídají novému tvaru
- přidat omezení CHECK, že `response_body` je null
- přidat omezení CHECK, že `last_error` je null nebo odpovídá tvaru z B6.3

Proč dvě vydání: omezení CHECK v prvním vydání by během rolling deploy shodilo každý POST na starých podech, které `response_body` ještě zapisují, a zápis inboxu ze starého relay. Sloupce `response_body` a `last_error` zůstávají, protože DROP COLUMN `migrate.ts:26` zakazuje. `last_error` dál slouží podle ADR-142, `response_body` zůstane trvale prázdný a hlídaný omezením. ADD CONSTRAINT a UPDATE `findDestructive` nezakazuje. Validace omezení projde celou tabulkou, obě tabulky jsou malé (24 hodin a 30 dní).

Název obchodu migraci nepotřebuje. Obchody vymazané před nasazením opraví `reapply-erasures` až po B12, nebo ruční nové uplatnění podle otevřeného bodu B6-O5.

### B6.7 Dopad na kontrakt a klienta apps/web

Kontrakt, nová verze `docs/api/crm-openapi-v1.22.yaml` (společně s B3, viz kapitola 0):
- Odstavec Hlavičky (`:102-103`) doplnit o pravidla idempotence: klíč platí 24 hodin pro uživatele a operaci. Stejný klíč se stejným požadavkem vrátí původní stavový kód a aktuální stav záznamu, jako by ho vrátila čtecí operace, s aktuálním `ETag` a hlavičkou `Idempotent-Replayed: true`. Pokud záznam už není v rozsahu dat uživatele, opakování vrátí 404 s touto hlavičkou. Chybovou odpověď opakování vrátí se stejným stavem a typem, text v aktuálním jazyce uživatele. Jiný požadavek pod stejným klíčem 422 `idempotency-key-reused`, běžící požadavek 409 `idempotency-in-progress`.
- Nová hlavička v `components/headers` (`IdempotentReplayed`) a odkaz na ni v odpovědích 2xx operací s `IdempotencyKey`. Mechanická změna 44 operací.
- Popisy `createLead`, `convertLead`, `markAllNotificationsRead` a `initAttachmentUpload` doplnit o to, co opakování vrátí (B6.4).
- Řádek changelogu v `info.description` pro verzi 1.22 s odkazem na ADR-142.
- Validace `openapi-spec-validator` podle `CLAUDE.md` a CI (`.github/workflows/ci.yml:77-79`, bere nejvyšší verzi automaticky).
- Změnit odkazy na soubor kontraktu: `Dockerfile:26`, `apps/api/src/platform/config.ts:45`, `apps/api/test/helpers.ts:23`, `apps/web/package.json:6`, `docs/ux/ux-ui.md:3`. `CLAUDE.md:12` a `:111` upraví vlastník.
- Schémata těl se nemění, takže generované typy se liší jen hlavičkou.

Klient `apps/web`:
- `useRecordChange.ts`: chování zůstává (klíč na pokus, výměna klíče po úspěchu), změní se význam těla. Po opakování tělo nese aktuální stav, `version` může být vyšší, než by vrátil původní zápis. `setQueryData` (`:25`) s ním je správně a další změna s ním nedostane 412. Opravit komentář `:7-10`.
- Nový stav: opakování může vrátit 404 s `Idempotent-Replayed`. `client.ts` (`:64-67`) ho dnes převede na `ApiError` jako každou chybu. Navrhuji v `ApiError` zpřístupnit příznak opakování z hlavičky a v `useRecordChange` pro tento případ ukázat text „změna se provedla, záznam už ale nemáte k dispozici“ místo obecné chyby. Text jako nový klíč v `i18n/messages/cs-CZ.json` (ADR-108).
- `ConvertDialog.tsx:50` dál dostane `account_id`, `contact_id` a `deal_id`, protože jdou z `result_ids`.
- `NotificationBell.tsx:42` dostane stejný počet `updated`.
- `attachments/upload.ts:22`: klíč na volání znamená, že web opakování `initAttachmentUpload` nepoužije. Chování z B6.4 je pro jiné klienty a pro případ, kdy web klíč začne držet.
- `pnpm --filter @crm/web gen:api` po změně cesty v `package.json:6`.
- `test/fakeApi.ts` opakování nenapodobuje, pro testy B6 to nevadí. E2E (ADR-134) beze změny.

Katalog událostí: beze změny.

### B6.8 Testy, které by nález odhalily

Integrační:
- `outbox.test.ts`: odběratel vyhodí chybu se jménem a e-mailem v textu. `last_error` je nesmí obsahovat a musí odpovídat tvaru. Dnes selže na `events.ts:187`.
- Nový `idempotency.test.ts`: založení kontaktu s klíčem, řádek `platform.idempotency_keys` převedený na text neobsahuje jméno, e-mail ani telefon a `response_body` je null. Dnes selže na `idempotency.ts:55`.
- Opakování po změně záznamu jiným uživatelem vrátí aktuální `version` a `ETag` a stavový kód původního zápisu (201 u založení). Dnes vrací starou kopii. Upravit `accounts.test.ts:64-73`, který dnes ověřuje jen shodu `id`.
- Opakování po odebrání záznamu z rozsahu dat vrátí 404 s `Idempotent-Replayed`.
- Opakování odmítnutí přílohy (`attachments/index.ts:209`) vrátí 422 se stejným typem.
- `convertLead` a `createLead` opakováním vrátí stejné identifikátory jako první odpověď.
- `privacy.test.ts`: kontakt založený s klíčem, celý výmaz přes všechny fáze, opakování vrátí anonymizovaný stav a v `platform.inbox` ani `platform.idempotency_keys` nezůstane jméno, e-mail ani telefon. Pokrývá kritérium backlogu a bod 5 testovacího plánu `docs/bezpecnost/threat-model.md:243`.
- Výmaz obchodu pojmenovaného příjmením kontaktu z výmazu: po fázi 3 nese název firmy, `counts` obsahuje počet, druhý běh nic nezmění. Obchod bez jména v názvu zůstane beze změny. Dnes název zůstane.
- Migrace vydání 2 nad daty se starým `response_body` a `last_error` projde a omezení pak odmítne zápis těla.

Unit:
- Sestavení řetězce pro inbox: chyba Postgresu, chyba s kódem, chyba s textem plným osobních údajů, nepovolené znaky.
- Ověření odkazu v `store`: UUID a kódy projdou, text s mezerou nebo zavináčem neprojde.

Architektonické (`apps/api/test/architecture.test.ts`):
- Každá implementovaná operace, která má v kontraktu `IdempotencyKey`, má v modulu `replays`. Čtecí operace ze spec existuje, je GET a implementuje ji tentýž modul.
- Žádný kód mimo `idempotency.ts` nezapisuje do `platform.idempotency_keys`.

Web (`apps/web/test`):
- `useRecordChange`: opakovaná odpověď s vyšší verzí nahradí cache. 404 s příznakem opakování ukáže nový text.

### B6.9 Kritéria přijetí

- `last_error` neobsahuje text výjimky a v logu je k němu záznam se stejným id pokusu.
- `response_body` je po vydání 2 u všech řádků null a omezení to vynucuje.
- Opakovaný požadavek vrátí aktuální stav záznamu s aktuálním `ETag` a hlavičkou `Idempotent-Replayed`, u složených odpovědí i původní identifikátory.
- Architektonický test hlídá, že každá operace s Idempotency-Key má čtení pro opakování.
- Kontrakt v1.22 prošel validátorem a popisuje chování opakování a lhůtu 24 hodin.
- Po výmazu nezůstane v inboxu ani idempotenci nic, co identifikuje subjekt (test).
- Název obchodu se jménem subjektu je po výmazu nahrazen podle pravidla, které schválí vlastník po stanovisku právníka.

### B6.10 Rizika

- Opakování vrací jiný obsah než původní odpověď. Klient, který z odpovědi zápisu čte hodnoty platné v okamžiku zápisu, uvidí hodnoty pozdější. Pro web je to výhoda, pro integrace je to změna chování, kterou kontrakt musí uvést.
- 12 interních čtecích funkcí je nový kód s vlastní kontrolou rozsahu dat. Chyba v něm by obešla ADR-28. Každá potřebuje test rozsahu.
- Druhé vydání se nesmí nasadit dřív, než všechny pody běží s vydáním 1. Pořadí musí hlídat release (ADR-117).
- Porovnání názvu obchodu se jménem je heuristika. Krátká příjmení dají falešné shody (název obchodu přijde o text), jména ve skloňovaném tvaru shodu nedají. Název firmy jako náhrada může u fyzické osoby podnikající pod svým jménem nést jméno, ADR-128 to přijímá.
- Část o názvu obchodu čeká na port z B5. Bez něj by se porušila ADR-139.

### B6.11 Odhad

5 až 8 MD (backlog 3 až 5, odhad backlogu nepočítal s 12 operacemi bez čtecí operace a se dvěma vydáními). Inbox a logování 0,5 až 1, idempotence v platformě 1 až 1,5, spec opakování ve 14 modulech 1,5 až 2,5, kontrakt v1.22 0,5, web 0,5 až 1, název obchodu 0,5 až 1 (po B5), testy jsou v položkách.

### B6.12 Otevřené body

- B6-O1: ADR-142 mluví o „identifikátoru vytvořeného záznamu“ v jednotném čísle. `createLead` a `convertLead` vracejí další identifikátory a `markAllNotificationsRead` počet. Zadání je ukládá v `result_ids`, protože nejsou osobními údaji. Vlastník potvrdí, že to odpovídá ADR-142, jinak se změní kontrakt odpovědí.
- B6-O2: ADR-142 nezmiňuje `request_hash`. Je to SHA-256 kanonického požadavku (`idempotency.ts:17-19`) a bez něj nejde odhalit jiný požadavek pod stejným klíčem. U požadavku s malým počtem možných hodnot jde otisk zkoušením zvrátit. Zadání ho ponechává 24 hodin. Vlastník potvrdí.
- B6-O3: Co vrátí opakování `initAttachmentUpload`, když verze už je dokončená. Návrh je 409 s typem `conflict` a novým klíčem textu `api.attachments.*`. Rozhodnutí patří do kontraktu v1.22.
- B6-O4: Pravidlo shody názvu obchodu se jménem (celé jméno, nebo i samotné příjmení, skloňování) a náhradní hodnota čekají na stanovisko právníka k ADR-59, jak ADR-142 sám uvádí. Do té doby zadání implementuje shodu celého příjmení jako slova.
- B6-O5: Zda se má anonymizace názvu obchodu zpětně uplatnit na výmazy dokončené před nasazením B6. ADR-142 to neřeší.
- B6-O6: Zda kontrakt má mít obchod s příznakem anonymizace názvu, podobně jako úkol s `anonymized_at` (ADR-128). ADR-142 to nevyžaduje.

---

## B10. Oprava katalogu událostí (ADR-61, ADR-75)

### B10.1 Cíl a ADR

ADR-61 (`docs/adr/adr-register.md:46`) zavádí katalog v `docs/events` jako zdroj pravdy o událostech. ADR-75 (`:60`) dovoluje do prvního nasazení producenta měnit v1 bez nové verze se zápisem do changelogu. Katalog sám slibuje, že id producentů doplní registr modulů (`docs/events/README.md:37`).

Cíl: sloupec producent uvádí id modulu z registru, příjemci odpovídají skutečným odběratelům v kódu a schváleným ADR a architektonický test hlídá, že se katalog a kód znovu nerozejdou.

### B10.2 Současný stav

- Producent je oblast, ne id modulu (`docs/events/README.md:37`, `:51-109`). Odchylky oblasti od modulu: N4 v `docs/architektura/registr-modulu.md:261-272`.
- Příjemci v katalogu, kteří událost v kódu neodebírají: N6 v `registr-modulu.md:277-293`.
- Události bez producenta v kódu: N5 v `registr-modulu.md:274-275`.
- Odběratelé v kódu (ověřeno grepem v commitu 555eef2):

| Handler | Modul | Odebírá |
|---|---|---|
| `leads.first_contact` | leads (`apps/api/src/modules/leads/index.ts:148-150`) | `activity.created` |
| `dedupe.detect` | dedupe (`apps/api/src/modules/dedupe/index.ts:106-108`) | `account.created`, `contact.created`, `lead.created` |
| `notifications.notify` | notifications (`apps/api/src/modules/notifications/index.ts:69-71`) | `process.assignee_changed`, `discount_approval.step_assigned`, `process.sla_breached`, `discount_approval.invalidated`, `privacy.erasure_decision_overdue`, `settings.role_change_requested` |
| `privacy.module_finished` | privacy (`apps/api/src/modules/privacy/index.ts:207-209`) | `privacy.erasure_module_finished` |
| `privacy.erasure_journal` | privacy (`privacy/index.ts:304-306`) | `privacy.erasure_completed` |
| `erasure:<id modulu>` | core, deals, leads, processes, tasks, activities, dedupe, attachments (`apps/api/src/platform/erasure.ts:17-21`) | `privacy.erasure_phase_started` |

- Testy shodu katalogu s kódem nehlídají. Validace událostí proti schématu běží jen se zapnutým `VALIDATE_EVENTS` (`apps/api/src/platform/config.ts:49`, `apps/api/src/platform/events.ts:39-61`) a ověřuje tvar, ne producenta ani příjemce.

### B10.3 Změny po souborech

`docs/events/README.md`
- `:3`: verze katalogu 0.8.
- `:37`: větu nahradit pravidlem: producent je id modulu z registru `apps/api/src/modules/index.ts`, kód platformy má id `platform`. Událost bez producenta v kódu nese id plánovaného modulu a poznámku „bez producenta“. Odebírané verze dál eviduje katalog, dokud vlastník nerozhodne o evidenci v registru (otevřený bod B10-O1).
- Tabulka `:51-109`: sloupec „Hlavní příjemci“ rozdělit na „Odběratelé v kódu“ (názvy handlerů z tabulky v B10.2) a „Plánovaní příjemci“ (fáze nebo ADR, například forecast F2). Synchronní vazby, které odběr nahrazují, jít do popisu, ne do příjemců.
- Changelog `:39-41`: položka 0.8 s výčtem oprav a odkazem na ADR-75. Schémata se nemění, nová verze událostí tedy nevzniká.

Producenti podle kódu:

| Události | Producent (id modulu) | Doklad |
|---|---|---|
| `account.created`, `account.updated`, `account.archived`, `account.merged` | core | `apps/api/src/modules/core/accounts.ts:76`, `:142`, `:175`, `core/merge.ts:33` |
| `contact.created`, `contact.updated`, `contact.archived`, `contact.merged` | core | `core/contacts.ts:106`, `:171`, `:191`, `core/merge.ts:47` |
| `lead.created`, `lead.status_changed`, `lead.converted`, `lead.merged` | leads | `leads/index.ts:244`, `:160`, `:320`, `:423`, `:144` |
| `deal.created`, `deal.stage_changed`, `deal.close_corrected`, `deal.amount_changed`, `deal.hold_changed`, `deal.owner_changed`, `deal.pipeline_changed` | deals | `deals/deals.ts:249`, `:505`, `:410`, `:396`, `:567`, `:389`, `:602`, úloha `deals/index.ts:55` |
| `deal.account_changed` | deals | `deals/index.ts:104` |
| `process.*` kromě `process.subject_changed`, `discount_approval.*` | processes | `processes/instances.ts:175`, `:301`, `:361`, `:394`, `processes/index.ts:60`, `:140`, `processes/discounts.ts:255`, `:365`, `:377`, `:407`, `:532` |
| `attachment.available`, `attachment.archived` | attachments | `attachments/index.ts:212`, `:266` |
| `activity.created` | activities | `activities/index.ts:153` |
| `org.assignment_changed`, `org.team_changed` | org | `org/index.ts:69`, `:306` |
| `settings.policies_changed`, `settings.mail_visibility_changed` | settings | `settings/index.ts:137`, `:178` |
| `settings.locale_changed` | i18n | `i18n/index.ts:184` |
| `settings.role_permissions_changed`, `settings.role_change_requested`, `settings.role_change_decided` | access | `access/index.ts:79`, `:181`, `:93` |
| `user.sensitive_access_changed` | platform | `apps/api/src/platform/users.ts:41` |
| `dedupe.records_linked`, `dedupe.link_updated`, `dedupe.link_removed` | dedupe | `dedupe/index.ts:101`, `:197`, `:193` |
| `privacy.*` kromě `privacy.erasure_module_finished` | privacy | `privacy/index.ts:147`, `:164`, `:178`, `:198`, `:270`, `:396`, `:425` |
| `privacy.erasure_module_finished` | každý modul s obsluhou výmazu přes společného účastníka | `apps/api/src/platform/erasure.ts:34-43` |
| `account.erp_linked`, `deal.line_items_changed`, `process.subject_changed`, `signature.envelope_status_changed`, `mailbox.sync_changed` | bez producenta (konektor ERP, deals, processes, konektor DocuSign, konektor M365) | N5 |

Úpravy příjemců (podle N6 a ADR):
- `settings.role_change_decided`, `user.sensitive_access_changed`, `privacy.erasure_failed`: odebrat notifikace, ADR-122 (`adr-register.md:107`) je mezi upozornění nezahrnuje. Alerting zůstane jako plánovaný příjemce bez odběratele.
- `settings.mail_visibility_changed`: odebrat zneplatnění cache v aktivitách, ADR-109 (`adr-register.md:94`) čte nastavení přímo z databáze.
- `settings.policies_changed`, `settings.role_permissions_changed`: zneplatnění cache nahrazuje pg_notify na kanálu `crm_settings` podle ADR-136, ne odběr události. Uvést v popisu.
- `account.merged`, `contact.merged`, `lead.merged`: sloučení řeší synchronně účastníci sloučení v téže transakci (`apps/api/src/platform/modules.ts:34-42`, ADR-68, ADR-82). Událost je oznámení, odběratel v kódu není.
- `deal.stage_changed`, `discount_approval.invalidated`, `process.started`, `process.finished`: brány a zneplatnění běží synchronně (ADR-72, `docs/events/README.md:31`). Odebrat procesy D8 a obchody jako příjemce, zůstává forecast F2 a notifikace podle tabulky v B10.2.
- `privacy.erasure_completed`: doplnit odběratele `privacy.erasure_journal` (ADR-133). Audit zapisuje modul privacy synchronně (`privacy/index.ts:167`), odebrat audit jako příjemce. Totéž `privacy.erasure_approved`.
- `privacy.erasure_phase_started`: odběratelé `erasure:<id>` pro osm modulů z tabulky v B10.2.
- `account.updated`, `contact.updated`: `dedupe` je neodebírá. Ponechat jako plánovaného příjemce jen s odkazem na ADR, jinak odebrat (otevřený bod B10-O2).
- Události s příjemcem úkoly (`deal.hold_changed`, `deal.owner_changed`, `process.stage_changed`, `process.transferred`, `process.assignee_changed`, `discount_approval.step_assigned`, `discount_approval.step_decided`, `process.subject_changed`): `tasks` odběr nemá (`apps/api/src/modules/tasks/index.ts:107-130`) a žádné ADR ho nepředepisuje. Viz B10-O3.
- `org.assignment_changed`, `org.team_changed`, `dedupe.*`, `account.archived`, `contact.archived`: odběratel v kódu není. Ponechat jen plánované příjemce, kteří mají oporu v ADR.

### B10.4 Migrace

Žádné.

### B10.5 Kontrakt a katalog

- Kontrakt se nemění.
- Katalog verze 0.8 podle B10.3. Pravidlo ADR-75 dovoluje změnu bez nové verze událostí, protože schémata `docs/events/schemas/*.json` zůstávají stejná a katalog je stále ve stavu návrh (`docs/events/README.md:5`).

### B10.6 Testy, které by nález odhalily

Architektonické (nový blok v `apps/api/test/architecture.test.ts`):
- Test načte tabulku z `docs/events/README.md` a registr `modules` z `apps/api/src/modules/index.ts:74`.
- Každý producent v tabulce je id modulu z registru nebo `platform`. Dnes selže na hodnotách „jádro“ a „nastavení“.
- Pro každého producenta se v adresáři `apps/api/src/modules/<id>` (nebo v `apps/api/src/platform` u `platform`) vyskytuje literál typu události. Dnes by selhal na `settings.role_permissions_changed` (N4).
- Množina dvojic handler a typ z `eventHandlersOf(modules)` se rovná množině dvojic ve sloupci „Odběratelé v kódu“. Dnes by selhal na `privacy.erasure_journal`, který katalog nezná (N6).
- Každý typ, který handler odebírá, je v katalogu a má schéma v `docs/events/schemas/`.
- Řádky „bez producenta“ nemají v kódu žádný literál typu. Kdo producenta doplní, musí opravit katalog.

Unit ani integrační testy nejsou potřeba.

### B10.7 Kritéria přijetí

- Sloupec producent obsahuje jen id modulů z registru, `platform` nebo id plánovaného modulu s poznámkou bez producenta.
- Odběratelé v katalogu se shodují s kódem a architektonický test to hlídá.
- Příjemci, kteří odporují ADR-109, ADR-122, ADR-133 nebo ADR-136, jsou opravení.
- Changelog 0.8 je zapsaný. `check-jsonschema` v CI (`.github/workflows/ci.yml:81`) prochází beze změny.

### B10.8 Rizika

- Test, který hledá literál typu ve zdrojích, je statický a nepozná typ sestavený za běhu. Dnes se typy sestavují jen jako literály, pravidlo je nutné zapsat do katalogu.
- Rozdělení sloupce příjemců mění formát tabulky, na který se odkazují jiné dokumenty čísly řádků (například `registr-modulu.md`). Odkazy zastarají.

### B10.9 Odhad

1,5 až 2 MD (backlog 1 až 2). Katalog 0,5 až 1, architektonický test 1.

### B10.10 Otevřené body

- B10-O1: Zda registr modulů má evidovat publikované události a odebírané verze (N4, `registr-modulu.md:315`). Katalog na `:28` s evidencí v registru počítá, žádné ADR o tom nerozhodlo.
- B10-O2: Má `dedupe` odebírat `account.updated` a `contact.updated`, jak katalog uvádí? ADR-83 a ADR-68 změny záznamů jako spouštěč detekce nezmiňují.
- B10-O3: Má modul `tasks` reagovat na události obchodu a podprocesů? Katalog to uvádí u osmi událostí, ADR to nepředepisuje a připomínky pozastavení řeší úloha `tasks.hold_reminders` (ADR-84).

---

## B12. Deník výmazů v odděleném umístění (ADR-133)

### B12.1 Cíl a ADR

ADR-133 (`docs/adr/adr-register.md:118`) ukládá dokončený výmaz do deníku `erasure-journal/` mimo databázi. Prefix nesmí mít pravidlo mazání a v produkci má mít verzování nebo Object Lock. Příkaz `reapply-erasures` po obnově uplatní všechny výmazy z deníku.

Nález O12 (`docs/bezpecnost/threat-model.md:210`): deník je ve stejném bucketu jako přílohy, API k němu má stejné statické klíče s právem zápisu a mazání a položky se čtou bez ověření schématu. Hrozba T28 (`threat-model.md:167`): po obnově se osobní údaje vrátí, protože deník chybí, je neúplný nebo ho někdo upravil.

Cíl: deník je v odděleném bucketu s vlastními klíči, API do něj smí jen zapisovat bez mazání, `reapply-erasures` čte vlastními klíči jen pro čtení a každou položku před použitím ověří proti schématu.

### B12.2 Současný stav

- Zápis: odběratel `privacy.erasure_journal` (`apps/api/src/modules/privacy/index.ts:303-313`) volá `storage.putText` s klíčem `erasure-journal/<id žádosti>.json` (`apps/api/src/platform/erasure.ts:74-80`). `createPrivacyModule` dostává úložiště příloh (`privacy/index.ts:299`, `apps/api/src/modules/index.ts:56`).
- Čtení: `reapplyErasures` (`erasure.ts:96-124`) vypíše prefix, každý objekt přečte a předá `JSON.parse` bez ověření (`erasure.ts:105-107`). Neověří ani shodu klíče s `request_id` v obsahu.
- Jedno úložiště: `s3Storage(config.s3)` v `apps/api/src/main.ts:21` a `apps/api/src/reapply-erasures-cli.ts:11`. Konfigurace jednoho bucketu `apps/api/src/platform/config.ts:53-60`. Klíče `deploy/base/externalsecret.yaml:19-26` z `crm/storage`. Bucket na prostředí v `deploy/overlays/*/kustomization.yaml:19`.
- Rozhraní `ObjectStorage` (`apps/api/src/platform/storage.ts:7-19`) má i `delete` a `copy`. Modul přílohy dostává totéž rozhraní (`apps/api/src/modules/attachments/index.ts:92`), technicky tedy dosáhne i na deník.
- `putText` (`storage.ts:61-63`) neposílá kontrolní součet a klient má `requestChecksumCalculation` WHEN_REQUIRED (`storage.ts:32`).
- Lokální S3Mock zakládá jen bucket `crm` (`compose.yaml`).
- Runbook spouští `reapply-erasures` se stejným tajemstvím jako API (`docs/provoz/obnova-ze-zalohy.md:14`) a požadavky na úložiště má na `:20-21`.
- `reapply-erasures` potřebuje i úložiště příloh, protože obsluha výmazu příloh maže objekty (`attachments/index.ts:109-111`, `:143`).

### B12.3 Změny po souborech

`apps/api/src/platform/erasure.ts`
- Nová úzká rozhraní `ErasureJournalWriter` (zápis položky) a `ErasureJournalReader` (výpis a čtení), místo `Pick<ObjectStorage, ...>`. Modul ani nástroj tak nedostane `delete` ani `copy`.
- `reapplyErasures` (`:96-124`): nejdřív načte a ověří všechny položky. Ověření: schéma položky (JSON Schema 2020-12, Ajv je už závislost `apps/api/package.json`), shoda klíče objektu s `journalKey(request_id)`, typy záznamů jen contact a lead podle `ErasureRecord` (`apps/api/src/platform/modules.ts:47`), platné `completed_at`. Platné položky uplatní jako dnes. Neplatné vypíše jen klíčem a důvodem, bez obsahu, a vrátí je v souhrnu.
- `ERASURE_JOURNAL_PREFIX` zůstane jako cesta uvnitř nového bucketu, aby názvy objektů odpovídaly ADR-133 a runbooku.

Nové schéma položky deníku
- Soubor JSON Schema 2020-12 s `additionalProperties: false` a příkladem v `examples`, aby ho validoval stejný krok CI jako schémata událostí. Umístění navrhuji `docs/provoz/schemas/erasure-journal-entry.v1.json` a do image ho kopírovat stejně jako `docs/events/schemas` (`Dockerfile:27`). Krok CI `check-jsonschema` (`.github/workflows/ci.yml:81`) rozšířit o nový adresář.

`apps/api/src/platform/config.ts`
- Nový blok `erasureJournal` s vlastním bucketem a klíči z proměnných `ERASURE_JOURNAL_S3_BUCKET`, `ERASURE_JOURNAL_S3_ACCESS_KEY_ID` a `ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY`, endpoint a region převezme z `s3`, pokud nejsou zadané. Bucket je povinný. Start skončí chybou, když se bucket deníku rovná bucketu příloh.

`apps/api/src/platform/storage.ts`
- Továrny na zapisovač a čtenář deníku nad klientem S3 s konfigurací deníku. Zapisovač má jen PutObject s kontrolním součtem SHA-256 (ADR-129) a HeadObject, čtenář ListObjectsV2 a GetObject.

`apps/api/src/modules/privacy/index.ts`
- `createPrivacyModule` (`:299`) dostane `ErasureJournalWriter` místo `Pick<ObjectStorage, 'putText'>`. Odběratel `privacy.erasure_journal` (`:303-313`) se jinak nemění.

`apps/api/src/modules/index.ts`
- `ModuleDeps` (`:34`) doplnit o zapisovač deníku a předat ho jen modulu privacy (`:56`). `noStorage` (`:60-69`) doplnit o odpovídající prázdný zapisovač pro nástroje, které moduly jen registrují.

`apps/api/src/main.ts:21` a `apps/api/src/reapply-erasures-cli.ts:11-15`
- API vytvoří zapisovač z konfigurace deníku. `reapply-erasures` vytvoří čtenář z konfigurace deníku a úložiště příloh jako dnes. Konec s nenulovým kódem, když je některá položka neplatná.

`deploy/`
- `deploy/base/externalsecret.yaml`: klíče zapisovače z nové položky správce klíčů (například `crm/erasure-journal-writer`) do tajemství `crm-api` a nové ExternalSecret pro čtenáře (například `crm/erasure-journal-reader`) pro Job `reapply-erasures`. Klíče čtenáře nesmí být v tajemství `crm-api`.
- `deploy/overlays/*/kustomization.yaml`: `ERASURE_JOURNAL_S3_BUCKET` pro dev, staging a prod vedle `S3_BUCKET` (`:19`).

`compose.yaml`
- S3Mock založí i bucket deníku (proměnná `COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS`). Integrační testy dostanou název bucketu deníku vedle `TEST_S3_ENDPOINT`.

`docs/provoz/obnova-ze-zalohy.md`
- `:7`: deník je v odděleném bucketu. `:14`: Job `reapply-erasures` s tajemstvím čtenáře a tajemstvím pro úložiště příloh, ne s tajemstvím `crm-api`. Postup pro neplatnou položku: aplikaci nepustit k provozu, obnovit předchozí verzi objektu z verzovaného bucketu a spustit znovu. `:20-21`: požadavky na bucket deníku: bez pravidla životního cyklu, Object Lock nebo verzování v produkci, politika zapisovače bez DeleteObject a bez práva obejít retenci, čtenář jen GetObject a ListBucket, žádný přístup z prohlížečů ani CORS.

`CLAUDE.md` (řádek o prefixu `erasure-journal/` v externích závislostech): upraví vlastník.

### B12.4 Migrace

Žádné. Deník je mimo databázi.

Převod existujících položek ze starého prefixu `erasure-journal/` v bucketu příloh do nového bucketu: jednorázový krok podle runbooku před prvním nasazením (kopie, kontrola počtu proti žádostem `completed` v `privacy.erasure_requests`). Pokud žádné produkční prostředí ještě neběží, krok se týká jen dev a staging.

### B12.5 Kontrakt a katalog

- Kontrakt se nemění.
- Katalog se nemění. Odběratele `privacy.erasure_journal` doplní B10.

### B12.6 Testy, které by nález odhalily

Unit (`reapplyErasures` s čtenářem v paměti):
- Položka s chybějícím polem, s polem navíc, s typem záznamu mimo contact a lead nebo s klíčem, který nesedí s `request_id`, se neuplatní, souhrn ji vrátí a nástroj skončí chybou. Dnes `JSON.parse` na `erasure.ts:107` vše přijme.
- Platné položky vedle neplatné se uplatní v pořadí `completed_at` s auditem `privacy.erasure_reapplied`.
- Nevalidní JSON nezastaví čtení ostatních položek.

Integrační (S3Mock se dvěma buckety):
- Dokončený výmaz zapíše položku do bucketu deníku a v bucketu příloh pod `erasure-journal/` nic není. Dnes selže, zápis jde do bucketu příloh.
- `reapply-erasures` s čtenářem přečte deník a uplatní výmaz po simulované obnově (záznam vrácený do neanonymizovaného stavu). Navazuje na existující testy v `apps/api/test/privacy.test.ts` a `storage.test.ts`.
- Konfigurace se stejným bucketem pro přílohy a deník zastaví start.

Architektonické:
- Zapisovač deníku smí importovat jen `apps/api/src/modules/privacy` a vstupní body `main.ts`, čtenář jen `reapply-erasures-cli.ts`. Test prochází importy v `apps/api/src`. Dnes je deník dostupný přes `ObjectStorage` každému modulu, který úložiště dostane.

Ruční ve staging (bod 7 testovacího plánu `threat-model.md:245`):
- Klíči zapisovače nejde objekt smazat ani přepsat uzamčenou verzi. Klíči čtenáře nejde zapisovat. Klíči API příloh nejde do bucketu deníku vůbec. S3Mock práva klíčů neověří, proto jen ručně.

### B12.7 Kritéria přijetí

- Deník je v odděleném bucketu, API k němu má klíče jen pro zápis bez mazání, `reapply-erasures` klíče jen pro čtení.
- Každá položka se před uplatněním ověří proti schématu a shodě klíče. Neplatná položka zastaví puštění aplikace k provozu podle runbooku.
- Schéma položky je v repozitáři a CI ho validuje.
- Runbook a overlay všech prostředí odpovídají novému uspořádání.
- Ruční kontrola práv ve staging je zapsaná.

### B12.8 Rizika

- Object Lock se v S3 zapíná pro celý bucket, proto ho samostatný bucket vůbec umožní. Zda zvolené úložiště z ADR-106 (spravované S3, Ceph RGW, SeaweedFS) Object Lock a politiku per klíč podporuje, je nutné ověřit před nasazením.
- Zápis do bucketu s Object Lock může u některých úložišť vyžadovat kontrolní součet. Dnešní `putText` ho neposílá (`storage.ts:61-63`), nový zapisovač ho posílat musí. Ověřit na zvoleném úložišti.
- Ověření schématu nepozná podvrženou položku se správným tvarem a cizími id záznamů. Proti tomu chrání jen práva zápisu a verzování. Zbytkové riziko zůstává pro držitele klíče zapisovače.
- Položka, která do deníku nedošla, zůstane chybět. Kryje to alert na dead letter z B1 (P3 v `threat-model.md:223`), ne B12.

### B12.9 Odhad

3 až 4 MD (backlog 2 až 3, navíc je převod existujících položek, nasazení a runbook). Rozhraní a konfigurace 1, ověření schématu a reapply 0,5 až 1, deploy a runbook 0,5 až 1, testy 1.

### B12.10 Otevřené body

- B12-O1: ADR-133 výslovně říká „v úložišti příloh mimo databázi“ a o oddělených klíčích nerozhoduje. Oddělený bucket s vlastními klíči je pořád ve stejné službě S3, ale threat model sám uvádí, že ochranu deníku klíči oddělenými od API má rozhodnout nové ADR (`threat-model.md:272`). Před implementací doporučuji krátké ADR, které ADR-133 upřesní o samostatný bucket, klíče zapisovače a čtenáře a ověření schématu.
- B12-O2: Konfigurace bucketů a politik klíčů není v repozitáři (`threat-model.md:177`). Kdo bucket a klíče zakládá a kde je jejich definice, z repozitáře zjistit nejde.
- B12-O3: Threat model doporučuje pravidelné porovnání dokončených žádostí s deníkem (`threat-model.md:167`). ADR-133 ho nepožaduje a zadání ho nezahrnuje. Rozhodne vlastník.

---

## Souhrn odhadů

| Úkol | Backlog | Zadání | Rozdíl |
|---|---|---|---|
| B1 | 2 až 4 | 3 až 4 | cílené doručení přehrané události, alert a postup |
| B6 | 3 až 5 | 5 až 8 | 12 operací bez čtecí operace, dvě vydání, kontrakt a web |
| B10 | 1 až 2 | 1,5 až 2 | architektonický test shody |
| B12 | 2 až 3 | 3 až 4 | převod položek, deploy, runbook |
| Celkem | 8 až 14 | 12,5 až 18 | |

## Souhrn otevřených bodů

| Id | Bod | Kdo rozhodne |
|---|---|---|
| B1-O1 | Kde se spravují alerty, repozitář žádné nemá | vlastník |
| B1-O2 | Alert na stáří dead letter podle katalogu, nebo jen na počet podle ADR-135 | vlastník |
| B6-O1 | `result_ids` pro složené odpovědi proti jednotnému číslu v ADR-142 | vlastník |
| B6-O2 | Ponechání `request_hash` 24 hodin | vlastník |
| B6-O3 | Odpověď opakování `initAttachmentUpload` po dokončení nahrání | vlastník, kontrakt v1.22 |
| B6-O4 | Pravidlo shody a náhrada názvu obchodu | právník k ADR-59, vlastník |
| B6-O5 | Zpětné uplatnění na dřívější výmazy | vlastník |
| B6-O6 | Příznak anonymizace názvu obchodu v kontraktu | vlastník |
| B10-O1 | Evidence publikovaných událostí v registru modulů | vlastník, nové ADR |
| B10-O2 | Odběr `account.updated` a `contact.updated` v dedupe | vlastník |
| B10-O3 | Odběry modulu tasks | vlastník |
| B12-O1 | Oddělený bucket a klíče jdou nad text ADR-133, doporučeno nové ADR | vlastník |
| B12-O2 | Správa bucketů a politik klíčů mimo repozitář | vlastník, provoz |
| B12-O3 | Pravidelné porovnání žádostí s deníkem | vlastník |
