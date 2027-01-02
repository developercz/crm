# Registr modulů CRM

Stav ke snapshotu větve `test/e2e`, commit 555eef2. Dokument popisuje skutečný kód. Cesty jsou relativní ke kořeni repozitáře. Čísla řádků platí pro tento commit.

## 1. Úvod

### Co je registr

Registr modulů je seznam objektů typu `ModuleDefinition` (ADR-33, `docs/adr/adr-register.md:18`). Modulární monolit z něj při startu skládá trasy API, odběratele událostí, plánované úlohy, metriky, poskytovatele hledání, účastníky sloučení a plán výmazu.

- Typ `ModuleDefinition` a kategorie modulů: `apps/api/src/platform/modules.ts:11-12` a `:68-84`. Pole: `id`, `category`, `dependsOn`, `migrations`, `personalData`, `erasurePhase`, `operations` a nepovinně `eventHandlers`, `scopeExceptions`, `mergeParticipant`, `jobs`, `erase`, `gauges`, `search`.
- Seznam modulů: `apps/api/src/modules/index.ts:36-57` (`createModules`). Moduly `search` a `privacy` vznikají až nad seznamem ostatních modulů, protože z něj skládají poskytovatele hledání a plán výmazu (`apps/api/src/modules/index.ts:55-56`).
- Kontrola registru `checkRegistry`: `apps/api/src/platform/modules.ts:86-116`. Běží při startu aplikace a neplatný registr start zastaví (`apps/api/src/app.ts:53-54`).
- Pořadí migrací `migrationOrder` podle závislostí: `apps/api/src/platform/modules.ts:119-132`, použito v `apps/api/src/migrate-cli.ts:10`.
- Spojení registru s během: trasy `apps/api/src/app.ts:108-133`, odběratelé událostí a úlohy `apps/api/src/main.ts:41-43`, účastníci výmazu `apps/api/src/platform/erasure.ts:59-61`.

### Jak se přidává modul bez výpadku

Podle ADR-33, ADR-34, ADR-35, ADR-36, ADR-61, ADR-75, ADR-103 a `CLAUDE.md:27`, `CLAUDE.md:96`, `CLAUDE.md:105`:

1. Modul vytvoří `ModuleDefinition` v `apps/api/src/modules/<id>/index.ts` a zaregistruje se v `apps/api/src/modules/index.ts`.
2. Migrace jsou v `apps/api/migrations/<id>` v čistém SQL, jen aditivní a online (ADR-103, `docs/adr/adr-register.md:88`). Destruktivní příkazy odmítá `findDestructive` (`apps/api/src/platform/migrate.ts:24-35`). Migrace běží před novou verzí jako hook PreSync (`deploy/base/migrate-job.yaml:7`) a potom rolling deploy.
3. Vlastní schéma v Postgresu, cizí klíče jen do jádra (ADR-35, `docs/adr/adr-register.md:20`).
4. Operace jen z kontraktu `docs/api/crm-openapi-v1.21.yaml`. Operace mimo kontrakt nebo implementovaná dvěma moduly zastaví start (`apps/api/src/app.ts:108-115`), trasa mimo kontrakt také (`apps/api/src/app.ts:78-83`).
5. Události podle katalogu `docs/events/README.md` se schématem v `docs/events/schemas/` (ADR-36, ADR-61, ADR-75).
6. Modul s osobními údaji má `erasurePhase` a idempotentní `erase` (ADR-67, ADR-107). Hledatelný typ registruje poskytovatele v `search` (ADR-112).
7. Každý modul má kill switch pod klíčem `module.<id>` bez změny kontraktu (ADR-34, ADR-137). Nový modul tedy může jít do produkce vypnutý a zapne se v nastavení bez nasazení. Viz kapitola Feature flagy a kill switch.
8. Každá implementovaná operace s parametrem Idempotency-Key má v `replays` opakování (ADR-142): `ref` vytáhne z odpovědi odkaz na záznam (jen identifikátory, kódy a čísla) a `read` je buď operationId čtecí operace GET téhož modulu s parametrem cesty id (`replayById`), nebo vlastní čtení modulu s kontrolou rozsahu dat. Složenou odpověď skládá `compose` z aktuálního čtení a `result_ids`. Bez opakování aplikace nenaběhne (`checkReplays` v `apps/api/src/platform/idempotency.ts`). Vlastní čtení mají activities, views, notifications, dedupe, settings, i18n a attachments (`initAttachmentUpload` vydá novou URL pro čekající verzi).

### Co hlídají architektonické testy

Soubor `apps/api/test/architecture.test.ts`:

| Test | Řádky | Co ověřuje |
|---|---|---|
| registr je platný a acyklický | 22-24 | `checkRegistry(modules)` bez chyb: známé závislosti, acyklický graf `dependsOn`, osobní údaje mají fázi i obsluhu výmazu, obsluha výmazu má fázi, typ hledání má jeden modul |
| odhalí cyklus závislostí | 26-28 | detekce cyklu na umělém registru |
| modul s osobními údaji musí mít fázi výmazu | 30-34 | chybové hlášky pro chybějící fázi nebo obsluhu výmazu |
| migrace závislosti běží dřív | 36-38 | pevné pořadí migrací `platform, i18n, org, settings, core, deals, leads, processes, tasks, access, activities, dedupe, attachments, views, notifications, privacy` |
| hledání pokrývá právě typy z kontraktu | 40-46 | `SEARCH_TYPES` odpovídá výčtu `SearchType` v kontraktu a každý typ má jeden modul (ADR-112) |
| porty modulů | | `checkRegistry` nad umělým registrem: port bez implementace, implementace bez závislosti na vlastníkovi, víc implementací, port bez vlastníka, vlastník neodpovídá tokenu, duplicitní vlastník, zpožděný rozlišovač (ADR-139) |
| každá implementovaná operace je v kontraktu | 48-50 | jen směr modul → kontrakt |
| žádná migrace neobsahuje destruktivní příkaz | 54-58 | `findDestructive` nad všemi migracemi (ADR-34, ADR-103) |
| kontrola pozná destruktivní příkazy | 60-65 | DROP COLUMN, ALTER COLUMN TYPE, RENAME |
| opakování podle klíče idempotence (ADR-142) | | `checkReplays` nad registrem bez chyb, opakování mají právě implementované operace s Idempotency-Key, čtení bez `compose` vrací stejné schéma jako zápis, umělé registry dokazují hlášky, do `platform.idempotency_keys` zapisuje jen `idempotency.ts` a úklid jen maže |

Pravidla oprávnění podle ADR-94 testuje `apps/api/test/contract.test.ts:9-37`.

Architektonický test navíc podle ADR-139 syntakticky prochází všechny zdroje v `apps/api/src` (parser z `typescript5`, pomocné funkce v `apps/api/test/arch-scan.ts`) a hlídá:

- import z modulu do jiného modulu, který není v `dependsOn` (hláška nese modul, cíl, soubor a řádek),
- cyklus v grafu importů mezi moduly,
- import z modulů v kódu platformy,
- import čehokoli jiného než definice nebo továrny modulu v `apps/api/src/modules/index.ts`, takže se nedá vrátit ruční injekce implementací,
- že každý port má právě jednu implementaci v modulu, který má vlastníka v `dependsOn` a skutečně z něj importuje,
- odkaz na tabulku cizího schématu v řetězcovém literálu, šabloně `sql` nebo indexovaném typu. Moduly smějí jen své schéma, platforma, registr, spuštění a nástroje jen schéma `platform`, výjimka je `platform/db.ts`,
- že každá funkce, která zapisuje do `platform.role_permissions`, `settings.policies` nebo `platform.feature_flags` (zápis Kysely i text SQL), volá ve stejné funkci `settingsChanged`, takže změna zneplatní cache ve všech podech (ADR-136),
- že moduly nevolají globální `fetch` (ani `globalThis.fetch`), síť volají jen přes bránu odchozích volání platformy `OutboundGateway` (`apps/api/src/platform/outbound.ts`, ADR-163), a že klienta Redisu importuje jen `platform/quota.ts` a `platform/outbound.ts`,
- že každá operace mimo inbound deklaruje odpověď 429 s hlavičkou Retry-After a inbound operace ji nemají (ADR-163).

Umělé zdroje v testu dokazují, že každé porušení test pozná. Mez: jméno tabulky složené za běhu z proměnných test nezachytí, proto se píše jen jako literál.

Feature flagy (ADR-137, ADR-151) hlídá test:

- nevypnutelné moduly `platform`, `audit`, `access`, `settings`, `privacy`, `org`, `i18n`, `inbound`, `core`, `deals`, `leads`, `processes` a `dedupe` existují v registru, modul každého funkčního flagu z `x-feature-catalog` je registrovaný a schopnosti flagů i modulů (`provides`) jsou v katalogu schopností (`checkFeatures`, běží i při startu aplikace),
- závislosti modulů pro kill switch zahrnují `dependsOn` i implementace portů, které modul používá, a jsou symetrické se seznamem závislých modulů (ADR-155),
- každý modul má kill switch a funkční flagy odpovídají katalogu kontraktu,
- odpověď 503 v kontraktu mají právě operace modulů, které lze vypnout. Operace nevypnutelných modulů ji nemají (kromě selhání auditu odmítnutí u `x-audit-denied`) a inbound operace také ne (ADR-155),
- každý odběratel a každá úloha nese modul z registru, úloha patří modulu podle prefixu názvu a příznak „běží vždy“ mají právě účastníci výmazu.

Test nehlídá, že každá operace kontraktu má implementaci. Viz N9.

### Klasifikace sloupců pro anonymizaci a druhy konfigurace (ADR-211, ADR-213)

- Každý modul se schématem nese v registru `anonymization`: textové a JSON sloupce svého schématu jako osobní se strategií náhrady, nebo bezpečné, a technické tabulky k vyprázdnění. Schéma platform klasifikuje `PLATFORM_ANONYMIZATION`. Test `apps/api/test/anonymize.test.ts` nad migrovanou databází selže na sloupci bez klasifikace i na klasifikaci neexistujícího sloupce. Nástroj `anonymize-cli` podle toho přepíše kopii databáze pro sandbox.
- Modul, který vlastní konfiguraci, ji dodává do balíčku přes `configKinds` (export do tvaru balíčku se stabilními klíči, zápis přes vlastní operace, archivace, nekompatibilní změny, citlivá část) a převod id na klíče přes `configRefs`. Modul config cizí schéma nečte a na vlastnících nezávisí, stejně jako reporty se zdroji entit.

