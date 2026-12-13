# Zadání B5, B9 a B11: hranice modulů, výmaz a dodavatelský řetězec

Stav k commitu 555eef2. Cesty jsou relativní ke kořeni repozitáře, čísla řádků platí pro tento commit. Zdroje: `docs/plan/backlog-po-revizi.md` (B5, B9, B11), registr ADR (ADR-35, ADR-37, ADR-60, ADR-67, ADR-83, ADR-89, ADR-95, ADR-98, ADR-107, ADR-128, ADR-131, ADR-139), `docs/architektura/registr-modulu.md` (N2, N3, N7, N8, N11), `docs/data/datovy-model.md` (5.1) a `docs/bezpecnost/threat-model.md` (O16, T25, T32).

Vlastník všech tří úkolů je podle backlogu Dev A. Podle CLAUDE.md se kód, migrace, Dockerfile ani workflow nepíšou, dokud vlastník výslovně nenapíše „kóduj“. Zadání popisuje změny slovně, hotový kód neobsahuje.

## 0. Společná pravidla a pořadí

Každý krok (K) je samostatný PR, který projde `pnpm -r typecheck`, `pnpm -r test` a `pnpm -r build` a dá se sloučit bez ostatních kroků. Pořadí uvnitř úkolu je závazné. Pořadí mezi úkoly je doporučené kvůli kolizím ve stejných souborech.

| Pořadí | Krok | Proč v tomto pořadí |
|---|---|---|
| 1 | B11-K1, B11-K2 | nezávislé na kódu API, lze souběžně s čímkoli |
| 2 | B5-K1 | test skutečných importů a oprava `processes` na `org` |
| 3 | B5-K2 | mechanismus portů v platformě bez použití |
| 4 | B5-K3, B5-K4 | porty obchodů a leadů |
| 5 | B9-K1 | audit jako fáze výmazu, před B5-K5 kvůli souboru `modules/audit/index.ts` jen z praktických důvodů (menší konflikt), pořadí lze prohodit |
| 6 | B5-K5 | tabulky schématu platform jen přes funkce platformy |
| 7 | B5-K6 | porty platformy pro `settings.policies` a `org.assignments` |
| 8 | B5-K7 | test odkazů na cizí schémata |
| 9 | B9-K2 | odkládání příchozích dat v deduplikaci při zámku výmazu |

Souvislosti s jinými úkoly backlogu:
- B2 (ADR-136) mění cache politik v `apps/api/src/platform/policies.ts` a zápis oprávnění rolí. B5-K5 a B5-K6 sahají na stejná místa. Kdo sloučí druhý, přizpůsobí se. Zápis oprávnění rolí přes funkci platformy z B5-K5 je pro B2 výhodný, protože zvýšení čítače verze a pg_notify pak bude na jednom místě.
- B3 (ADR-137) zavádí vypnutí modulu. Volání portu do vypnutého modulu (například brány do vypnutých procesů) B5 neřeší, rozhodne B3. B5 jen zajistí, že port má vždy jednu implementaci.
- B10 opraví katalog událostí. Věta o auditu v `docs/events/README.md:30` a příjemci v řádcích 107 a 109 se po B9 musí shodovat s registrem.

## 1. B5 Porty místo injekce, test skutečného grafu importů, přístup jen do vlastního schématu (ADR-139)

### 1.1 Cíl

ADR-139 požaduje: závislosti podle skutečných importů, obousměrné vazby obrácením závislosti přes port vlastněný modulem, který cizí chování potřebuje, porty deklarované v registru, test acyklického grafu importů i `dependsOn`, test, že implementace portu závisí na vlastníkovi, přístup modulu jen do vlastního schématu, do schématu platform jen přes funkce platformy a čtení cizích schémat platformou jen přes porty (`settings.policies`, `org.assignments`).

### 1.2 Současný stav

Injekce v registru:
- `apps/api/src/modules/index.ts:10`, `:12`, `:16` importují z modulů kromě definic i implementace `convertedDealIds`, `dealApprovals`, `leadProcesses`, `processGates`, `processGateStatus`, `leadDuplicates`.
- `apps/api/src/modules/index.ts:44` předává obchodům brány, stav bran a schválení z `processes` a `convertedDeals` z `leads`. `:45` předává leadům podprocesy z `processes` a hledání duplicit z `dedupe`.
- Rozhraní už dnes vlastní modul, který chování potřebuje: `GateEvaluator` (`apps/api/src/modules/deals/gates.ts:36`), `DealApprovals` (`:41-47`), `GateStatusReader` (`:53`), `DealHooks` (`:55-60`), `LeadProcesses` (`apps/api/src/modules/leads/processes.ts:4-9`), `DuplicateFinder` (`apps/api/src/modules/leads/index.ts:175`). Směr závislosti implementace je tedy správný, ale registr porty nezná a test je nevidí.
- Náhradní chování při chybějící implementaci: `noApprovals` a `withoutProcesses` (`apps/api/src/modules/deals/gates.ts:62-72`, `:76`), `withoutProcessesStatus` (`:79-80`, použito v `apps/api/src/modules/deals/deals.ts:295`), `noProcesses` (`apps/api/src/modules/leads/processes.ts:12-22`), prázdné hledání duplicit (`apps/api/src/modules/leads/index.ts:177`). `convertedDeals` je nepovinné (`apps/api/src/modules/deals/gates.ts:59`) a bez něj výmaz tiše vynechá obchody z konverze (`apps/api/src/modules/deals/index.ts:75`).
- Implementace: `processGates` (`apps/api/src/modules/processes/index.ts:16`), `processGateStatus` (`:37`), `leadProcesses` (`:71`), `dealApprovals` (`apps/api/src/modules/processes/discounts.ts:494`), `convertedDealIds` (`apps/api/src/modules/leads/erasure.ts:43`), `leadDuplicates` (`apps/api/src/modules/dedupe/index.ts:139`).
- Volání: brány a schválení `apps/api/src/modules/deals/deals.ts:295`, `:338`, `:432`, `:434`, `:474`, podprocesy při konverzi `apps/api/src/modules/leads/index.ts:374`, `:379`, `:411`, duplicity `:248`.

Skutečný graf importů (ověřeno nad `apps/api/src/modules/**` bez `index.ts`):
- Statické importy mezi moduly jsou acyklické. Cykly `deals ↔ processes`, `deals ↔ leads`, `leads ↔ processes` a `leads ↔ dedupe` vznikají až injekcí v `index.ts:44-45` (registr modulů, kapitola 4).
- Jediný import mimo `dependsOn`: `processes` importuje `managerChain` z `org` (`apps/api/src/modules/processes/discounts.ts:12`), `dependsOn` modulu `processes` je `['platform', 'settings', 'leads', 'deals']` (`apps/api/src/modules/processes/index.ts:154`).
- Platforma z modulů neimportuje. Moduly importují jen `main.ts` (`apps/api/src/main.ts:13-14`), `reapply-erasures-cli.ts:6`, `migrate-cli.ts:4` a `modules/index.ts`.

Registr a test:
- `ModuleDefinition` (`apps/api/src/platform/modules.ts:68-84`) nemá porty. `checkRegistry` (`:86-116`) kontroluje jen deklarované `dependsOn`.
- `apps/api/test/architecture.test.ts:22-28` testuje jen `dependsOn`, `:36-38` pevné pořadí migrací.

Schéma platform a cizí schémata:
- `access` čte a zapisuje `platform.role_permissions` (`apps/api/src/modules/access/index.ts:27`, `:72`).
- `i18n` čte a zapisuje `platform.user_preferences` (`apps/api/src/modules/i18n/index.ts:30`, `:297`, `:304`).
- `org` čte `platform.users` a `platform.user_preferences` (`apps/api/src/modules/org/index.ts:141`, `:152`).
- `audit` čte `platform.audit_events` (`apps/api/src/modules/audit/index.ts:38`) a odvozuje typ řádku z `Database['platform.audit_events']` (`:7`).
- Platforma čte `settings.policies` (`apps/api/src/platform/policies.ts:36` ve `storedPolicies`, `:32`) a `org.assignments` (`apps/api/src/platform/permissions.ts:96-97` ve `visibleOwners`, `:92`).
- Jiný přístup modulu do cizího doménového schématu nalezen nebyl. Moduly čtou cizí data přes exportované funkce, například `dealForApproval` nebo `leadInfo`.

`visibleOwners` volá 24 míst v modulech (`activities`, `attachments`, `core`, `deals`, `dedupe`, `leads`, `processes`, `search`, `tasks`) přímo s `ctx.db`, jedno s transakcí konverze (`apps/api/src/modules/leads/index.ts:346`, `tx` je tam `ctx.db`). `ownerInScope` (`apps/api/src/platform/permissions.ts:106`) volá `visibleOwners` uvnitř.

### 1.3 Návrh portů

Port je pojmenované rozhraní vlastněné modulem. Vlastník definuje typ a token portu v novém souboru `ports.ts` svého modulu. Implementující modul port importuje, takže musí mít vlastníka v `dependsOn`. Všechny porty jsou povinné: registr bez implementace portu neprojde `checkRegistry` a aplikace se nespustí. Náhradní chování (`withoutProcesses`, `withoutProcessesStatus`, `noApprovals`, `noProcesses`, prázdné duplicity) se odstraní, protože v registru vždy je implementující modul a tichá náhrada by při chybě zapojení otevřela brány nebo vynechala data z výmazu.

| Port | Vazba | Vlastník | Implementuje | Metody slovně | Dnešní implementace | Dnešní zapojení |
|---|---|---|---|---|---|---|
| `deals.gate_evaluator` | deals a processes | deals | processes | Pro obchod a seznam bran v transakci přechodu vrátí nesplněné brány. U brány schválení slevy synchronně porovná snapshot a neshodné schválení zneplatní (ADR-65, ADR-72). | `processGates` (`processes/index.ts:16`) | `index.ts:44` jako `gates` |
| `deals.gate_status` | deals a processes | deals | processes | Pro obchod a seznam bran vrátí stav každé brány (splněno, nevyžaduje se, běží, chybí, neshoda schválení) a id podprocesu, bez vedlejších účinků (ADR-119). | `processGateStatus` (`processes/index.ts:37`) | `index.ts:44` jako `gateStatus` |
| `deals.approvals` | deals a processes | deals | processes | Zjistí, zda obchod má aktivní schválení. Synchronně zneplatní schválení obchodu s příčinou a vrátí, zda něco zneplatnilo. Po změně vlastníka přepočte schvalovatele a řešitele a vrátí, zda zneplatnil schválení (ADR-65, ADR-86, ADR-97). | `dealApprovals` (`processes/discounts.ts:494`) | `index.ts:44` jako `approvals` |
| `deals.converted_deals` | deals a leads | deals | leads | Pro seznam leadů vrátí id obchodů vzniklých jejich konverzí, pro výmaz (ADR-89, ADR-98). | `convertedDealIds` (`leads/erasure.ts:43`) | `index.ts:44` jako `convertedDeals` |
| `leads.processes` | leads a processes | leads | processes | Vrátí aktivní podprocesy leadu. Přenese všechny podprocesy leadu, aktivní i ukončené, na obchod v transakci konverze. Zruší aktivní podprocesy leadu s kódem důvodu (ADR-66, ADR-73). | `leadProcesses` (`processes/index.ts:71`) | `index.ts:45` první argument |
| `leads.duplicates` | leads a dedupe | leads | dedupe | Pro nový lead vrátí id kandidátů duplicit v rozsahu dat uživatele, bez příchozích údajů (ADR-83). | `leadDuplicates` (`dedupe/index.ts:139`) | `index.ts:45` druhý argument |
| `platform.policy_store` | platforma a settings | platform | settings | Načte uložené hodnoty politik firmy (jeden řádek tabulky `settings.policies`), bez výchozích hodnot, ty doplní platforma z kontraktu. | čtení v `storedPolicies` (`platform/policies.ts:36`) | `main.ts:26`, `test/helpers.ts:93` |
| `platform.team_membership` | platforma a org | platform | org | Pro uživatele a datum vrátí id uživatelů, kteří s ním k tomu datu sdílejí tým podle platných organizačních přiřazení (ADR-58, ADR-104). | SQL ve `visibleOwners` (`platform/permissions.ts:96-97`) | volá se přímo z modulů |

Typy, které už dnes vlastní obchody a leady (`GateEvaluator`, `GateStatusReader`, `DealApprovals`, `InvalidationCause`, `LeadProcesses`, `DuplicateFinder`), se nepřejmenovávají, jen se k nim v `ports.ts` přidají tokeny. `DuplicateFinder` se přesune z `leads/index.ts:175` do `leads/ports.ts`. Typ `DealHooks` (`deals/gates.ts:55-60`) zanikne.

### 1.4 Změna `ModuleDefinition` a `checkRegistry` v `apps/api/src/platform/modules.ts`

- Nový typ tokenu portu s id, id vlastníka a typovým parametrem implementace. Pomocná funkce pro vytvoření tokenu a pomocná funkce pro spojení tokenu s implementací (vazba), aby typ implementace kontroloval TypeScript.
- `ModuleDefinition` dostane dvě nepovinná pole: `ports` (tokeny portů, které modul vlastní) a `implements` (vazby portů, které modul implementuje).
- Nový typ rozlišovače portů s metodou, která pro token vrátí implementaci, a funkce, která z registru sestaví rozlišovač. Rozlišení je zpožděné: modul dostane rozlišovač při vytvoření a implementaci z něj čte až při volání, takže nevadí pořadí vytváření modulů.
- `checkRegistry` přidá chyby: dva porty se stejným id, token portu v `ports` modulu, který není jeho vlastníkem podle tokenu, vazba na port, který žádný modul nevlastní, implementující modul nemá vlastníka v `dependsOn` („implementace portu musí záviset na vlastníkovi“), port má víc než jednu implementaci, port nemá implementaci.
- `RequestContext` (`:14-38`) dostane metodu, která vrátí vlastníky v rozsahu dat přihlášeného uživatele (`null` pro rozsah vše), vyhodnocenou nad `db` téhož kontextu. Viz 1.7.
- `migrationOrder` (`:119-132`) se nemění.