### Porty (ADR-139)

Port je pojmenované rozhraní vlastněné modulem, který cizí chování potřebuje. Implementuje ho jiný modul, který proto závisí na vlastníkovi. Porty jsou povinné a jejich implementace se rozlišuje zpožděně z registru, takže chybějící implementace zastaví start (`checkRegistry`) a tiché náhradní chování neexistuje.

| Port | Vlastník | Implementuje |
|---|---|---|
| `deals.gate_evaluator`, `deals.gate_status`, `deals.approvals` | `deals` | `processes` |
| `deals.converted_deals` | `deals` | `leads` |
| `leads.processes` | `leads` | `processes` |
| `leads.duplicates` | `leads` | `dedupe` |
| `platform.policy_store` | `platform` | `settings` |
| `platform.team_membership` | `platform` | `org` |
| `platform.inbound_store` | `platform` | `inbound` |

Kvóty (ADR-163) nejsou port ani modul. Příchozí kvótu kontroluje platforma v `apps/api/src/app.ts` hned po ověření tokenu (`InboundQuota` v `apps/api/src/platform/quota.ts`), cenu operace bere z `x-quota-cost` kontraktu. Denní stropy dostávají moduly v kontextu požadavku jako `ctx.dailyQuota` (`apps/api/src/platform/quota-daily.ts`), první použití je `getEmailBody` modulu activities. Bránu odchozích volání `OutboundGateway` předává registr modulů konektorům v `ModuleDeps.outbound` (`apps/api/src/modules/index.ts`), první použití jsou adaptéry modulu import. Redis (Valkey) používá jen platforma, výpadek Redisu modul nevypíná a stav modulů neovlivňuje.
| `processes.subject_attachments` (volitelný) | `processes` | `attachments` |
| `activities.attachment_counts` (volitelný) | `activities` | `attachments` |
| `platform.currency_conversion` (volitelný) | `platform` | `fx` |
| `platform.integration_clients` (volitelný) | `platform` | `integrations` |
| `privacy.erasure_participants` (volitelný) | `privacy` | `integrations` |

Volitelný port (`definePort(..., { optional: true })`) implementuje vypnutelný modul, bez kterého vlastník běží dál. Do závislostí pro kill switch se nepočítá a vlastník před voláním ověří `ctx.features.moduleEnabled(ports.implementer(port))`. `processes.subject_attachments` čte posuzovanou verzi smlouvy pro právní kontrolu se sdíleným zámkem řádku. S vypnutým modulem `attachments` vrací spuštění `legal_review` 409 a ostatní podprocesy běží (C8). `activities.attachment_counts` dává počet dostupných dokumentů aktivit pro `attachment_count` v seznamu aktivit, s vypnutým modulem `attachments` pole chybí. Volitelný port upřesňuje ADR-155 bod 1 a čeká na nový ADR. `platform.currency_conversion` dává modulu `reports` činitele přepočtu měn z kurzů ČNB (ADR-183, ADR-186). Vlastní ho platforma, ne reports, aby ani jeden z vypnutelných modulů `reports` a `fx` neblokoval vypnutí druhého. S vypnutým `fx` vrací report, který potřebuje přepočet, 409 a ostatní reporty běží.

Zdroje reportů (ADR-183): moduly v registru dodávají `reportSources` (zdroj entity s výrazy polí nad vlastním schématem a filtrem rozsahu dat) a `reportLookups` (popisky odkazů). `core` dodává firmy, kontakty a popisky firem, kontaktů a subjektů, `leads` leady, `deals` obchody a popisky obchodů, fází a pipeline, `activities` aktivity, `tasks` úkoly a `settings` popisky důvodů z číselníků. Modul `reports` je dostane jako data od registru stejně jako `search` poskytovatele hledání a žádné cizí schéma nečte. Shodu zdrojů s `x-report-catalog` kontraktu kontroluje při startu `checkReportSources` (`apps/api/src/platform/reports.ts`), shodu se skutečnými sloupci a filtr rozsahu dat každé entity `apps/api/test/report-catalog.test.ts`. Filtr přes odkaz (ADR-187) skládá modul `reports` jako poddotaz nad zdrojem odkazované entity z registru (`referenceIds`), tedy z výrazů a filtru rozsahu dat modulu, který entitu vlastní, a cizí schéma ani tak nečte.

Přijetí operace (ADR-191): modul může v registru uvést `admission` podle operationId. Platforma ho zavolá po ověření oprávnění, kill switchi a validaci a před transakcí operace, takže čekání na omezený zdroj podu nedrží spojení hlavního poolu. Přijetí vrací uvolnění, které platforma zavolá po skončení operace, nebo odmítne 429. Používá ho jen `reports` pro pool reportů.

Zneplatnění cache oprávnění a politik ve všech podech (ADR-136): změna zavolá v téže transakci `settingsChanged` (`apps/api/src/platform/settings-version.ts`), která zvýší `platform.settings_version` a pošle `pg_notify` na kanál `crm_settings`. Zápis oprávnění rolí to dělá uvnitř `writeRolePermissions`, modul `settings` při změně politik. Každý pod drží `SettingsListener` (`apps/api/src/platform/settings-listener.ts`) s vlastním spojením mimo pool, který na notifikaci, po každém připojení a při rozdílu verze z kontrolního dotazu zahodí cache oprávnění, politik a feature flagů.

Tabulky schématu `platform` (`role_permissions`, `settings_version`, `feature_flags`, `custom_fields`, `custom_value_history`, `validation_rules`, `lead_conversion_mapping`, `user_preferences`, `users`, `audit_events`) čtou a zapisují moduly `access`, `settings`, `i18n`, `org` a `audit` jen přes funkce platformy v `apps/api/src/platform/permissions.ts`, `features.ts`, `custom-fields.ts`, `validation-rules.ts`, `conversion-mapping.ts`, `users.ts` a `audit.ts`.

Vlastní pole (ADR-196 až ADR-199): metadata v `platform.custom_fields` spravuje modul `settings` přes funkce platformy v `apps/api/src/platform/custom-fields.ts`, hodnoty drží moduly `core` (firmy, kontakty), `leads` a `deals` ve sloupci `custom` vlastního schématu. Obsluha operace s rozšířením `x-custom-fields` ověří hodnoty přes `ctx.customFields.prepare` v transakci zápisu a platforma po operaci zkontroluje, že se to stalo. Odkaz na záznam ověřuje a popisuje platforma z `reportLookups` registru (nová metoda `active` u firem, kontaktů, leadů a obchodů), takže žádný modul kvůli vlastním polím na jiném nezávisí. Cache metadat `CustomFieldCache` zahazuje posluchač změn nastavení stejně jako cache oprávnění, politik a flagů. Výmaz: `core` a `leads` vyprázdní `custom` subjektu, `deals` odebere hodnoty polí s příznakem osobního údaje (ADR-198). Zdroje reportů firem, kontaktů, leadů a obchodů nesou `custom` (sloupec JSONB), z něhož `reports` skládá pole `cf_<klíč>` doplněná do katalogu za běhu (ADR-199), od P5 i částku s vlastní měnou s přepočtem po řádcích, dlouhý text a vícenásobný číselník jako typ `multi_enum` (ADR-206).

P5 a P6 (ADR-204 až ADR-210): modul `import` mapuje vlastnosti zdroje na vlastní pole podle `custom_fields` v dokumentu mapování, adaptéry čtou vlastnosti navíc (`ReadOptions.customProperties`) a katalog zdroje je nabízí jen na vyžádání. Převod a ověření dělá `apps/api/src/modules/import/custom.ts` přes funkci platformy `filterCustomValues`, zkušební běh počítá porušení validačních pravidel přes `loadRuleSet` a `violatedRuleIds` (`apps/api/src/platform/validation-rules.ts`). Katalog polí záznamu z kontraktu dostává modul import parametrem `recordFields` při sestavení registru. Sloučení duplicit (`core/merge.ts`, `leads`) slučuje vlastní pole funkcí platformy `mergeCustomValues` podle volby v `DedupeDecision.custom_fields`. Historii změn hodnot zapisuje platforma (`apps/api/src/platform/custom-value-history.ts`), čte ji `settings` (listCustomFieldHistory) a úklid je úloha platformy `platform.custom_value_history_retention`. Obsluhy výmazu `core`, `leads` a `deals` anonymizují historii ve stejné transakci jako vlastní pole (počty `contact_custom_history`, `lead_custom_history`, `deal_custom_history`).

Trasování (ADR-161, ADR-330 až ADR-333) není modul ani port. Platforma ho definuje v `apps/api/src/platform/tracing.ts` nad sdíleným balíčkem `@crm/tracing` (`packages/tracing`), který používá i Marketing. Moduly spany samy nezakládají, span požadavku, doručení události, odběratele a úlohy vytváří platforma a dotazy a odchozí volání zachytí balíček. Závislost na OpenTelemetry má jen balíček (`packages/tracing/test/boundary.test.ts`).

Validační pravidla, rozložení a přenos při konverzi (ADR-200 až ADR-203): jazyk podmínek je sdílený balíček `@crm/conditions` (`packages/conditions`) bez závislostí, API ho používá sestavený, web ze zdrojového TypeScriptu. Pravidla v `platform.validation_rules` spravuje modul `settings` přes funkce platformy v `apps/api/src/platform/validation-rules.ts`. Moduly `core`, `leads` a `deals` je vyhodnocují v obsluze uživatelského zápisu přes `ctx.validationRules.check` nad stavem odpovědi po zápisu a před ním, operace bez změny volá `ctx.validationRules.unchanged`. Operace s rozšířením `x-validation-rules` platforma po úspěšné obsluze zkontroluje, že pravidla vyhodnotila, a operace s `x-custom-fields` bez `x-validation-rules` zastaví start (`checkValidationRuleOps` v `apps/api/src/platform/contract.ts`). Standardní pole entit pro pravidla a rozložení jsou v rozšíření kontraktu `x-record-fields` (`readRecordFields`, v kontextu požadavku `ctx.recordFields`). Import, výmaz, sloučení, konektory a konverze pravidla nevolají. Rozložení stránek jsou ve vlastním schématu modulu `settings` (`page_layouts`, `page_layout_roles`, `apps/api/src/modules/settings/layouts.ts`). Mapování konverze v `platform.lead_conversion_mapping` spravuje `settings` přes `apps/api/src/platform/conversion-mapping.ts` a čte modul `leads` v transakci konverze, hodnoty ověřuje `ctx.customFields.filterValid`.

### Feature flagy a kill switch (ADR-34, ADR-137, ADR-151, ADR-155)

Služba `FeatureFlags` (`apps/api/src/platform/features.ts`) čte `platform.feature_flags` s cache, kterou zahazuje posluchač změn nastavení. Chybějící řádek znamená výchozí hodnotu: modul zapnutý, funkční flag podle `x-feature-catalog` v kontraktu. Zápis jde jen přes `writeFeatureFlag`, která ve stejné transakci volá `settingsChanged`. Operace `listFeatureFlags` a `setFeatureFlag` patří modulu `settings`, který publikuje `settings.feature_flag_changed` a zapisuje audit s důvodem. Nevypnutelné moduly jsou konstanta `LOCKED_MODULES` v kódu platformy, od ADR-155 včetně `inbound` a doménového jádra `core`, `deals`, `leads`, `processes` a `dedupe` (bod 4). Problém v jádru se řeší vrácením nasazení.

Závislosti (ADR-155): modul potřebuje moduly z `dependsOn` a moduly, které implementují povinné porty, jež sám vlastní a používá. Modul nejde vypnout, dokud je zapnutý modul, který ho potřebuje, a nejde zapnout, dokud je vypnutý modul, který potřebuje (409 `module-dependency`). Funkční flag s `x-requires-capability` nejde zapnout, dokud schopnost nedodává zapnutý modul (`provides` v registru, 409 `capability-missing`), a modul, který ji jako jediný dodává zapnutému flagu, nejde vypnout (409 `capability-in-use`). Změny flagů řadí transakční zámek `pg_advisory_xact_lock`, takže dvě souběžné změny kontrolu neobejdou.

Doménové jádro je nevypnutelné výslovně (ADR-155 bod 4), protože na něm závisí nevypnutelné `access` a `privacy` a jeho moduly jsou navzájem propojené porty. Kontrola závislostí platí pro ostatní moduly. Vypnout dnes jde `tasks`, `notifications`, `views`, `search`, `attachments` a po něm `activities`.

| Vstup do modulu | Chování vypnutého modulu |
|---|---|
| Operace API | 503 `module-disabled` po ověření tokenu a oprávnění, před validací a transakcí (`apps/api/src/app.ts`, funkce `handle`). Klíč idempotence se nerezervuje. |
| Inbound operace pro zdroj vypnutého konektoru | Po ověření podpisu se uloží a vrátí 202 (ADR-155). Odběratel konektoru čeká v inboxu, úklid `inbound.events` maže jen zpracované řádky. |
| Odběratel události | Relay ho nevolá. Inbox `failed` s kódem `module_disabled` bez započítání pokusu, outbox další pokus s pevným odstupem 60 s bez zvýšení pokusů. Do dead letter se kvůli vypnutí nedostane. |
| Úloha plánovače | Neběží a čas běhu se nezapíše, po zapnutí poběží v nejbližším cyklu. |
| Účastník výmazu `erasure:<id>` | Běží vždy (příznak `always`, ADR-83). Nástroj `reapply-erasures` flagy nečte. |
| Poskytovatel hledání | Skupina modulu ve výsledku chybí. |
| Účastník sloučení, porty a veřejné funkce volané jinými moduly v jejich transakci | Běží dál, aby se nerozpadla konzistence sloučení, konverze a bran (ADR-66, ADR-68, ADR-72). U vypnutého `processes` obchod bránou neprojde, protože podproces nejde spustit. |
| Ukazatele metrik | Běží dál. |

Funkční flag `margin_rules` (modul `processes`, výchozí vypnuto, vyžaduje schopnost `product_cost_prices`, kterou dodá adaptér ERP C4) řídí uplatnění pravidel slev s `max_margin_percent` při spuštění schválení, při přechodu branou i při čtení bran (port `deals.gate_status` dostává čtečku flagů). Moduly berou vlastníky v rozsahu dat z `ctx.visibleOwners()`.

Stav uživatele (ADR-138, ADR-150): `platform.users.active` mění jen úloha platformy `platform.user_status_sync` podle Admin API Keycloaku (`apps/api/src/platform/keycloak.ts`, `user-status.ts`), přihlášení ho nepřepíše. Úloha je typu `OwnTransactionJob` (`apps/api/src/platform/scheduler.ts`): plánovač ji nespouští v obalující transakci s advisory zámkem, ale pod lease v `platform.job_leases`, takže síťová volání neběží v otevřené transakci a každá zapisující transakce ověří, že lease drží. Kill switch platí pro oba druhy úloh stejně: plánovač úlohu vypnutého modulu nespustí ani nevezme lease (ADR-137). Úlohy platformy z konfigurace přidává `jobsOf(modules, platformJobs)` s modulem `platform`. Handler `processes.inactive_user` patří modulu processes a relay ho řídí podle jeho stavu. Přeřazení kroků se řídí ADR-76 včetně `approver_unavailable_action` ze snapshotu podle ADR-156. Ověření tokenu (`apps/api/src/platform/auth.ts`) odmítá token s platností nad 300 s nebo bez iat (ADR-156), audit odmítnutí zapisuje `app.ts` mimo transakci operace. Moduly ověřují zapisovaný `owner_id` a `assignee_id` funkcí `requireActiveUsers` a frontu záznamů neaktivních vlastníků skládají přes `ownerInactiveCondition` nad vlastním sloupcem. Odběratel událostí dostává v `HandlerTools.holders` i `roleHas` a `principal`, takže handler `processes.inactive_user` určí řešitele a schvalovatele stejně jako požadavek. Pomocné funkce procesů přijímají `ProcessCtx`, ve kterém aktér systém má `principal.id` null.

Dead letter a replay (ADR-135): odběratele registru (`eventHandlersOf`) volá relay v `apps/api/src/platform/events.ts`. Po pěti neúspěších je položka inboxu dead. Úklid `platform.housekeeping` nesmaže událost s položkou dead. Nástroj `replay-cli` (`apps/api/src/replay-cli.ts`, logika v `apps/api/src/platform/dead-letter.ts` a `replay-command.ts`) běží mimo API jako Job v image API a bere seznam známých odběratelů z téhož registru. Odběratele mimo registr při přehrání odmítne a jeho položky i osiřelé položky uzavře příkazem `close` do stavu closed (ADR-158). Přehranou doručenou událost relay pošle jen odběratelům z `platform.outbox.redelivery_handlers`, takže ostatní moduly ji znovu nedostanou. Replay nepřidává trasu API ani oprávnění do kontraktu. Operátor potřebuje `crm:settings:admin` z katalogu rolí (ADR-158). Metrika `crm_inbox_dead{handler}` má řadu pro každého odběratele registru.

## 2. Moduly v pořadí registrace

Registrováno je 18 modulů (`apps/api/src/modules/index.ts:37-56`). Moduly implementují 108 ze 120 operací kontraktu v1.21. Zbylých 12 je v kapitole 5.

Vysvětlivky:
- **Schéma a migrace:** schéma v Postgresu, které modul vytváří, a složka v `apps/api/migrations`. `null` znamená `migrations: null` v definici.
- **OÚ:** hodnota `personalData`.
- **Publikuje a odebírá:** typy událostí nalezené v kódu modulu. U modulů s `erase` platí navíc: odebírá `privacy.erasure_phase_started` a publikuje `privacy.erasure_module_finished` přes společného účastníka výmazu (`apps/api/src/platform/erasure.ts:17-56`). V tabulce je to zkráceno jako „výmaz“.
- **Vývojář:** CLAUDE.md nepřiřazuje moduly jménem, jen role (`CLAUDE.md:70`). Všechny registrované moduly jsou backend v `apps/api` a žádný není konektor, proto je u nich odvozeně Dev A. Dev B (konektory) ani Dev C (frontend `apps/web`) nemají v registru žádný modul.