### 1.5 Změna `apps/api/src/modules/index.ts`

- Řádky 10, 12 a 16 budou importovat jen definice modulů a jejich továrny. Implementace (`convertedDealIds`, `dealApprovals`, `leadProcesses`, `processGates`, `processGateStatus`, `leadDuplicates`) se z `index.ts` neimportují a moduly je přestanou exportovat ze svého `index.ts`, pokud je nepotřebuje nikdo jiný (`dealApprovals` v `processes/index.ts:209`).
- `createModules` (`:36-57`) vytvoří zpožděný rozlišovač portů a předá ho továrnám `createDealsModule` a `createLeadsModule`. Po sestavení seznamu modulů (`:37-54` a `:56`) rozlišovač naplní z vazeb celého registru.
- Řádek 44 se změní na vytvoření obchodů jen s rozlišovačem. Řádek 45 stejně pro leady.
- `platformModule` (`:24-32`) dostane `ports` s porty `platform.policy_store` a `platform.team_membership` (krok K6).
- `processesModule`, `leads` a `dedupe` deklarují `implements`. `settings` a `org` deklarují `implements` pro porty platformy (krok K6).
- Návratový typ `createModules` zůstává seznam modulů, takže `main.ts:21`, `reapply-erasures-cli.ts:12`, `migrate-cli.ts:4` a `test/helpers.ts:81` se kvůli portům modulů nemění. Výmaz v `reapply-erasures-cli.ts` funguje, protože rozlišovač je uvnitř modulů.

### 1.6 Přístup do schématu platform (moduly access, i18n, org, audit)

ADR-139: tabulky schématu platform jen přes funkce platformy. Tabulky zůstávají ve schématu platform a v migracích modulu `platform`, přesun tabulek se nedělá (migrace jsou jen aditivní a přesun by vyžadoval přejmenování).

| Modul | Dnes | Nová funkce platformy | Kde |
|---|---|---|---|
| access | čtení řádku role i se zámkem (`access/index.ts:27`), upsert (`:72`) | čtení oprávnění role s volitelným zámkem řádku a zápis nové sady oprávnění role s verzí a autorem změny | `apps/api/src/platform/permissions.ts`, vedle `PermissionService`, který tabulku čte (`:48`) |
| i18n | čtení jazyka uživatele (`i18n/index.ts:30`), čtení se zámkem (`:297`), upsert (`:304`) | čtení preference uživatele s volitelným zámkem a zápis jazyka s verzí | `apps/api/src/platform/users.ts`, protože `platform.user_preferences` má cizí klíč do `platform.users` |
| org | aktivní uživatelé (`org/index.ts:141`), jazyky všech uživatelů (`:152`) | seznam aktivních uživatelů s id, jménem, e-mailem a rolemi a mapa jazyků uživatelů | `apps/api/src/platform/users.ts` |
| audit | dotaz se stránkováním (`audit/index.ts:38-49`), typ řádku (`:7`) | čtení auditních záznamů podle filtrů kontraktu, kurzoru a limitu a exportovaný typ řádku auditu | `apps/api/src/platform/audit.ts` vedle `writeAudit` a `clearAuditReasons` |

Logika operací (kontrola verze, události, audit čtení auditu) zůstává v modulech. Funkce platformy jen čtou a zapisují tabulky.

### 1.7 Čtení `settings.policies` a `org.assignments` platformou

- `platform.policy_store`: `storedPolicies` (`apps/api/src/platform/policies.ts:32-45`) přestane číst databázi sama a dostane implementaci portu. Cache a `invalidate` zůstávají v platformě. Implementaci v `settings` tvoří funkce čtoucí řádek 1 z `settings.policies`. `main.ts:26` a `test/helpers.ts:93` předají implementaci z rozlišovače sestaveného z registru (`main.ts:21` modules už existují před řádkem 26). `contractPolicies` (`:27-29`) se nemění.
- `platform.team_membership`: `visibleOwners` (`apps/api/src/platform/permissions.ts:92-101`) dostane implementaci portu jako parametr a SQL nad `org.assignments` se přesune do `org` jako implementace. Rozsah vlastní a vše se dál rozhoduje v platformě bez volání portu.
- Moduly přestanou volat `visibleOwners` přímo. `app.ts` při sestavení kontextu (`:169-188`) přidá do `RequestContext` metodu vlastníků v rozsahu dat s implementací portu z nové položky `AppDeps` (`:18-30`). Všech 24 volání v modulech přejde na metodu kontextu. `ownerInScope` (`permissions.ts:106-110`) bude brát tuto metodu z kontextu.
- `test/helpers.ts` předá do `buildApp` rozlišovač stejně jako `main.ts`.

### 1.8 Architektonický test v `apps/api/test/architecture.test.ts`

Analýza zdrojů:
- Test projde všechny soubory `.ts` v `apps/api/src`. Parsuje je syntakticky (bez typové kontroly) a sbírá deklarace importu, exporty s `from`, dynamické `import()` a importy jen typů. Importy typů se počítají, protože i typ je závislost hranice. Komentáře se ignorují.
- Parser: API TypeScriptu 7.0.2 (`apps/api/package.json`) je nativní a jeho programové rozhraní pro JavaScript je nutné před implementací ověřit. Pokud nevyhoví, použije se jen pro test alias vývojové závislosti na `typescript@5.9.3`, který už v `pnpm-lock.yaml` je kvůli `tools/api-types`, a jen jeho syntaktický parser. Regulární výrazy nad zdrojem se nepoužijí, protože nezvládnou víceřádkové importy, komentáře a řetězce.
- Relativní cesta importu se převede na modul: `src/modules/<id>/...` je modul `<id>`, `src/platform/...` je `platform`. `src/modules/index.ts`, `src/main.ts`, `src/app.ts` a `src/*-cli.ts` jsou kořeny skládání a do grafu modulů nepatří.

Kontroly grafu importů a co přesně selže:
1. Import z modulu A do modulu B, kde B není v `dependsOn` modulu A. Hláška obsahuje modul, cílový modul, soubor a řádek, například `processes: importuje org (src/modules/processes/discounts.ts:12), dependsOn ho neuvádí`. Před K1 selže právě tento případ.
2. Cyklus v grafu importů mezi moduly. Hláška vypíše cestu a u každé hrany soubor a řádek.
3. Cyklus v grafu `dependsOn` (zůstává `checkRegistry`, test `:22-28`).
4. Soubor v `src/platform/` importuje z `src/modules/`.
5. `src/modules/index.ts` importuje z modulu něco jiného než definici modulu nebo továrnu modulu (pravidlo podle jména: hodnota končí na `Module` nebo je to funkce `create...Module`, importy typů z platformy a `erasurePlan` jsou povolené). Tím se nedá vrátit ruční injekce implementací.
6. Porty v registru produkce (`modules`): `checkRegistry` bez chyb, každý port vlastněný v registru má právě jednu implementaci a implementující modul má vlastníka v `dependsOn`. Test navíc ověří pro každou vazbu, že implementující modul skutečně importuje z vlastníka (hrana v grafu importů), aby deklarace nelhala.
7. `dependsOn` bez odpovídajícího importu se nehlásí jako chyba, protože `dependsOn` určuje i pořadí migrací a cizí klíče do jádra (ADR-35).

Odkazy na cizí schémata (krok K7):
- Množinu tabulek test vezme z klíčů typu `Database` v `apps/api/src/platform/db.ts` (`:9`) stejným parserem.
- V kódu modulu hledá řetězcové literály, šablonové literály včetně částí `sql` a indexované typy (`Database['schema.tabulka']`), které obsahují `schema.tabulka` z této množiny, i ve tvaru s aliasem (`'deals.deals as d'`) a v uvozovkách (`"org"."assignments"`). Typy událostí jako `settings.role_permissions_changed` nejsou tabulky, takže je test nehlásí.
- Vlastní schéma modulu je schéma se jménem jeho id. Moduly s `migrations: null` (`audit`, `search`) vlastní schéma nemají.
- Selže: modul odkazuje na tabulku jiného schématu, včetně `platform` (hláška modul, tabulka, soubor, řádek). Kód v `src/platform/`, `app.ts`, `main.ts` a `*-cli.ts` odkazuje na tabulku mimo schéma `platform`. Výjimka je jen `src/platform/db.ts`, který tabulky deklaruje.
- Mez: jméno tabulky složené za běhu z proměnných test nezachytí. Pravidlo revize: jména tabulek jen jako literál.

Kontrola testu samotného: test obsahuje umělé zdroje v paměti (ne soubory v `src`) a ověří, že pozná cyklus importů, import mimo `dependsOn`, odkaz na cizí schéma v literálu, šabloně `sql` i typu, a že nehlásí typ události ani tabulku v komentáři. Tím je splněno kritérium backlogu „architektonický test selže na cyklu importů a na odkazu do cizího schématu“.

### 1.9 Kroky

**B5-K1 Test skutečných importů a závislost processes na org**
- `apps/api/src/modules/processes/index.ts:154`: doplnit `org` do `dependsOn`.
- `apps/api/test/architecture.test.ts`: analýza importů a kontroly 1 až 4 z 1.8, umělé zdroje pro cyklus a import mimo `dependsOn`.
- `apps/api/package.json` a `pnpm-lock.yaml`: alias parseru, jen pokud API TypeScriptu 7 nestačí.
- Test pořadí migrací (`architecture.test.ts:36-38`): ověřit, že se pořadí nezmění. `org` je už před `processes`, takže by se měnit nemělo.
- Sloučitelnost: injekce v `index.ts` zůstává, statický graf je acyklický, test projde.

**B5-K2 Mechanismus portů v platformě**
- `apps/api/src/platform/modules.ts`: token portu, vazba, pole `ports` a `implements`, rozlišovač, nové chyby `checkRegistry` podle 1.4.
- `apps/api/test/architecture.test.ts`: testy `checkRegistry` nad umělým registrem pro každou novou chybu.
- Sloučitelnost: žádný modul porty zatím nepoužívá, registr produkce se nemění.

**B5-K3 Porty obchodů**
- Nový `apps/api/src/modules/deals/ports.ts` s tokeny `deals.gate_evaluator`, `deals.gate_status`, `deals.approvals`, `deals.converted_deals`.
- `apps/api/src/modules/deals/gates.ts`: odstranit `DealHooks`, `noApprovals`, `withoutProcesses`, `withoutProcessesStatus`. Čisté funkce `applicableGates` a `gatesForCreation` zůstávají.
- `apps/api/src/modules/deals/index.ts:62`: továrna přijme rozlišovač, deklaruje `ports`. `erase` (`:73-87`) čte obchody z konverze přes port, ne přes nepovinný hook.
- `apps/api/src/modules/deals/deals.ts:295`, `:338`, `:432`, `:434`, `:474`: volání přes rozlišovač.
- `apps/api/src/modules/processes/index.ts`: `implements` pro tři porty obchodů. Importy typů z `../deals/gates.js` (`:6`) a `../deals/...` v `discounts.ts:11` přejdou na `deals/ports.ts`.
- `apps/api/src/modules/leads/index.ts` (definice modulu): `implements` pro `deals.converted_deals`.
- `apps/api/src/modules/index.ts:44` a importy `:10`, `:12`: podle 1.5.
- Testy: stávající `deals.test.ts`, `processes.test.ts`, `discounts.test.ts`, `privacy.test.ts` musí projít beze změny chování. Nový test registru: odebrání `implements` z `processes` způsobí chybu `checkRegistry` „port deals.gate_evaluator nemá implementaci“.
- Sloučitelnost: leady dál dostávají injekci podle `:45`, protože ta se mění až v K4.

**B5-K4 Porty leadů**
- Nový `apps/api/src/modules/leads/ports.ts` s tokeny `leads.processes` a `leads.duplicates`, do něj přesunout `LeadProcesses` z `leads/processes.ts` a `DuplicateFinder` z `leads/index.ts:175`. `noProcesses` odstranit a `leads/processes.ts` zrušit.
- `apps/api/src/modules/leads/index.ts:177`: továrna přijme rozlišovač, deklaruje `ports`. Volání `:248`, `:374`, `:379`, `:411` přes rozlišovač.
- `apps/api/src/modules/processes/index.ts:7`, `:71`: typ z `leads/ports.ts`, `implements` pro `leads.processes`.
- `apps/api/src/modules/dedupe/index.ts:139`, `:146`: `implements` pro `leads.duplicates`. `leadDuplicates` se přestane exportovat.
- `apps/api/src/modules/index.ts:45`, `:16`, `:12`: podle 1.5. Po K4 platí kontrola 5 z 1.8 a přidá se do testu.
- Testy: `convert.test.ts`, `leads.test.ts`, `dedupe.test.ts` beze změny chování. Test kontroly 5 a 6 z 1.8.

**B5-K5 Tabulky schématu platform přes funkce platformy**
- Podle tabulky v 1.6: `platform/permissions.ts` a `modules/access/index.ts`, `platform/users.ts` a `modules/i18n/index.ts`, `platform/users.ts` a `modules/org/index.ts`, `platform/audit.ts` a `modules/audit/index.ts`. Lze rozdělit na čtyři PR po modulech.
- Testy: `access.test.ts`, `i18n.test.ts`, `org.test.ts` musí projít beze změny. Čtení auditu přes `/v1/audit` dnes testuje jen `i18n.test.ts`, proto K5 přidá test operace `listAuditEvents` s filtry a kurzorem, který musí projít před změnou i po ní. `runtime-role.test.ts` ověří, že nové funkce platformy nepotřebují jiná práva role `crm_app` (ADR-131), audit zůstává jen pro přidávání.
- Sloučitelnost: změny jsou uvnitř modulu a platformy, rozhraní operací se nemění.