| # | id | kategorie | dependsOn | schéma a migrace | OÚ | fáze výmazu | hlavní operace a cesty API | publikuje | odebírá | vývojář |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `platform` (`apps/api/src/modules/index.ts:24-32`) | platform | – | `platform`, `migrations/platform` (16 souborů: outbox, inbox, idempotence, audit, oprávnění rolí, uživatelé, preference, unaccent, index akcí auditu, čítač verze nastavení, feature flagy, stav uživatele z Keycloaku, lease úloh, dead letter a replay, uzavření dead letter, odkaz na záznam v klíči idempotence, kontext stopy v outboxu, denní čítače kvót, čítač získaných citlivých oprávnění) | ne | – | žádné, úloha platformy `platform.user_status_sync` (ADR-138), úklid denních čítačů kvót v `platform.housekeeping` (ADR-163) | `user.sensitive_access_changed` (`apps/api/src/platform/users.ts`) a `user.status_changed` (`apps/api/src/platform/user-status.ts`) z kódu platformy, ne z modulu | – | Dev A |
| 2 | `audit` (`apps/api/src/modules/audit/index.ts:28`) | platform | platform | bez vlastního schématu, čte `platform.audit_events`, `migrations: null` | ano (důvody) | 4 | GET /v1/audit | – | `privacy.erasure_phase_started` jako `erasure:audit` | Dev A |
| 3 | `i18n` (`apps/api/src/modules/i18n/index.ts:196`) | platform | platform | `i18n`, `migrations/i18n` (2) | ne | – | /v1/users/me/preferences (GET, PUT), /v1/settings/locales (3 operace), /v1/i18n/messages/{code} (GET, PUT) | `settings.locale_changed` | – | Dev A |
| 4 | `settings` (`apps/api/src/modules/settings/index.ts:100`) | platform | platform, i18n, org | `settings`, `migrations/settings` (5) | ne | – | /v1/settings/reason-codes (3), /v1/reason-codes (čtení pro každého přihlášeného a integrace, ADR-220), /v1/settings/policies (GET, PATCH, nově přidané měny allowed_currencies a group_currency ověřuje přes volitelný port `settings.currency_catalog`, ADR-181), /v1/settings/mail-visibility (GET, POST), /v1/settings/custom-fields (seznam, založení, detail, změna včetně archivace a obnovení, oprávnění crm:settings:fields), /v1/custom-fields/schemas/{entity} a /v1/custom-fields/ref-labels (ADR-196 až ADR-198), /v1/settings/validation-rules (seznam, založení, detail, změna), /v1/validation-rules/{entity} a /v1/record-fields/{entity} (ADR-200, ADR-201), /v1/settings/page-layouts (seznam, založení, detail, změna včetně archivace) a /v1/page-layouts/{entity} (ADR-202), /v1/settings/lead-conversion-mapping (GET, PUT, ADR-203). Metadata vlastních polí, pravidla a mapování konverze zapisuje jen přes funkce platformy `createCustomField`, `updateCustomField`, `createValidationRule`, `updateValidationRule` a `replaceMapping`. Vlastní port `settings.currency_catalog`, implementuje ho `fx` | `settings.policies_changed`, `settings.mail_visibility_changed`, `settings.custom_field_changed` | – | Dev A |
| 5 | `org` (`apps/api/src/modules/org/index.ts:106`) | domain | platform, i18n | `org`, `migrations/org` (2) | ne | – | /v1/users/me (s efektivním časovým pásmem uživatele, ADR-180), /v1/users, /v1/org/assignments (4), /v1/org/teams (4). Vlastní port `org.user_entity_time_zone` (pásmo právního subjektu uživatele), implementuje ho `core` | `org.assignment_changed`, `org.team_changed` | – | Dev A |
| 6 | `core` (`apps/api/src/modules/core/index.ts:13`) | domain | platform, i18n, org | `core`, `migrations/core` (8) | ano | 5 | /v1/accounts (5 operací), /v1/contacts (5 operací), /v1/legal-entities (seznam a detail jen ke čtení, ADR-176), /v1/settings/calendars (seznam, založení, detail, náhrada, svátky roku, ADR-178), hledání account a contact. Vlastní právní subjekty `core.legal_entities`, ostatní moduly je čtou jen přes `resolveLegalEntity`, `defaultLegalEntityId` a `legalEntityId` v `RecordState`. Vlastní pracovní kalendáře `core.work_calendars`, ostatní moduly je čtou přes `legalEntityCalendar` a `calendarSpec`. Implementuje port `org.user_entity_time_zone` (pásmo výchozího subjektu, dokud uživatelé subjekt nemají, ADR-180) | `account.created`, `account.updated`, `account.archived`, `account.merged`, `contact.created`, `contact.updated`, `contact.archived`, `contact.merged`, výmaz | výmaz | Dev A |
| 7 | `deals` (`apps/api/src/modules/deals/index.ts:64`) | domain | platform, org, settings, core | `deals`, `migrations/deals` (2) | ano | 3 | /v1/pipelines (4), /v1/deals (CRUD, /stage, /gates, /pipeline, /history, /hold, celkem 9), hledání deal, úloha `deals.hold_expiry` | `deal.created`, `deal.stage_changed`, `deal.close_corrected`, `deal.amount_changed`, `deal.hold_changed`, `deal.owner_changed`, `deal.pipeline_changed`, `deal.account_changed`, výmaz | výmaz | Dev A |
| 8 | `leads` (`apps/api/src/modules/leads/index.ts:179`) | domain | platform, org, settings, core, deals | `leads`, `migrations/leads` (2) | ano | 5 | /v1/leads (CRUD, /status, /convert, celkem 6), hledání lead | `lead.created`, `lead.status_changed`, `lead.converted`, `lead.merged`, výmaz | `activity.created` (`apps/api/src/modules/leads/index.ts:150`), výmaz | Dev A |
| 9 | `processes` (`apps/api/src/modules/processes/index.ts:152`) | domain | platform, org, settings, core, leads, deals | `processes`, `migrations/processes` (4) | ano | 3 | /v1/process-definitions (4), /v1/processes (seznam, start, detail, historie, /transition, /cancel, /assignee, /decision), /v1/settings/discount-rules (4), úloha `processes.sla` | `process.started`, `process.stage_changed`, `process.finished`, `process.transferred`, `process.assignee_changed`, `process.sla_breached`, `discount_approval.step_assigned`, `discount_approval.step_decided`, `discount_approval.invalidated`, výmaz | `user.status_changed` (handler `processes.inactive_user`, ADR-150), výmaz | Dev A |
| 10 | `tasks` (`apps/api/src/modules/tasks/index.ts:107`) | domain | platform, core, deals, leads | `tasks`, `migrations/tasks` (2) | ano | 2 | /v1/tasks (4 operace), úloha `tasks.hold_reminders` | výmaz | výmaz | Dev A |
| 11 | `access` (`apps/api/src/modules/access/index.ts:127`) | platform | platform, processes | `access`, `migrations/access` (1), zapisuje i `platform.role_permissions` | ne | – | /v1/settings/roles (GET, PUT), /v1/settings/role-changes (seznam, detail, /decision, /withdraw), úloha `access.role_change_expiry` | `settings.role_permissions_changed`, `settings.role_change_requested`, `settings.role_change_decided` | – | Dev A |
| 12 | `activities` (`apps/api/src/modules/activities/index.ts:68`) | domain | platform, org, settings, core, deals, leads | `activities`, `migrations/activities` (2) | ano | 2 | /v1/activities (GET, POST, s `attachment_count` přes volitelný port a směrem `direction`, ADR-236), /v1/activities/{id} (jedna aktivita pro integrace), /v1/activities/{id}/body, popisek rozsahu aktivity jen pro webhooky (`webhookLookups`), úloha `activities.partitions`, ukazatele `crm_activities_partitions_missing` a `crm_activities_default_partition_rows`, funkce `recordSourceActivity` pro konektory a import (ADR-140) | `activity.created`, výmaz | výmaz | Dev A |
| 13 | `dedupe` (`apps/api/src/modules/dedupe/index.ts:146`) | domain | platform, core, leads | `dedupe`, `migrations/dedupe` (4) | ano | 1 | /v1/dedupe/candidates (seznam, /decision), /v1/record-links (seznam, vytvoření, /remove) | `dedupe.records_linked`, `dedupe.link_updated`, `dedupe.link_removed`, výmaz | `account.created`, `contact.created`, `lead.created`, `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` (`apps/api/src/modules/dedupe/index.ts`, `eventHandlers`), výmaz | Dev A |
| 14 | `attachments` (`apps/api/src/modules/attachments/index.ts:123`) | domain | platform, core, deals, leads, activities, processes | `attachments`, `migrations/attachments` (3) | ano | 2 | /v1/attachments (init, seznam, detail, /complete, /download, /archive), úloha `attachments.pending_cleanup` | `attachment.available`, `attachment.archived`, výmaz | výmaz | Dev A |
| 15 | `views` (`apps/api/src/modules/views/index.ts:73`) | domain | platform, org, settings | `views`, `migrations/views` (1) | ne | – | /v1/views (seznam, vytvoření, úprava, /archive) | – | – | Dev A |
| 16 | `notifications` (`apps/api/src/modules/notifications/index.ts:100`) | domain | platform, deals, processes | `notifications`, `migrations/notifications` (1) | ne | – | /v1/notifications, /{id}/read, /read-all, úloha `notifications.retention` | – | `process.assignee_changed`, `discount_approval.step_assigned`, `process.sla_breached`, `discount_approval.invalidated`, `privacy.erasure_decision_overdue`, `settings.role_change_requested`, `user.sensitive_access_changed`, `webhook.subscription_suspended`, `erasure_notice.confirmation_overdue` (ADR-251, `apps/api/src/modules/notifications/index.ts`) | Dev A |
| 17 | `search` (`apps/api/src/modules/search/index.ts:21`) | domain | platform a moduly s poskytovateli hledání, dnes core, deals, leads (`apps/api/src/modules/search/index.ts:13-23`) | bez schématu, `migrations: null` | ne | – | GET /v1/search | – | – | Dev A |
| 18 | `privacy` (`apps/api/src/modules/privacy/index.ts:316`) | domain | platform, core, leads, dedupe | `privacy`, `migrations/privacy` (1) | ne | – | /v1/privacy/erasure-requests (seznam, vytvoření, detail, /decision, /withdraw, /retry), úlohy `privacy.phase_timeout`, `privacy.decision_overdue`, `privacy.plan_sync`, `privacy.erasure_journal_migrate` (převod starého deníku z bucketu příloh, ADR-148) a `privacy.erasure_journal_check` (denní kontrola deníku, ADR-159), metriky `crm_erasure_requests_overdue` a `crm_erasure_journal_*`. Vlastní volitelný port `privacy.erasure_participants`, přes který žádost ukáže externí účastníky výmazu a stav jejich potvrzení (ADR-233) | `privacy.erasure_approved`, `privacy.erasure_phase_started`, `privacy.erasure_completed`, `privacy.erasure_failed`, `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released`, `privacy.erasure_decision_overdue` | `privacy.erasure_module_finished`, `privacy.erasure_completed` (deník výmazů v samostatném bucketu, odběratel `privacy.erasure_journal`, ADR-148) | Dev A |
| 20 | `import` (`apps/api/src/modules/import/index.ts`, C6, C7) | connector | platform, settings, core, leads, deals, activities, tasks, dedupe | `import`, `migrations/import` (3: mapování, běhy, problémy běhů, plánované záznamy zkušebního běhu, odkazy převedených leadů, jeden ostrý běh ze zkušebního podle ADR-160) | ano (id osoby ve zdroji v problémech běhu a odkazech převedených leadů) | 2 | /v1/import/sources (seznam, katalog zdroje, mapování GET a PUT), /v1/import/runs (seznam, založení, detail, problémy, zrušení), úloha `import.runner` s vlastními transakcemi pod lease, adaptér HubSpot v `adapters/hubspot.ts` (leady z kontaktů ve fázi lead podle ADR-160) a adaptér Salesforce přes Bulk API 2.0 v `adapters/salesforce.ts` s parserem CSV v `adapters/csv.ts`. Oba adaptéry volají zdroj jen přes bránu odchozích volání platformy (pool bulk v pracovníkovi, realtime v katalogu zdroje, ADR-163). Do cizích modulů zapisuje jen přes `importAccount`, `importContact`, `importLead`, `importDeal`, `importTask`, `recordSourceActivity` a `detectImported` (ADR-139). Opakování createImportRun a cancelImportRun čtením getImportRun (ADR-142). Lze vypnout kill switchem (ADR-137) | `import.run_completed` (jen ostrý běh), výmaz | výmaz | Dev B |
| 21 | `fx` (`apps/api/src/modules/fx/index.ts`, G2, ADR-177) | connector | platform, core, settings | `fx`, `migrations/fx` (1: lístky, kurzy, potvrzené dny, ruční stažení, 2: běhy denní úlohy a verze kalendáře u potvrzeného dne) | ne | – | /v1/exchange-rates (kurzy k datu), /v1/exchange-rates/{currency} (měna za období), /v1/currency-conversion (přepočet přes CZK), /v1/exchange-rate-runs (poslední běhy denní úlohy, kód chyby jen správci, ADR-179), /v1/settings/exchange-rates/fetches (seznam, založení, detail), úlohy `fx.cnb_daily` a `fx.fetches` s vlastními transakcemi pod lease, ukazatele `crm_fx_rates_missing_working_days` a `crm_fx_last_rate_age_seconds`. Volá ČNB jen přes bránu odchozích volání se systémem `cnb` (ADR-163), dny vyhlášení počítá podle kalendáře CZ přes `calendarSpec` jádra jedinou funkcí `publicationCalendar` pro denní úlohu, ruční stažení i ukazatel alertu a dnešek bez vyhlášení potvrdí od 15:30 (ADR-179). Veřejné funkce `convertMoney` a `conversionDate` pro reporty a forecast. Implementuje volitelné porty `settings.currency_catalog` (měny posledního lístku pro ověření politik měn, ADR-181) a `platform.currency_conversion` (činitele přepočtu pro reporty, ADR-186). Opakování createExchangeRateFetch čtením getExchangeRateFetch (ADR-142). Lze vypnout kill switchem (ADR-137) | – | – | Dev B |
| 22 | `reports` (`apps/api/src/modules/reports/index.ts`, R1 až R5, ADR-183 až ADR-195) | extension | platform, org, settings, core, deals, leads (nevypnutelné moduly zdrojů, zdroje `activities` a `tasks` jsou volitelné) | `reports`, `migrations/reports` (1: uložené reporty, 2: nástěnky, 3: vlastník owned_by) | ne | – | /v1/reports/catalog (katalog zúžený podle oprávnění a zapnutých modulů, s dashboard_filters), /v1/reports (seznam, uložení), /v1/reports/{id} (detail, úprava), /archive, /run (spuštění uloženého reportu s dodatečnými filtry), /v1/reports/preview (náhled neuložené definice), /v1/reports/ref-labels (popisky záznamů z uložených filtrů v rozsahu dat, ADR-192), /v1/reports/{id}/export (CSV a XLSX v odpovědi, ADR-193), /copy (kopie jako vlastní soukromý report), /transfer a /v1/dashboards/{id}/transfer (předání vlastnictví, ADR-194), /v1/dashboards (seznam, uložení), /v1/dashboards/{id} (detail s reporty komponent podle čtenáře, úprava), /archive, /components/{component_id}/run (vyhodnocení komponenty s filtrem nástěnky, nedostupný report jako stav, ADR-190). Vyhodnocení v `evaluate.ts` přes pool `ctx.analytics` (replika nebo samostatný pool primární databáze, ADR-185) včetně srovnání s předchozím obdobím (ADR-189), přepočet přes volitelný port `platform.currency_conversion`. Přijetí (`admission` v registru) pro runReport, previewReport a runDashboardComponent omezuje souběh vyhodnocení v podu podle REPORTS_POOL_MAX před transakcí operace (`admission.ts`, ADR-191), exportReport navíc prochází branou exportu s jedním místem v podu (ADR-193). Zápis CSV a XLSX bez závislosti v `export-file.ts`, export v `export.ts`. Nástěnky v `dashboards.ts`, viditelnost společná s reporty v `access.ts`. Opakování createReport, archiveReport, copyReport, transferReport, createDashboard, archiveDashboard a transferDashboard vlastním čtením. Lze vypnout kill switchem (ADR-137) | – | – | Dev A |
| 23 | `config` (`apps/api/src/modules/config/index.ts`, K1, ADR-211, ADR-212) | extension | platform | `config`, `migrations/config` (1: importy a otisky po importu) | ne | – | GET /v1/settings/config/export (balíček konfigurace zapnutých modulů), /v1/settings/config/imports (historie, nahrání s náhledem rozdílů a zkušebním zápisem v savepointu), /v1/settings/config/imports/{id} (detail s rozdílem), /package (původní balíček), /apply (aplikace v jedné transakci, 202 při potřebě schválení), /decision (schválení jiným držitelem crm:settings:admin), /withdraw, úlohy `config.import_approval_expiry` a `config.import_retention`. Druhy položek nedodává sám: skládá `configKinds` a `configRefs` modulů registru (settings: policy, feature_flag, reason_code, custom_field, validation_rule, page_layout, lead_conversion_mapping, access: role, core: work_calendar, deals: pipeline, processes: process_definition, discount_rule, reports: report, dashboard). Zápis položky jde přes operaci vlastníka v kontextu `asOperation`, který ověří oprávnění operace a tělo jejím schématem. Lze vypnout kill switchem (ADR-137) | – (změněné položky publikují události svých operací) | – | Dev A |
| 24 | `integrations` (`apps/api/src/modules/integrations/index.ts`, I1, ADR-214 až ADR-216, `erasure.ts` ADR-232 a ADR-233) | extension | platform, core, privacy | `integrations`, `migrations/integrations` (4: registr klientů, účastníci výmazu s oznámeními a potvrzeními, prominutí a upozornění po lhůtě, období pozastavení klientů podle ADR-257 v `suspensions.ts`) | ne | – | GET /v1/integration-clients/me (přihlášený klient), /v1/settings/integration-clients (seznam s oprávněními, která jde přiřadit, registrace s příznakem `erasure_participant`), /v1/settings/integration-clients/{id} (detail, úprava a pozastavení), /usage (spotřeba po dnech), /v1/erasure-notices (oznámení výmazu účastníka s updated_since), /{id} a /{id}/confirmation (potvrzení výmazu), /v1/privacy/erasure-requests/{id}/participants/{client_id}/waiver (prominutí potvrzení pozastaveného klienta s crm:privacy:approve, ADR-250). Implementuje volitelný port platformy `platform.integration_clients` (rozpoznání klienta, klient podle id pro vlastníka pole spravovaného integrací) a volitelný port `privacy.erasure_participants`. Odběratel `integrations.erasure_notices` s příznakem always zapisuje oznámení a účast klientů z událostí zámku. Ukazatel `crm_erasure_participant_confirmations_overdue` bez prominutých účastí, úloha `integrations.erasure_confirmation_overdue` publikuje `erasure_notice.confirmation_overdue` (ADR-251). Funkce `integrationClient` a `erasureNoticeDelivery` pro modul webhooks. Opakování createIntegrationClient, confirmErasureNotice a waiveErasureConfirmation čtením. Kill switch odmítne požadavky všech klientů 503 | `erasure_notice.confirmation_overdue` | `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` (handler `integrations.erasure_notices`) | Dev B |
| 25 | `webhooks` (`apps/api/src/modules/webhooks/index.ts`, I2, ADR-217 až ADR-219) | extension | platform, integrations | `webhooks`, `migrations/webhooks` (1: odběry, doručení a pokusy) | ne | – | /v1/webhook-event-types, /v1/webhook-subscriptions (seznam, založení s tajemstvím jednou), /{id} (detail, úprava stavu, adresy a typů), /secret-rotation, /ping, /deliveries, /v1/webhook-deliveries/{id} (detail s pokusy) a /retry. Odběratel `webhooks.fanout` zapíše doručení odebíraných typů, úloha `webhooks.deliver` s vlastními transakcemi doručuje přes bránu odchozích volání se systémem `webhook` a transportem s ochranou proti SSRF ze sdíleného balíčku `@crm/outbound-gateway` a podpisem z `@crm/standard-webhooks` (ADR-255), úlohy `webhooks.cleanup` (uchování historie a vypršená předchozí tajemství) a `webhooks.reencrypt` (přešifrování po rotaci klíče). Rozsah dat klienta ověřuje popisky záznamů modulů core, leads a deals a popiskem aktivit z `webhookLookups` předanými z registru a portem `platform.team_membership`. Události výmazu doručuje jen účastníkům žádosti podle oznámení modulu integrations bez rozsahu dat (ADR-232). Ukazatele `crm_webhook_deliveries_dead`, `crm_webhook_subscriptions_suspended` a `crm_webhook_deliveries_pending`. Dead letter přehrává replay-cli (webhook-list, webhook-replay, webhook-close). Opakování createWebhookSubscription, rotateWebhookSecret, pingWebhookSubscription a retryWebhookDelivery čtením. Kill switch zastaví doručování i operace | `webhook.subscription_suspended` | `account.*`, `contact.*`, `lead.*`, `deal.*`, `activity.created` a události výmazu z x-webhook-events (handler `webhooks.fanout`) | Dev B |
| 26 | `marketing` (`apps/api/src/modules/marketing/index.ts`, ADR-237) | connector | platform, core, leads | bez schématu (`migrations: null`) | ne | – | GET /v1/contacts/{id}/marketing-consents a /v1/leads/{id}/marketing-consents: stav souhlasů z aplikace Marketing jen pro čtení přes bránu odchozích volání se systémem `marketing` a tokenem klienta crm v realmu marketing, odpověď ověřená schématem spotřebitele. Konfigurace `MARKETING_*` z komponenty `deploy/components/marketing`. Kill switch vrací 503 | – | – | Dev B |

Souhrn kategorií: platform 5 (`platform`, `audit`, `i18n`, `settings`, `access`), domain 13 a `inbound`, connector 3 (`import`, C6, ADR-143, `fx`, G2, ADR-177, a `marketing`, ADR-237), extension 4 (`reports`, ADR-183, `config`, ADR-211, `integrations`, ADR-214, a `webhooks`, ADR-217). `reports` je první modul kategorie `extension` z ADR-38: nad daty doménových modulů nic nevlastní kromě uložených definic a nástěnek. Nástěnky jsou součást modulu, ne samostatný modul, protože sdílejí viditelnost, oprávnění, kill switch i vyhodnocení (ADR-190). Import je první konektor, jeho úkol C6 patří Dev B.

## 3. Pořadí výmazu po fázích

Plán sestavuje `erasurePlan` (`apps/api/src/platform/erasure.ts:64-68`) z modulů, které mají `erase` a `erasurePhase`. Fáze jsou vzestupně, moduly ve fázi v pořadí registrace. Modul `privacy` dostane plán při vytvoření (`apps/api/src/modules/index.ts:56`) a začíná první fází plánu (`apps/api/src/modules/privacy/index.ts:300`).

| Fáze | Moduly | Co anonymizují | Zdroj |
|---|---|---|---|
| 1 | `dedupe` | příchozí údaje kandidátů, otevření kandidáti se zamítnou, zapíše zámky zahrnutých záznamů pro odkládání shod, smaže text důvodů zrušení vazeb se zahrnutými záznamy v auditu (ADR-171) | `apps/api/src/modules/dedupe/index.ts` (`erase`), ADR-83, ADR-95 |
| 2 | `tasks`, `activities`, `attachments`, `import` | název úkolu na značku anonymized, předmět a úryvek aktivit, soubory příloh v úložišti a jejich název, problémy běhů importu s id zahrnutých osob ve zdroji (původ na kontaktu a leadu zůstává, aby import osobu znovu nezaložil, R3 v zadání C6) | `apps/api/src/modules/tasks/index.ts:113-126`, `apps/api/src/modules/activities/index.ts:74-86`, `apps/api/src/modules/attachments/index.ts:129-150`, ADR-128, ADR-107 |
| 3 | `deals`, `processes` | volný text obchodu a historie obchodu, zrušení aktivních podprocesů zahrnutých leadů s kódem erased (ADR-171), komentáře historie a úrovní schválení podprocesů, důvody v auditu u obchodů a podprocesů | `apps/api/src/modules/deals/index.ts:71-87`, `apps/api/src/modules/processes/index.ts:158-189`, ADR-89, ADR-98, ADR-128 |
| 4 | `audit` | důvody v auditu u kontaktů a leadů z výmazu, počet v `counts.audit_reasons` | `apps/api/src/modules/audit/index.ts` (`AUDIT_ERASURE_PHASE`, `erase`), `apps/api/src/platform/audit.ts` (`clearAuditReasons`), ADR-89, ADR-107 |
| 5 | `core`, `leads` | kontakt a lead (vlastníci subjektu) | `apps/api/src/modules/core/index.ts` (`CORE_ERASURE_PHASE`), `apps/api/src/modules/core/erasure.ts`, `apps/api/src/modules/leads/index.ts` (`erasurePhase: CORE_ERASURE_PHASE`), `apps/api/src/modules/leads/erasure.ts` |