**B5-K6 Porty platformy**
- `apps/api/src/platform/policies.ts`: token `platform.policy_store`, `storedPolicies` přijme implementaci.
- `apps/api/src/platform/permissions.ts`: token `platform.team_membership`, `visibleOwners` a `ownerInScope` podle 1.7.
- `apps/api/src/modules/settings/index.ts` a `apps/api/src/modules/org/index.ts`: implementace a `implements`.
- `apps/api/src/modules/index.ts:24-32`: `ports` u `platformModule`.
- `apps/api/src/platform/modules.ts`: metoda vlastníků v rozsahu dat v `RequestContext`.
- `apps/api/src/app.ts:18-30`, `:169-188`: nová položka `AppDeps` a metoda kontextu.
- `apps/api/src/main.ts:26`, `:27-39` a `apps/api/test/helpers.ts:81-125`: rozlišovač z registru do `storedPolicies` a `buildApp`.
- 24 volání `visibleOwners` v modulech a volání `ownerInScope` přejde na kontext.
- Testy: `related-scope.test.ts`, `views.test.ts`, `mail-visibility.test.ts`, `discounts.test.ts` (rozsah týmu přes `org.assignments`) a `i18n.test.ts:140-141` (změna politiky) beze změny chování.
- Sloučitelnost: kolize s B2 v `policies.ts`, viz kapitola 0.

**B5-K7 Test odkazů na cizí schémata a dokumentace**
- `apps/api/test/architecture.test.ts`: kontrola schémat z 1.8 a umělé zdroje. Po K5 a K6 musí projít bez výjimek.
- Dokumentace: `docs/architektura/registr-modulu.md` (kapitola 1 testy, kapitola 4 graf bez čárkovaných hran, porty v tabulce modulů, N2, N3, N11 jako vyřešené) a `docs/data/datovy-model.md` (5.1).

### 1.10 Kritéria přijetí

- `apps/api/src/modules/index.ts` neimportuje žádnou implementaci a nepředává modulům funkce jiných modulů. Kontrola 5 z 1.8 to hlídá.
- `processes` má `org` v `dependsOn` a test na importy mimo `dependsOn` by bez této opravy selhal.
- Registr deklaruje osm portů z 1.3, každý má právě jednu implementaci v modulu, který vlastníka uvádí v `dependsOn` a skutečně z něj importuje.
- Aplikace se nespustí, když port nemá implementaci (`checkRegistry` v `app.ts:53-54`).
- Žádný modul neodkazuje na tabulku cizího schématu a platforma nečte `settings.policies` ani `org.assignments`. Test K7 projde a jeho umělé zdroje dokazují, že by porušení odhalil.
- Chování API se nemění: celá sada `pnpm -r test` projde a kontrakt se nemění.

### 1.11 Rizika

- Zpožděný rozlišovač čtený před naplněním. Zmírnění: rozlišovač při čtení nenaplněného portu vyhodí chybu s id portu, ne `undefined`, a registr se plní v `createModules` před vrácením seznamu.
- API TypeScriptu 7 pro test nemusí být dostupné. Zmírnění: alias na `typescript@5.9.3` jen pro syntaktický parser, verze už v lockfile je.
- Mechanická změna 24 volání `visibleOwners` může minout transakci. Zmírnění: metoda kontextu používá `db` téhož kontextu, ve kterém je u zápisových operací transakce (`app.ts:225`), a `leads/index.ts:346` dnes předává právě `ctx.db`.
- Odstranění náhradního chování mění sémantiku pro registr bez `processes`. Takový registr dnes v kódu ani testech není (ověřeno, `createDealsModule` a `createLeadsModule` volá jen `index.ts`).
- Souběh s B2 a B3 ve stejných souborech, viz kapitola 0.

### 1.12 Odhad

| Krok | MD |
|---|---|
| K1 | 0,5 až 1 |
| K2 | 1 až 1,5 |
| K3 | 1 až 1,5 |
| K4 | 0,5 až 1 |
| K5 | 1 až 1,5 |
| K6 | 1 až 1,5 |
| K7 | 0,5 až 1 |
| Celkem | 5,5 až 9 |

Odhad je o 1,5 až 2 MD vyšší než 4 až 7 MD v backlogu. Důvod: porty platformy znamenají změnu 24 volání `visibleOwners` a sestavení kontextu v `app.ts` a test potřebuje syntaktický parser místo hledání textu.

## 2. B9 Audit jako samostatná fáze výmazu před vlastníkem subjektu, deduplikace při zámku výmazu (ADR-89, ADR-95, ADR-98)

### 2.1 Cíl

ADR-89: audit, obchody a procesy D8 anonymizují volný text u záznamů subjektu ve fázi před modulem vlastnícím subjekt a konektory a deduplikace odloží zpracování příchozích dat do `privacy.erasure_lock_released`. ADR-95: odkládání podle události `privacy.erasure_lock_acquired`, bez zjišťování zámku u každé položky. ADR-98: po dokončeném výmazu odložená data zahodit a evidovat jen jejich počet, po zamítnutí nebo stažení je zpracovat. ADR-83: deduplikace je v první fázi výmazu.

### 2.2 Současný stav

Audit:
- Modul `audit` má `personalData: false` a `erasurePhase: null` (`apps/api/src/modules/audit/index.ts:32-33`), obsluhu výmazu nemá.
- Důvody v auditu maže funkce platformy `clearAuditReasons` (`apps/api/src/platform/audit.ts:35-39`), kterou volají moduly samy: obchody ve fázi 3 (`apps/api/src/modules/deals/index.ts:85`), podprocesy ve fázi 3 (`apps/api/src/modules/processes/index.ts:187`), úkoly ve fázi 2 (`apps/api/src/modules/tasks/index.ts:125`), ale kontakty a leady až ve fázi 4 spolu s vlastníkem (`apps/api/src/modules/core/erasure.ts:21`, `apps/api/src/modules/leads/erasure.ts:20`). To je nesoulad N8 s ADR-89.
- Aktivity a přílohy `clearAuditReasons` nevolají, ale ani nezapisují audit s důvodem (ověřeno, žádné volání `writeAudit` s `reason` v `modules/activities` a `modules/attachments`).
- Fáze: dedupe 1 (`apps/api/src/modules/dedupe/index.ts:151`), tasks, activities, attachments 2, deals, processes 3, core 4 (`apps/api/src/modules/core/index.ts:10`), leads 4 (`apps/api/src/modules/leads/index.ts:186`).
- Plán fází se při schválení uloží do `privacy.module_runs` s číslem fáze u každého modulu (`apps/api/src/modules/privacy/index.ts:419-422`). Další fáze i opakování se berou z uložených řádků (`:183-186`, `:446-453`). Účastník výmazu reaguje jen na fázi rovnou svému `erasurePhase` (`apps/api/src/platform/erasure.ts:24`).
- Test `apps/api/test/privacy.test.ts:63-69` ověřuje, že jádro a leady jsou v poslední fázi.