Průběh:
- V běžném provozu běží každý modul fáze jako samostatný odběratel `privacy.erasure_phase_started` ve vlastní transakci s potvrzením `privacy.erasure_module_finished` (`apps/api/src/platform/erasure.ts:17-56`). Moduly jedné fáze tedy běží nezávisle. Selhání potvrdí jen kód chyby (`apps/api/src/platform/erasure.ts:9-12`, `:49-53`).
- Plán fází žádosti se zachytí při schválení. Změnu registru po nasazení (nová fáze, nový účastník) srovná `syncPlan` v `apps/api/src/modules/privacy/index.ts`: nedokončený běh modulu dostane fázi podle registru, běžící se vrátí do čekání, chybějící modul se doplní, dokončené běhy se nemění a modul, který v registru už není, zůstane. Volá se před výběrem další fáze (po dokončení fáze a při /retry) a v úloze `privacy.plan_sync` každých 60 s pro žádosti approved, processing a failed. Když se změní běžící fáze nebo do ní přibude čekající modul, fáze začne znovu (obsluhy jsou idempotentní). Změna se zapíše do auditu jako `privacy.erasure_plan_synced` se seznamem modulů. Žádosti rozpracované při nasazení B9 (bez auditu, core a leads ve fázi 4) tak doběhnou bez ručního zásahu.
- Opakování po obnově ze zálohy (`reapplyErasures`, ADR-133) nejdřív načte a ověří celý deník proti schématu a shodě klíče a pak volá obsluhy postupně v pořadí fází a v pořadí registrace v jedné transakci na žádost (`apps/api/src/platform/erasure.ts`). Neplatnou položku neuplatní a skončí chybou (ADR-148).
- K deníku výmazů přistupuje jen modul `privacy` přes `ErasureJournalDeps` (zapisovač a starý prefix), zapisovač vytváří `main.ts` a čtenáře jen `reapply-erasures-cli.ts` a `erasure-journal-cli.ts`. Ostatní moduly dostávají jen úložiště příloh. Hlídá to architektonický test `checkJournalImports` (`apps/api/test/arch-scan.ts`).
- Důvody v auditu u obchodů, podprocesů a úkolů mažou moduly `deals`, `processes` a `tasks` ve své fázi, protože množinu zasažených záznamů určují ony (ADR-128). Modul `audit` je v kategorii platform se závislostí jen na `platform`, proto o doménových záznamech nerozhoduje.
- Zápis po anonymizaci (ADR-170). Stav subjektu pro zápis navázaných dat čte jen jeho vlastník přes veřejné API modulu: `contactForWrite` (`apps/api/src/modules/core/index.ts`) a `leadForWrite` (`apps/api/src/modules/leads/index.ts`) vracejí `locked` a `anonymized` a drží sdílený zámek řádku do konce transakce zápisu. Volají je `activities` (aktivita, `activityForWrite` pro přílohy aktivit, `recordSourceActivity`), `attachments` (zahájení a dokončení nahrání i nová verze), `tasks`, `deals` (hlavní kontakt), `leads` (contact_id konverze), `processes` (spuštění, posun, přeřazení a zrušení podprocesu leadu) a `dedupe` (vazba záznamů). Anonymizovaný subjekt vrací 409 `subject-anonymized` z `problems.subjectAnonymized` v `apps/api/src/platform/problem.ts`, zámek žádosti dál 409 `conflict`. Žádný modul tím nečte cizí schéma (ADR-139). Stejný typ vrací sloučení anonymizovaného kontaktu nebo leadu (`mergeContacts`, `mergeLeads`) a zrušení vazby s volným textem u anonymizovaného záznamu, u zamčeného `conflict` (ADR-171). Akce podprocesu leadu (posun, přeřazení, zrušení) vrací během zámku žádosti `conflict` a lead zamyká před podprocesem (`loadVisible` v `apps/api/src/modules/processes/instances.ts`).
- Právní subjekt (ADR-176). Subjekty vlastní `core`, protože na ně vedou cizí klíče `legal_entity_id` z `core.accounts`, `core.contacts`, `leads.leads` a `deals.deals` a cizí klíč smí vést jen do jádra (ADR-35). `deals` a `leads` subjekt nového záznamu ověří a doplní přes `resolveLegalEntity` z veřejného API jádra, subjekt firmy čtou z `RecordState.legalEntityId` (`accountForWrite`). `import` dostává subjekt běhu přes `ImportWriter.legalEntityId` z `defaultLegalEntityId`. Výmaz se nemění, subjekt není osobní údaj.
- Pracovní kalendáře a lhůty (ADR-178). Kalendáře vlastní `core`, protože na ně vede cizí klíč `core.legal_entities.calendar_id`. Výpočet svátků a lhůt je čistá funkce platformy `apps/api/src/platform/business-time.ts` bez databáze. `leads` počítá lhůtu první reakce přes `legalEntityCalendar` jádra a `processes` ukládá při spuštění snapshot kalendáře do `processes.instances.deadline_calendar` (`apps/api/src/modules/processes/deadlines.ts`), takže změna kalendáře běžící podproces nemění. Pásmo uživatele je v `platform.user_preferences.time_zone`, čte ho `userTimeZone` platformy. Konektor `fx` čte kalendář CZ pro dny vyhlášení ČNB.
- Zápis ke sloučenému záznamu (ADR-172). `RecordState` jádra a `ParentInfo` leadů nesou `mergedIntoId`. Nový `accountForWrite` čte firmu se sdíleným zámkem řádku jako `contactForWrite` a `leadForWrite`. Moduly `activities`, `attachments`, `tasks`, `dedupe`, `deals`, `leads` (konverze) a `core` (firma kontaktu) odmítnou zápis ke sloučenému záznamu s 409 `conflict`. `recordSourceActivity` data ze zdroje zapíše k přeživšímu podle řetězu `merged_into_id`. Potvrzení nahrání přílohy zamyká rodiče před přílohou, ve stejném pořadí jako sloučení.
- Moduly bez fáze: `platform`, `i18n`, `settings`, `org`, `access`, `views`, `notifications`, `search`, `privacy`. Důvod u `views` a `notifications` uvádí ADR-121 a ADR-122.

Soulad s ADR-67 a ADR-83 (`docs/adr/adr-register.md:52`, `:68`): moduly dohledávající subjekt jsou dřív než vlastník, deduplikace je ve fázi 1, úkoly ve fázi 2 podle ADR-128 (`docs/adr/adr-register.md:113`), audit ve vlastní fázi 4 před vlastníky subjektu podle ADR-89 (B9, N8 vyřešeno).

## 4. Graf závislostí

Šipky jsou deklarované `dependsOn`. Od ADR-139 se shodují se skutečnými importy, hlídá to architektonický test. Obrácené závislosti (brány, schválení, podprocesy, duplicity) jdou přes porty, takže implementující modul závisí na vlastníkovi portu a opačná hrana neexistuje. Šipka vede od modulu, který závislost používá.