Deduplikace:
- `dedupe` odebírá jen `account.created`, `contact.created`, `lead.created` (`apps/api/src/modules/dedupe/index.ts:106-123`) a nemá odběr `privacy.erasure_lock_acquired` ani `privacy.erasure_lock_released` (N7).
- Detekce uloží kandidáta s příchozími údaji nového záznamu (`:113-121`). Hledání shod vylučuje jen anonymizované záznamy (`apps/api/src/modules/core/index.ts:87` v `contactMatches`, `apps/api/src/modules/leads/index.ts:118` v `leadMatches`), zamčené ne.
- Obsluha výmazu ve fázi 1 smaže příchozí údaje kandidátů k zahrnutým záznamům a otevřené kandidáty zamítne (`apps/api/src/modules/dedupe/index.ts:153-171`). Kandidát vzniklý po fázi 1 a před dokončením výmazu tak zůstane s příchozími údaji.
- Soukromí publikuje zámek při podání (`apps/api/src/modules/privacy/index.ts:396`) a uvolnění s příčinou completed, rejected nebo withdrawn (`:144-147`). Schémata událostí `docs/events/schemas/privacy.erasure_lock_acquired.v1.json` a `privacy.erasure_lock_released.v1.json` nesou `erasure_request_id` a `records` s typem a id, uvolnění navíc `cause`.
- Katalog už deduplikaci jako příjemce uvádí (`docs/events/README.md:107`, `:109`).

### 2.3 Návrh: audit jako samostatná fáze

- Modul `audit` dostane `personalData: true` (drží volný text důvodů), vlastní fázi a obsluhu výmazu. Obsluha smaže důvody auditních záznamů typu `contact` pro `scope.contactIds` a typu `lead` pro `scope.leadIds` přes `clearAuditReasons` a vrátí počet v `counts`. Je idempotentní, protože maže jen neprázdné důvody. Zápis jde přes funkci platformy, takže odpovídá pravidlu B5 o schématu platform. UPDATE sloupce `reason` role `crm_app` smí (ADR-131).
- Číslování fází: audit 4, `core` a `leads` 5. Ostatní fáze se nemění. Audit tak běží po obchodech, podprocesech a úkolech a před vlastníky subjektu, jak říká ADR-89, a má vlastní fázi s vlastní lhůtou a výsledkem podle backlogu.
- `core/erasure.ts:21` a `leads/erasure.ts:20` přestanou volat `clearAuditReasons`, protože to udělá fáze auditu dřív.
- Obchody, podprocesy a úkoly dál mažou důvody svých záznamů samy (`deals/index.ts:85`, `processes/index.ts:187`, `tasks/index.ts:125`), protože množinu zasažených obchodů a podprocesů určují ony (ADR-128). Modul `audit` je v kategorii platform s `dependsOn: ['platform']` a nesmí kvůli tomu záviset na doménových modulech.
- Kontrakt ani katalog událostí se nemění. Číslo fáze je v událostech celé číslo bez výčtu.

### 2.4 Návrh: deduplikace při zámku výmazu

Nové tabulky ve schématu `dedupe` (aditivní migrace `apps/api/migrations/dedupe/0002_...sql`), jen identifikátory, bez osobních údajů:
- Zámky: typ a id záznamu, id žádosti. Primární klíč typ a id záznamu.
- Odložené dvojice: typ entity, id nového záznamu, id zamčeného záznamu, id žádosti, čas vzniku. Unikátní typ a obě id.
- Výsledky: id žádosti, počet zahozených, počet zpracovaných, příčina a čas uvolnění. Tím deduplikace eviduje počet podle ADR-98.

Chování:
- Nový odběratel `privacy.erasure_lock_acquired` zapíše zámky záznamů z `records`. Pokud pro žádost už existuje výsledek (uvolnění bylo zpracované dřív), zámky nezapíše, aby nezůstaly viset.
- Detekce (`dedupe/index.ts:106-123`) po nalezení shod rozdělí shody podle zámků. Pro shodu se zamčeným záznamem, nebo když je zamčený sám nový záznam, kandidáta neuloží a zapíše odloženou dvojici bez snímku údajů. Shody s nezamčenými záznamy zpracuje jako dnes. Účty se výmazu netýkají a mění se jen pro kontakty a leady.
- Nový odběratel `privacy.erasure_lock_released`: smaže zámky žádosti. Při `completed` smaže odložené dvojice žádosti a jejich počet zapíše do výsledků. Při `rejected` a `withdrawn` pro každou odloženou dvojici znovu vyhodnotí shodu podle aktuálního stavu (sloučený nebo anonymizovaný záznam přeskočí), při shodě uloží kandidáta s aktuálním snímkem jako detekce a počet zapíše do výsledků. Obsluha je idempotentní podle id žádosti.
- Obsluha výmazu ve fázi 1 (`:153-171`) navíc idempotentně zapíše zámky záznamů ze `scope.records`. Tím se uzavře souběh, kdy odběratel zámku zatím neproběhl, například čeká ve stavu failed.
- Synchronní `leadDuplicates` při založení leadu vrací jen id kandidátů a příchozí údaje neukládá (ADR-83), proto se nemění.
- Odložená data jsou jen id, takže obsluha výmazu je anonymizovat nemusí. Po dokončení výmazu zmizí s uvolněním.

### 2.5 Kroky

**B9-K1 Audit jako fáze výmazu**
- `apps/api/src/modules/audit/index.ts:28-34`: `personalData`, `erasurePhase` 4, obsluha `erase`.
- `apps/api/src/modules/core/index.ts:8-10`: fáze 5 a komentář. `apps/api/src/modules/leads/index.ts:186`: fáze 5.
- `apps/api/src/modules/core/erasure.ts:21`, `apps/api/src/modules/leads/erasure.ts:20`: odebrat `clearAuditReasons`.
- Testy:
  - `apps/api/test/privacy.test.ts:63-69` zůstává a přidá se ověření, že audit má obsluhu výmazu a fázi nižší než `core` a `leads` a vyšší nebo rovnou fázi `deals` a `processes`.
  - Nový integrační test: auditní záznam s důvodem u kontaktu i leadu subjektu. V okamžiku, kdy soukromí publikuje `privacy.erasure_phase_started` pro fázi `core` a `leads`, jsou důvody už prázdné a `privacy.module_runs` má pro `audit` stav completed s počtem. Před opravou selže, protože audit v plánu není.
  - Test `:136` (fáze v pořadí) projde beze změny, protože fáze čte z registru (`:158`, `:178`).
  - Ověřit nebo doplnit test podle T25: výmaz smaže důvody i u obchodů a podprocesů zasažených výmazem (ADR-128).
- Nasazení: plán fází je uložený u schválených žádostí. Žádost ve stavu approved, processing nebo failed schválená před nasazením má `core` a `leads` uložené ve fázi 4 a audit v plánu nemá. Fáze 4 by nikdo nedokončil, žádost by po lhůtě přešla do failed a opakování by se zacyklilo na uložených řádcích. Před nasazením do každého prostředí proto musí být počet žádostí v těchto stavech nula (dokončit, nebo stáhnout podle ADR-89). Produkční data zatím nejsou (ADR-140), týká se to dev a staging. Krok nasazení se zapíše do popisu PR.
- Dokumentace: `docs/architektura/registr-modulu.md` kapitola 3 a N8. Věta v `docs/events/README.md:30` se ověří v rámci B10.

**B9-K2 Deduplikace při zámku výmazu**
- `apps/api/migrations/dedupe/0002_...sql`: tři tabulky z 2.4, jen aditivní. `apps/api/src/platform/db.ts`: typy tabulek.
- `apps/api/src/modules/dedupe/index.ts`: odběratelé zámku a uvolnění v `eventHandlers` (`:173`), úprava detekce (`:106-123`), zápis zámků v obsluze výmazu (`:153-171`).
- Testy v `apps/api/test/dedupe.test.ts` nebo `privacy.test.ts`:
  1. Během zámku vznikne kontakt se stejným e-mailem jako zamčený kontakt. Kandidát s příchozími údaji nevznikne, odložená dvojice ano. Před opravou selže.
  2. Po dokončeném výmazu odložená dvojice zmizí, výsledek žádosti nese počet zahozených a žádný kandidát neodkazuje na subjekt s příchozími údaji.
  3. Po zamítnutí a po stažení vznikne kandidát pro odloženou dvojici s aktuálním snímkem.
  4. Odběratel zámku neproběhl (simulace selhání handleru) a fáze 1 zámky přesto zapíše, detekce po fázi 1 dvojici odloží.
  5. Uvolnění zpracované dřív než zámek nezanechá zámek.
  6. Nový záznam zahrnutý do žádosti dřív, než proběhla jeho detekce, se odloží.
  7. Opakované doručení zámku i uvolnění nic nezdvojí.
- Dokumentace: `docs/data/datovy-model.md` (nové tabulky), `docs/architektura/registr-modulu.md` N7 a odběry modulu `dedupe` v kapitole 2.

### 2.6 Kritéria přijetí

- Audit je v registru modulem s osobními údaji, vlastní fází mezi fázemi obchodů a podprocesů a fází vlastníků subjektu a s obsluhou výmazu. Kontakty a leady důvody v auditu nemažou.
- Při zahájení fáze vlastníka subjektu nezůstane u kontaktu ani leadu subjektu neprázdný důvod v auditu.
- Během zámku nevznikne kandidát s příchozími údaji k zahrnutému záznamu. Po dokončení výmazu se odložené dvojice zahodí a zůstane jen jejich počet. Po zamítnutí nebo stažení se zpracují.
- Testy z 2.5 projdou a test 1 z K2 a integrační test z K1 by před opravou selhaly.
- Kritérium backlogu „v inboxu ani v idempotenci nezůstane po výmazu nic, co identifikuje subjekt“ patří B6, B9 ho neporuší, protože nové tabulky drží jen id.

### 2.7 Rizika

- Rozpracované žádosti při přečíslování fází, viz nasazení v K1.
- Pořadí doručení událostí zámku, uvolnění a detekce není zaručené. Zmírnění: zámky i z fáze 1, kontrola výsledku při zpracování zámku, idempotence podle id žádosti.
- Znovuvyhodnocení po zamítnutí čte aktuální stav, takže odložená shoda mezitím sloučeného záznamu nevznikne. To je záměr, ne chyba, a test 3 to má pokrýt.
- Konektory (M365, DocuSign) zatím nejsou. Až vzniknou (C2, C3), musí odkládat příchozí data stejným způsobem. B9 je neřeší.
- Mimo rozsah, k rozhodnutí vlastníka: zrušení vazby záznamů zapisuje do auditu volný důvod u typu `record_link` (`apps/api/src/modules/dedupe/index.ts:297`). Výmaz ho nemaže, protože nejde o typ `contact` ani `lead`. Zda vazba na subjekt patří do rozsahu výmazu, ADR neurčuje.

### 2.8 Odhad

| Krok | MD |
|---|---|
| K1 | 1 až 1,5 |
| K2 | 1,5 až 2,5 |
| Celkem | 2,5 až 4 |

Backlog uvádí 2 až 4 MD. Spodní hranice je o 0,5 MD vyšší kvůli testům souběhu v K2.

## 3. B11 Integrita pnpm v image a kontrola zranitelností v CI (ADR-60, O16)

### 3.1 Cíl

Odstranit instalaci pnpm bez ověření integrity a doplnit kontrolu zranitelností závislostí a image v CI (O16, T32 v threat modelu). Ochrana hlavní větve a ověření podpisu v clusteru jsou otevřený bod ADR-126 mimo tento úkol.

### 3.2 Současný stav

- pnpm se instaluje přes `npm install -g pnpm@12.23.0` bez ověření otisku: `Dockerfile:7`, `Dockerfile.web:8`, `.github/workflows/ci.yml:40` (job api) a `:58` (job e2e). Verze je na třech místech: `package.json:5` (`packageManager` bez otisku), `ci.yml:14` (`PNPM_VERSION`) a natvrdo v obou Dockerfile.
- Závislosti se instalují s `--frozen-lockfile` (`Dockerfile:10`, `Dockerfile.web:12`, `ci.yml:41`, `:59`) a lockfile nese integritu balíčků (`resolution: {integrity: ...}` v `pnpm-lock.yaml`). Integrita závislostí je tedy kryta, integrita samotného pnpm ne.
- Základní image jsou připnuté přes digest (`Dockerfile:3`, `Dockerfile.web:3-4`).
- CI (`.github/workflows/ci.yml`) nemá žádnou kontrolu zranitelností závislostí ani image. Job image (`:129-149`) image jen sestaví a ověří běh bez rootu.
- Release generuje SBOM (`.github/workflows/release.yml:80`, `:90`) a podepisuje image cosignem (`:91-95`), zranitelnosti nekontroluje.
- Cesty spouštějící release (`release.yml:11-23`) pokrývají `tools/**` a `package.json`. Úplnost proti příkazům COPY hlídá `deploy/check-release-paths.py`.
- Node 26 nemá corepack (CLAUDE.md), takže otisk v `packageManager` dnes nikdo neověřuje.

### 3.3 Návrh

Integrita pnpm:
- Jediný zdroj verze a otisku je `packageManager` v `package.json` ve tvaru verze s otiskem SHA-512 tarballu (`pnpm@<verze>+sha512.<hex>`), stejný tvar, jaký používá corepack.
- Nový skript `tools/ci/install-pnpm.sh` (POSIX sh, jen node a npm, aby běžel v image Node i v image Playwrightu): přečte verzi a otisk z `package.json`, stáhne tarball balíčku pnpm z registru, spočítá SHA-512, při neshodě nebo chybějícím otisku skončí chybou, ověří, že balíček nedeklaruje závislosti (jinak by je npm stáhl bez pinu), a nainstaluje pnpm globálně z ověřeného souboru bez spouštění skriptů balíčku.
- Otisk se získá z metadat registru pro danou verzi a ověří se nezávislým stažením a výpočtem. Hodnota se v tomto zadání neuvádí a musí ji v PR zkontrolovat druhá osoba. Před implementací ověřit, že verze 12.23.0 v registru existuje (CLAUDE.md, ověřit dostupnost před implementací).