```mermaid
flowchart TD
  subgraph PLAT[kategorie platform]
    platform
    audit
    i18n
    settings
    access
  end
  subgraph CON[kategorie connector]
    import
  end
  subgraph DOM[kategorie domain]
    org
    core
    deals
    leads
    processes
    tasks
    activities
    dedupe
    attachments
    views
    notifications
    search
    privacy
  end

  audit --> platform
  i18n --> platform
  settings --> platform
  settings --> i18n
  settings --> org
  org --> platform
  org --> i18n
  core --> platform
  core --> org
  deals --> platform
  deals --> org
  deals --> settings
  deals --> core
  leads --> platform
  leads --> org
  leads --> settings
  leads --> core
  leads --> deals
  processes --> platform
  processes --> settings
  processes --> leads
  processes --> deals
  tasks --> platform
  tasks --> core
  tasks --> deals
  tasks --> leads
  access --> platform
  access --> processes
  activities --> platform
  activities --> org
  activities --> settings
  activities --> core
  activities --> deals
  activities --> leads
  dedupe --> platform
  dedupe --> core
  dedupe --> leads
  attachments --> platform
  attachments --> core
  attachments --> deals
  attachments --> leads
  attachments --> activities
  attachments --> processes
  views --> platform
  views --> org
  views --> settings
  notifications --> platform
  notifications --> deals
  notifications --> processes
  search --> platform
  search --> core
  search --> deals
  search --> leads
  privacy --> platform
  privacy --> core
  privacy --> leads
  privacy --> dedupe

  processes --> org
  import --> platform
  import --> settings
  import --> core
  import --> leads
  import --> deals
  import --> activities
  import --> tasks
  import --> dedupe
```

Graf je acyklický a projde `checkRegistry` i testem skutečných importů.

## 5. Porovnání se schváleným rozsahem F1

Rozsah F1 podle `CLAUDE.md:67` a ADR-52 (`docs/adr/adr-register.md:37`): jádro, firmy, kontakty, leady, obchody a pipeline, aktivity, úkoly, přílohy, deduplikace, audit, M365 e-mail, procesy obchodu, brány, schvalování slev, předprodej, pozastavení, DocuSign, čtení produktů a cen z ERP.

### Pokryté položky F1

| Položka F1 | Modul |
|---|---|
| jádro, firmy, kontakty | `core` |
| leady | `leads` |
| obchody a pipeline, brány, pozastavení | `deals` (brány vyhodnocuje přes port implementovaný modulem `processes`) |
| procesy obchodu D8, schvalování slev, předprodej | `processes` (typy `discount_approval`, `presales`, `legal_review`) |
| aktivity | `activities` |
| úkoly | `tasks` |
| přílohy | `attachments` |
| deduplikace | `dedupe` |
| audit | `audit` |

### Chybějící položky F1

| Chybí | Které ADR to požaduje | Stopa v kontraktu a katalogu bez implementace |
|---|---|---|
| Konektor M365 e-mail (kategorie connector) | ADR-27 (`docs/adr/adr-register.md:12`), ADR-52 (`:37`) a `CLAUDE.md:67`, ADR-57 (`:42`), ADR-42 a ADR-109 předpokládají e-mailové aktivity | operace `listMailboxes` (`docs/api/crm-openapi-v1.21.yaml:5030`), `setMailbox` (`:5061`), `receiveGraphNotifications` (`:5342`), `receiveGraphLifecycle` (`:5377`), událost `mailbox.sync_changed` bez producenta (`docs/events/README.md:89`) |
| Konektor DocuSign (kategorie connector) | ADR-51 (`docs/adr/adr-register.md:36`), ADR-52 (`:37`), ADR-63 (`:48`), ADR-80 (`:65`), ADR-88 (`:73`) | `requestSignature` (`docs/api/crm-openapi-v1.21.yaml:3470`), `receiveDocusignConnect` (`:5301`), událost `signature.envelope_status_changed` bez producenta (`docs/events/README.md:85`) |
| Adaptér ERP pro produkty a ceny, položky obchodu | ADR-24 (`docs/adr/adr-register.md:9`), ADR-52 (`:37`), ADR-53 (`:38`), ADR-64 (`:49`), ADR-77 (`:62`), ADR-81 (`:66`) | `listProducts` (`docs/api/crm-openapi-v1.21.yaml:3049`), `getDealLineItems` (`:2999`), `replaceDealLineItems` (`:3016`), událost `deal.line_items_changed` bez producenta (`docs/events/README.md:70`), pravidla marže vypnutá (`apps/api/src/modules/processes/discounts.ts:152`, `:160`) |
| Nová verze smlouvy v právní kontrole (operace modulu `processes`, ne samostatný modul) | ADR-80 (`docs/adr/adr-register.md:65`), ADR-88 (`:73`) | `changeProcessSubject` (`docs/api/crm-openapi-v1.21.yaml:3399`), událost `process.subject_changed` bez producenta (`docs/events/README.md:81`) |

Mimo F1, v kódu také chybí, podle plánu správně:

| Chybí | Fáze a ADR | Stopa v kontraktu a katalogu |
|---|---|---|
| E-shop (Shoptet a další) | F2, `CLAUDE.md:68`, ADR-43 (`docs/adr/adr-register.md:28`) | `receiveEshopWebhook` (`docs/api/crm-openapi-v1.21.yaml:5410`) |
| Telefonie | F3, `CLAUDE.md:69` | `receiveTelephonyWebhook` (`docs/api/crm-openapi-v1.21.yaml:5451`) |
| Párování firem s ERP | ADR-55 (`docs/adr/adr-register.md:40`), fáze v ADR-55 neuvedena, ADR-53 (`:38`) nechává zbytek ERP v F3 | událost `account.erp_linked` bez producenta (`docs/events/README.md:56`) |
| Google Workspace, forecast, pět reportů | F2, `CLAUDE.md:68` | v kontraktu operace nenalezeny |
| BI export, kalendář | F3, `CLAUDE.md:69` | v kontraktu operace nenalezeny |

### Moduly navíc proti výčtu F1

Následující moduly ve výčtu F1 (ADR-52, `CLAUDE.md:67`) nejsou, ale každý opírá pozdější schválené nebo navržené ADR:

| Modul | ADR |
|---|---|
| `platform` | ADR-33, ADR-36, ADR-61, ADR-103 |
| `org` | ADR-58, ADR-70 |
| `settings` | ADR-47, ADR-62, ADR-42 |
| `access` | ADR-56, ADR-78, ADR-90, ADR-101 |
| `i18n` | ADR-96, ADR-108, ADR-110 |
| `privacy` | ADR-59, ADR-67, ADR-83, ADR-89, ADR-107, ADR-133 |
| `search` | ADR-112 |
| `views` | ADR-121 |
| `notifications` | ADR-122 |

## 6. Nesoulady

**N1. Feature flagy a kill switch (ADR-34) v registru chyběly. Vyřešeno v B3 (ADR-137, ADR-151).**
Kill switch má každý registrovaný modul a funkční flagy jsou v `x-feature-catalog` kontraktu v1.24. Původní popis:
ADR-34 (`docs/adr/adr-register.md:19`) a `CLAUDE.md:27` požadují aktivaci modulů feature flagem a kill switch bez nasazení. `ModuleDefinition` (`apps/api/src/platform/modules.ts:68-84`) žádné takové pole nemá a v `apps/api/src` není žádné jiné místo, které modul vypíná. Jediná zmínka je komentář o flagu `margin_rules` (`apps/api/src/modules/processes/discounts.ts:152`), který je v kódu natvrdo vypnutý (`:160`). Přesto na vypnutý modul odkazují ADR-83 (`docs/adr/adr-register.md:68`), `docs/events/README.md:30`, kontrakt (`docs/api/crm-openapi-v1.21.yaml:1619`) a komentář `apps/api/src/platform/erasure.ts:16`.

**N2. Skutečné závislosti se lišily od `dependsOn` (ADR-37). Vyřešeno.**
`processes` má `org` v `dependsOn` a injekce v registru nahradily porty (ADR-139). Test skutečných importů selže při importu mimo `dependsOn` i při cyklu.

**N3. Schéma na modul (ADR-35) neplatilo pro tabulky ve schématu platform. Vyřešeno.**
Tabulky zůstávají ve schématu `platform` a v migracích modulu `platform`. Moduly `access`, `i18n`, `org` a `audit` k nim přistupují jen přes funkce platformy a platforma čte `settings.policies` a `org.assignments` přes porty `platform.policy_store` a `platform.team_membership`. Test odkazů na tabulky cizích schémat to hlídá.

**N4. Producent v katalogu neodpovídá modulu.**
Katalog uvádí oblast, ne id modulu (`docs/events/README.md:37`). Odchylky od oblasti, která by odpovídala modulu:

| Událost | Katalog | Kód |
|---|---|---|
| `settings.role_permissions_changed` | nastavení (`docs/events/README.md:95`) | modul `access` (`apps/api/src/modules/access/index.ts:79`) |
| `settings.role_change_requested` | nastavení (`docs/events/README.md:96`) | modul `access` (`apps/api/src/modules/access/index.ts:181`) |
| `settings.role_change_decided` | nastavení (`docs/events/README.md:97`) | modul `access` (`apps/api/src/modules/access/index.ts:93`, `:119`) |
| `settings.locale_changed` | nastavení (`docs/events/README.md:93`) | modul `i18n` (`apps/api/src/modules/i18n/index.ts:184`) |
| `user.sensitive_access_changed` | jádro (`docs/events/README.md:98`) | kód platformy `apps/api/src/platform/users.ts:41`, ne modul `core` |

Registr navíc publikované události vůbec neeviduje. `ModuleDefinition` má jen odběry přes `eventHandlers` (`apps/api/src/platform/modules.ts:76`) a typ `Handler` nese typy bez verze (`apps/api/src/platform/events.ts:106`). Katalog přitom počítá s tím, že id producentů doplní registr (`docs/events/README.md:37`) a že registr eviduje odebírané verze (`docs/events/README.md:28`).