Zranitelnosti:
- Závislosti: `pnpm audit` nad celým workspace včetně vývojových závislostí, protože nástroje buildu a závislosti webu skončí v image. Výjimka jen přes mechanismus výjimek pnpm (klíč `auditConfig`, název a umístění pro pnpm 12 ověřit) a každá výjimka má v PR odkaz na tiket a datum revize.
- Image: sken `crm-api:ci` a `crm-web:ci` v jobu image po sestavení. Skener běží jako kontejner připnutý přes digest stejně jako `KUSTOMIZE_IMAGE` (`ci.yml:15`). Výsledek do souhrnu jobu.
- Release: stejný sken image podle digestu po nahrání a před podpisem (`release.yml:91-95`), aby se nepodepsal image, který kontrolou neprošel. Je to nutné, dokud nejsou zapnuté povinné kontroly na hlavní větvi (ADR-126).
- Pravidelný běh: nový workflow `.github/workflows/security.yml` s plánovaným spuštěním a ručním spuštěním, který udělá `pnpm audit` nad hlavní větví a sken image podle digestů z `deploy/overlays/*/kustomization.yaml`, tedy toho, co je skutečně nasazené. Nové zranitelnosti v nezměněných závislostech se tak objeví i bez PR (threat model, doporučení 18).

Rozhodnutí vlastníka před B11-K2 (podle CLAUDE.md jako nový ADR upřesňující ADR-60, další volné číslo po ADR-144):
- volba skeneru image (žádný ADR ho neurčuje),
- práh, který zastaví build (například závažnost vysoká a kritická, a zda jen s dostupnou opravou, kvůli zranitelnostem základního image bez opravy),
- proces výjimek a kdo je schvaluje.

### 3.4 Kroky

**B11-K1 Ověřená instalace pnpm**
- `package.json:5`: otisk v `packageManager`.
- Nový `tools/ci/install-pnpm.sh` podle 3.3 a jeho test bez sítě: shoda otisku projde, neshoda selže, chybějící otisk selže, balíček se závislostmi selže. Test pracuje s malým tarballem vytvořeným v testu a běží v CI (job api nebo deploy).
- `Dockerfile:7-8`, `Dockerfile.web:8-9`: před instalací zkopírovat `package.json` a skript a místo `npm install -g` spustit skript. Pořadí vrstev upravit tak, aby `package.json` byl zkopírovaný před instalací pnpm.
- `.github/workflows/ci.yml:14`, `:40`, `:58`: odstranit `PNPM_VERSION`, instalace přes skript.
- `deploy/check-release-paths.py` projde, protože skript je pod `tools/**` (`release.yml:13`). Ověřit spuštěním.
- CLAUDE.md větu „pnpm se instaluje přes `npm install -g pnpm@12.23.0`“ upraví vlastník (stejně jako B13).
- Sloučitelnost: změna jen instalace nástroje, build a testy beze změny.

**B11-K2 Kontrola zranitelností**
- Předpoklad: rozhodnutí vlastníka z 3.3.
- `.github/workflows/ci.yml`: krok `pnpm audit` v jobu api po instalaci závislostí, sken obou image v jobu image (`:129-149`), proměnná s digestem skeneru vedle `KUSTOMIZE_IMAGE`.
- `.github/workflows/release.yml`: sken podle digestu mezi sestavením (`:71-90`) a podpisem (`:91-95`).
- Nový `.github/workflows/security.yml` podle 3.3.
- Testy: jednorázový ověřovací PR, který se nesloučí, přidá závislost ve verzi se známou zranitelností nad prahem a ukáže, že job api selže. Odkaz na běh se zapíše do popisu PR K2. Stejně se ověří sken image, například starším základním image.
- Sloučitelnost: pokud stávající závislosti nebo image práh nesplní, K2 se sloučí až s aktualizací nebo schválenou výjimkou ve stejném PR.

### 3.5 Kritéria přijetí

- Ani jeden image ani job CI neinstaluje pnpm bez ověření otisku SHA-512 z `package.json`. Změna otisku na nesprávnou hodnotu zastaví build image i CI.
- Verze pnpm je na jediném místě (`package.json`).
- CI selže na zranitelnosti závislosti nebo image nad schváleným prahem, ověřeno ověřovacím PR.
- Release nepodepíše image, který neprošel skenem.
- Plánovaný běh kontroluje nasazené digesty.

### 3.6 Rizika

- Falešně pozitivní nálezy a zranitelnosti základního image bez opravy zablokují PR. Zmírnění: práh a proces výjimek z rozhodnutí vlastníka.
- `pnpm audit` a databáze skeneru potřebují síť. Výpadek zdroje zastaví CI. Plánovaný běh to odhalí dřív než PR.
- Rozhraní `pnpm audit` a klíč výjimek v pnpm 12 nejsou ověřené. Ověřit před K2.
- Pokud balíček pnpm začne deklarovat závislosti, skript instalaci odmítne. To je záměr, řešením je pak pin i těchto závislostí, ne vypnutí kontroly.

### 3.7 Odhad

| Krok | MD |
|---|---|
| K1 | 0,5 až 1 |
| K2 | 0,5 až 1 |
| Celkem | 1 až 2 |

Odpovídá backlogu. Nezahrnuje čas na opravu nalezených zranitelností.

## 4. Rozhodnutí a ověření před začátkem

| Bod | Kdo | Před krokem |
|---|---|---|
| Programové rozhraní TypeScriptu 7.0.2 pro syntaktický parser, jinak alias `typescript@5.9.3` jen pro test | Dev A | B5-K1 |
| Žádná žádost o výmaz ve stavu approved, processing nebo failed v cílovém prostředí | Dev A s adminem prostředí | nasazení B9-K1 |
| Skener image, práh a proces výjimek jako nový ADR upřesňující ADR-60 | vlastník | B11-K2 |
| Existence pnpm 12.23.0 v registru a otisk tarballu zkontrolovaný druhou osobou | Dev A a revizor | B11-K1 |
| Úprava CLAUDE.md o instalaci pnpm | vlastník | po B11-K1 |
| Zda důvod zrušení vazby záznamů v auditu patří do výmazu | vlastník, případně právník k ADR-59 | mimo B9 |

## 5. Souhrn odhadů

| Úkol | Backlog MD | Toto zadání MD |
|---|---|---|
| B5 | 4 až 7 | 5,5 až 9 |
| B9 | 2 až 4 | 2,5 až 4 |
| B11 | 1 až 2 | 1 až 2 |
| Celkem | 7 až 13 | 9 až 15 |