**N5. Události v katalogu bez producenta v kódu.**
`account.erp_linked` (`docs/events/README.md:56`), `deal.line_items_changed` (`:70`), `process.subject_changed` (`:81`), `signature.envelope_status_changed` (`:85`), `mailbox.sync_changed` (`:89`). Všechny patří k chybějícím částem z kapitoly 5. Opačný případ, tedy událost z kódu mimo katalog, nalezen nebyl. Každá událost z katalogu má schéma v `docs/events/schemas/`.

**N6. Příjemci v katalogu, kteří událost v kódu neodebírají.**
Odběratele v kódu mají jen `leads`, `dedupe`, `notifications`, `privacy` a účastníci výmazu (kapitola 2). Ostatní příjemci z katalogu odběr nemají:

| Událost a řádek katalogu | Uvedený příjemce | Skutečnost v kódu |
|---|---|---|
| `account.updated` (`docs/events/README.md:54`), `contact.updated` (`:59`) | deduplikace | `dedupe` odebírá jen `*.created` (`apps/api/src/modules/dedupe/index.ts:108`) |
| `account.archived` (`:55`), `contact.archived` (`:60`) | obchody, aktivity | žádný odběr |
| `account.merged` (`:57`), `contact.merged` (`:61`), `lead.merged` (`:65`) | obchody, aktivity, přílohy, úkoly, procesy D8 | sloučení řeší synchronně `mergeParticipant` v téže transakci (`apps/api/src/platform/modules.ts:34-35`, `:40-42`), ne událost |
| `deal.stage_changed` (`:67`), `discount_approval.invalidated` (`:84`) | procesy D8, obchody | `processes` ani `deals` nemají `eventHandlers`, zneplatnění a brány běží synchronně přes injekci (`apps/api/src/modules/index.ts:44`) |
| `process.started` (`:75`), `process.finished` (`:77`) | obchody (brány) | brány se vyhodnocují synchronně (`apps/api/src/modules/processes/index.ts:16-37`) |
| `deal.hold_changed` (`:71`), `deal.owner_changed` (`:72`), `process.stage_changed` (`:76`), `process.transferred` (`:78`), `process.assignee_changed` (`:79`), `discount_approval.step_assigned` (`:82`), `discount_approval.step_decided` (`:83`) | úkoly | `tasks` nemá `eventHandlers` (`apps/api/src/modules/tasks/index.ts:107-130`), připomínky pozastavení řeší úloha `tasks.hold_reminders` |
| `org.assignment_changed` (`:90`), `org.team_changed` (`:91`) | procesy D8, aktivity, obchody, nastavení | žádný odběr |
| `settings.mail_visibility_changed` (`:92`) | aktivity, zneplatnění cache do 60 s | ADR-109 (`docs/adr/adr-register.md:94`) určuje čtení přímo z databáze, odběr není |
| `settings.policies_changed` (`:94`), `settings.role_permissions_changed` (`:95`) | všechny moduly, jádro | žádný odběr |
| `settings.role_change_decided` (`:97`), `privacy.erasure_failed` (`:106`) | notifikace | `notifications` je neodebírá. `user.sensitive_access_changed` odebírá od A6 podle ADR-165 (`apps/api/src/modules/notifications/index.ts:71`), jeho seznam odpovídá ADR-122 (`docs/adr/adr-register.md:107`), takže se katalog rozchází s ADR-122 |
| `dedupe.records_linked`, `dedupe.link_updated`, `dedupe.link_removed` (`:99-101`) | jádro, leady | žádný odběr |
| `privacy.erasure_approved` (`:102`), `privacy.erasure_completed` (`:105`) | audit | `audit` nemá odběr. `privacy.erasure_completed` odebírá `privacy` pro deník výmazů (`apps/api/src/modules/privacy/index.ts:304-306`, ADR-133), katalog ho nezmiňuje |

**N7. Deduplikace neodkládá příchozí data během zámku výmazu.** Vyřešeno v B9: `dedupe` odebírá `privacy.erasure_lock_acquired` a `privacy.erasure_lock_released`, zámky zapisuje i fáze 1 a shoda se zamčeným záznamem se odloží jen s identifikátory do `dedupe.deferred_pairs`. Po dokončení výmazu se zahodí s počtem v `dedupe.erasure_results`, po zamítnutí nebo stažení se vyhodnotí znovu. Původní popis:
ADR-89 (`docs/adr/adr-register.md:74`), ADR-95 (`:80`), ADR-98 (`:83`) a `docs/events/README.md:30`, `:107`, `:109` požadují, aby deduplikace odložila příchozí data do `privacy.erasure_lock_released` a po dokončeném výmazu je zahodila. `dedupe` neodebírá `privacy.erasure_lock_acquired` ani `privacy.erasure_lock_released` (`apps/api/src/modules/dedupe/index.ts:106-108`). Hledání shod nevylučuje zamčené záznamy: `contactMatches` filtruje jen `anonymized_at` (`apps/api/src/modules/core/index.ts:79-92`), `leadMatches` také (`apps/api/src/modules/leads/index.ts:116-120`). Kandidát s příchozími údaji vůči zamčenému záznamu tak může vzniknout i po fázi 1.

**N8. Audit nemá vlastní fázi výmazu.** Vyřešeno v B9: modul `audit` má osobní údaje, fázi 4 a obsluhu výmazu, `core` a `leads` jsou ve fázi 5 a důvody v auditu nemažou. Původní popis:
ADR-89 (`docs/adr/adr-register.md:74`) a `docs/events/README.md:30` uvádějí, že audit anonymizuje volný text u záznamů subjektu ve fázi před modulem vlastnícím subjekt. Modul `audit` má `personalData: false` a `erasurePhase: null` (`apps/api/src/modules/audit/index.ts:32-33`). Důvody v auditu mažou jednotlivé moduly funkcí `clearAuditReasons` (`apps/api/src/platform/audit.ts:33-39`). U obchodů, podprocesů a úkolů to proběhne ve fázích 3 a 2. U kontaktů a leadů ale až ve fázi 4 spolu s vlastníkem (`apps/api/src/modules/core/erasure.ts:21`, `apps/api/src/modules/leads/erasure.ts:20`), ne před ním. Moduly `activities` a `attachments` funkci nevolají.

**N9. Kontrakt obsahuje operace bez implementace a nic to nehlídá.**
12 ze 120 operací kontraktu v1.21 nemá obsluhu (kapitola 5). Test kontroluje jen směr modul → kontrakt (`apps/api/test/architecture.test.ts:48-50`) a trasy se registrují jen pro implementované operace (`apps/api/src/app.ts:117-133`), takže chybějící operace vrací 404 z `setNotFoundHandler` (`apps/api/src/app.ts:104-107`). Kontrakt přitom slouží jako zdroj typů pro frontend (`CLAUDE.md:99`).

**N10. Právní kontrola nemůže bez DocuSign projít výchozí fází Podpis.**
Výchozí definice právní kontroly má fázi s `completion: signature` (`apps/api/migrations/processes/0001_processes.sql:81`, ADR-63 `docs/adr/adr-register.md:48`). Ruční posun takové fáze je zakázaný (`apps/api/src/modules/processes/instances.ts:349`) a konektor DocuSign chybí. Brána `legal_review` s výchozí definicí proto nemůže skončit výsledkem completed, dokud admin definici nezmění podle ADR-54.

**N11. Testy nehlídají vše, co ADR-37 a katalog slibují.**
`docs/events/README.md:30` správně uvádí, že fázi výmazu hlídá architektonický test (`apps/api/test/architecture.test.ts:30-34`). Shodu importů s `dependsOn` (N2) a přístup do cizího schématu (N3) hlídá test od ADR-139. Nehlídá evidenci publikovaných událostí v registru (N4).

## 7. Otevřené body

1. **ADR-34:** Vyřešeno v ADR-137, ADR-151 a ADR-155, implementace B3 (N1). Zapnutí `margin_rules` před nákupními cenami z ERP rozhodl ADR-155 (OB-4). Chování hledání, sloučení a portů u vypnutého modulu (OB-3 zadání) čeká na potvrzení vlastníkem.
2. **ADR-37:** Vyřešeno v ADR-139, porty a test skutečných importů (N2).
3. **ADR-35:** Vyřešeno v ADR-139, tabulky platformy jen přes funkce platformy (N3).
4. **Katalog událostí:** Doplnit id modulů do sloupce producent, opravit příjemce podle skutečných odběrů a ADR-109, ADR-122, ADR-133, nebo odběry doplnit. Rozhodnout, zda registr má evidovat publikované události a verze (N4, N6).
5. **Výmaz:** Vyřešeno v B9, deduplikace odkládá shody při zámku (N7) a audit má vlastní fázi před vlastníky subjektu (N8). Konektory (C2, C3) musí odkládat příchozí data stejně.
6. **Rozsah F1:** Konektory M365 a DocuSign, adaptér ERP pro produkty a ceny, položky obchodu a `changeProcessSubject` nejsou v kódu. Závisí na externích krocích z `CLAUDE.md:75-76` a `CLAUDE.md:80` (sandbox ERP, účet DocuSign, admin consent v Entra ID). Bez DocuSign blokuje výchozí právní kontrola (N10).
7. **ADR-52:** Výčet F1 v ADR-52 a `CLAUDE.md:67` nezahrnuje moduly `org`, `settings`, `access`, `i18n`, `privacy`, `search`, `views` a `notifications`, které vznikly podle pozdějších ADR. Rozhodnout, zda plán aktualizovat novým ADR.
8. **Osobní údaje zaměstnanců:** `platform.users` nese `display_name` a `email` (`apps/api/migrations/platform/0002_users.sql:5-6`) a modul `platform` má `personalData: false`. Výmaz podle ADR-59 se týká kontaktů a leadů (`apps/api/src/platform/modules.ts:47`). Zda se údaje uživatelů CRM mají řídit registrem výmazu, z kódu ani ADR zjistit nejde.
9. **Odpovědnost vývojářů:** CLAUDE.md přiřazuje role, ne moduly. Přiřazení Dev A v tabulce je odvozené. Konkrétní vlastnictví modulů z repozitáře zjistit nejde (žádný soubor CODEOWNERS ani podobné přiřazení v kódu nalezen nebyl).
