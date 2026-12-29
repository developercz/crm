# Plán vývoje: dohnat Salesforce tam, kde na tom záleží

Stav k 23. 12. 2026, doplněno 28. 12. 2026 o okruh Marketing (MK). Dokument je interní plán, ne dokumentace pro uživatele. Název Salesforce se tu používá jen jako měřítko srovnání (CLAUDE.md, ADR-71).

## 0. Výchozí bod a zásady

- Salesforce má tisíce vývojářů a dvacet let náskoku. Cílem není funkční shoda, ale to, aby 100 uživatelů a admin firmy nic podstatného nepostrádali.
- Pořadí určuje dopad na uživatele a admina, ne seznam funkcí výrobce.
- F1 a pilot mají přednost. Tento plán začíná po spuštění pilotu, kromě přípravy ADR a návrhů, které jdou souběžně.
- Každý okruh začíná ADR a zadáním. Kód až po schválení vlastníkem (CLAUDE.md).
- Kapacita: 3 vývojáři. Odhady jsou v člověkodnech (MD) pro lidský tým a obsahují testy a dokumentaci. Implementace se subagenty je rychlejší, ověření a rozhodnutí ne.
- Zásady platí dál: kontrakt má přednost, fail-closed oprávnění, rozsah dat podle ADR-104, žádné osobní údaje v událostech a logech, výmaz podle ADR-59.

## 1. Přehled okruhů a priorit

| Pořadí | Okruh | Proč | Odhad MD | Kdy |
|---|---|---|---|---|
| 1 | Reporty a dashboardy (R) | Bez nich vedení CRM nepoužívá. Nejčastější důvod návratu ke starému nástroji. | 45 až 70 | F2, hned po pilotu |
| 2 | Vlastní pole, rozložení a validace (P) | Admin musí přidat pole bez vývojáře. | 50 až 80 | F2 |
| 3 | Správa konfigurace a sandboxy (K) | Bez verzování a přenosu konfigurace je bod 2 nebezpečný. | 20 až 35 | F2, souběžně s P |
| 4 | Dokončení integrací (I) | Konektory C2 až C4 jsou součást F1, zbytek F2 a F3. | podle plánu F1 až F3, navíc 15 až 25 | F1 až F3 |
| 5, další okruhy o jedno níž (rozhodnuto 29. 12. 2026) | Marketing (MK), samostatná aplikace | Firma nemá marketingový nástroj a vlastník rozhodl vyvinout vlastní, prodejný zvlášť (ADR-221). Stojí na hotovém veřejném API a webhookách (I1, I2) a nahrazuje A6, proto před automatizací. Pořadí schválil vlastník 29. 12. 2026. | 124 až 191 (z toho 10 až 16 změny CRM), provoz pro prodej dalších 20 až 35 | F2 po pilotu, `docs/plan/plan-marketing.md` |
| 5 | Automatizace (A) | Opakované úkony a upozornění bez vývojáře, přidělování leadů, playbooky fází, sekvence a obohacení z registrů. | 50 až 85 | pravidla s vlastními poli v F2, zbytek F3 |
| 6 | Mobilní aplikace (M) | Obchodníci v terénu. | 35 až 90 podle varianty | F3 |
| 7 | AI asistent a predikce (AI) | Shrnutí a doporučení. Predikce až s daty z provozu. | 25 až 45 | F3, predikce po 6 až 12 měsících dat |
| 8 | Mezinárodní využití (G) | Dceřiné firmy a zákazníci v dalších zemích, přepočet měn pro reporty, lhůty podle pracovních dnů země. | 50 až 80 | ADR k více subjektům hned, kurzy a kalendáře s reporty v F2, zbytek podle expanze |
| 9 | Provoz a certifikace (O) | Důvěra zákazníků a NIS2. Hlavně organizační práce, ne kód. | 20 až 40 MD týmu a externí audit | průběžně, certifikace po roce provozu |

Celkem zhruba 310 až 550 MD nad rámec F1 až F3 bez okruhu MK. S okruhem MK (návrh 28. 12. 2026) 430 až 740 MD, A se zmenší o A6 (8 až 12 MD). Při třech vývojářích a běžné údržbě je to 11 až 19 měsíců. Okruh G se dá rozdělit: G0, G2 a G3 (10 až 19 MD) patří k reportům v F2, G1 až podle skutečné expanze.

## 2. Reporty a dashboardy (R)

**Cíl:** uživatel si sám sestaví report nad firmami, kontakty, leady, obchody, aktivitami a úkoly, zobrazí graf, uloží ho, sdílí a složí z reportů dashboard. Data vždy jen v jeho rozsahu dat.

**Návrh:**
- Sémantická vrstva: katalog reportovatelných entit, polí, vazeb a agregací v kontraktu (rozšíření `x-report-catalog`), ne volné SQL. Pole s osobními údaji nese příznak a respektuje oprávnění a výmaz.
- Definice reportu jako data: entita, sloupce, filtry, seskupení (až dvě úrovně), agregace (počet, součet, průměr, min, max), řazení, období. Uložené jako záznam s vlastníkem a viditelností jako uložené pohledy (ADR-71, ADR-85).
- Vyhodnocení: překlad definice do dotazu Kysely s povinným filtrem rozsahu dat (ADR-104) a stropem řádků a času. Pro těžké reporty čtecí replika Postgresu. Materializované agregace jen pro forecast (ADR-32).
- Grafy: sloupcový, čárový, koláč, tabulka s mezisoučty, číslo s trendem. Knihovna grafů musí projít CSP bez inline stylů (ADR-157) a přístupností.
- Dashboard: mřížka komponent nad uloženými reporty, filtr dashboardu (období, tým, vlastník), obnova na vyžádání.
- Export do CSV a XLSX s auditem a kvótou (ADR-163).
- Forecast a pět reportů z F2 se postaví na stejné vrstvě, ne zvlášť.

**ADR:** sémantická vrstva místo volného SQL, čtecí replika, strop dotazu, export s auditem.

**Úkoly:** R1 katalog a kontrakt (8 až 12, hotovo), R2 vyhodnocení s rozsahem dat a výkonem (12 až 18, hotovo), R3 UI tvorby reportu a filtr přes odkaz (10 až 15, hotovo), R4 grafy a dashboardy (10 až 15, hotovo), R5 export a sdílení (5 až 10, hotovo), R6 plánované rozesílání e-mailem (3 až 6, další krok).

**Riziko:** únik dat přes agregace mimo rozsah. Proto rozsah dat platí už v dotazu, ne až ve výsledku, a test hlídá každou entitu.

**R1 a R2 hotovo (25. 12. 2026, ADR-183 až ADR-186 schválené vlastníkem 26. 12. 2026, kontrakt v1.43):** katalog reportovatelných entit (firmy, kontakty, leady, obchody, aktivity, úkoly) s poli, typy, odkazy, agregacemi, obdobími a operátory v rozšíření `x-report-catalog` a za běhu v `GET /v1/reports/catalog` zúženém podle oprávnění a zapnutých modulů. Zdroje entit a popisky dodávají moduly, které data vlastní, a modul `reports` (první rozšíření podle ADR-38) žádné cizí schéma nečte. Uložené reporty `/v1/reports` s viditelností private, team a company, If-Match a archivací, oprávnění `crm:reports:read`, `crm:reports:write` a `crm:reports:share` bez citlivých. Spuštění uloženého reportu s dodatečnými filtry dashboardu a náhled neuložené definice: dotaz Kysely s filtrem rozsahu dat ve WHERE, výjimka řešitele se nepropisuje, strop řádků a času v politikách `report_max_rows` a `report_statement_timeout_ms`, transakce jen pro čtení s repeatable read, kvóta 5 tokenů, audit `report.run` bez hodnot. Peněžní agregace v měně subjektů nebo `group_currency` s přepočtem každé částky kurzem ČNB k datu přepočtu přes volitelný port platformy, který implementuje `fx`. Čtecí replika zapnutelná proměnnou `REPORTS_DATABASE_URL` a komponentou `deploy/components/reports-replica`, bez ní samostatný pool primární databáze. Měření na 100 000 obchodech a 1 000 000 aktivit (`docs/data/vykon-reportu.md`): nejhorší report 0,62 s, indexy nejsou potřeba. Ukázka webu má katalog, uložené reporty a vyhodnocení v `apps/web/test/fakeReports.ts`, typy reportů jsou v `apps/web/src/api/types.ts`. Zbývalo R3, R4 (grafy a dashboardy, filtr dashboardu přes filtry spuštění) a R5 (export s auditem a denním stropem, sdílení), forecast a pět reportů F2 na stejné vrstvě a podpora migrací CREATE INDEX CONCURRENTLY mimo transakci, až měření z provozu index vyžádá.

**R3 hotovo (26. 12. 2026, ADR-187 a ADR-188 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.44):** filtr přes odkaz na jednu úroveň (kontakt a obchod na firmu, obchod na hlavní kontakt, aktivita na obchod, lead, kontakt a firmu, úkol na obchod, lead a firmu) jako `ref_field` ve filtru a `filter_through` v katalogu. Podmínka je poddotaz nad zdrojem modulu, který odkazovanou entitu vlastní, vždy s jejím rozsahem dat, takže filtr nic neprozradí o záznamech mimo rozsah, osobní údaj přes odkaz jen jako prázdný nebo vyplněný. Měření: filtr přes odkaz nad 100 000 obchody a 1 000 000 aktivit nejvýš 0,46 s (`docs/data/vykon-reportu.md`), indexy nepřibyly. Web má oblast Reporty: seznam s pohledy Všechny, Moje, Týmu a Firmy, editor s entitou, podobou, sloupci, dvěma úrovněmi seskupení, výpočty, filtry včetně filtru přes odkaz, obdobím, řazením, limitem a měnou, náhled jako tabulka se souhrny a mezisoučty, uložení s viditelností podle oprávnění a If-Match, uložený report spuštěný s rozsahem přihlášeného, archivace. Výsledek ukazuje přepočet a předběžný kurz, strop řádků, skryté a anonymizované hodnoty, chyby 422 report-timeout, 409, 429 a 503. Lišta výsledku má místo pro graf (R4) a export (R5). Ukázka `apps/web/test/fakeReports.ts` podle v1.44 s filtrem přes odkaz a rozsahem dat (firma kolegy s obchodem Jany), obrazovky v `docs/ux/obrazovky.md` oddíl 2.20, ruční scénáře v `docs/plan/testovaci-scenare-ui.md` oddíl 21. Zbývá R4 (grafy a dashboardy, výběr konkrétního záznamu ve filtru přes hledání) a R5.

**R4 hotovo (26. 12. 2026, ADR-189 až ADR-192 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.45):** zobrazení jako součást uložené definice (`display`: tabulka, sloupcový i skládaný, čárový v čase, koláč, prstenec, číslo s trendem proti předchozímu období spočtené v API), starší definice bez něj zůstávají tabulkou. Společná SVG komponenta grafu bez knihovny a bez atributu style pro reporty, nástěnky i obrazovku kurzů: obrázek s názvem a popisem, přepínač Graf a Tabulka, barvy s kontrastem 3 : 1, vzory a značky, procházení šipkami, formátování přes `useI18n`. Koláč nad osm skupin a víc než osm řad web srozumitelně odmítne a nabídne tabulku. Nástěnky jako záznam modulu `reports` (`/v1/dashboards`) se stejnou viditelností a oprávněními jako reporty, If-Match a archivací, mřížkou 12 sloupců nad uloženými reporty, které uvidí každý čtenář, a filtrem nástěnky (období, tým, vlastník, subjekt, záznam) podle nového `dashboard_filters` v katalogu. Každý díl se vyhodnocuje zvlášť s oprávněními a rozsahem dat čtenáře za 5 tokenů, nedostupný report je stav dílu, počet dílů omezuje politika `dashboard_max_components`. Souběh vyhodnocení v podu omezuje brána podle `REPORTS_POOL_MAX` před transakcí operace (nové přijetí operace v registru modulů), web spouští dva díly naráz. Výběr konkrétní firmy, kontaktu, leadu a obchodu ve filtru hledáním, definice nese jen id a popisky vrací `GET /v1/reports/ref-labels` v rozsahu dat. Měření nástěnky se šesti díly nad 100 000 obchody a 1 000 000 aktivit nejvýš 1,1 s (`docs/data/vykon-reportu.md`), indexy nepřibyly. Vzorové firemní reporty a nástěnka Přehled obchodu v ukázce a v seedu lokálního prostředí, obrazovky v `docs/ux/obrazovky.md` oddíl 2.21, ruční scénáře v `docs/plan/testovaci-scenare-ui.md` oddíl 22. Zbývá R5 (export s auditem a denním stropem, sdílení), forecast a pět reportů F2 na stejné vrstvě.

**R5 hotovo (26. 12. 2026, ADR-193 až ADR-195 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.46):** export uloženého reportu do CSV a XLSX synchronně v odpovědi (`POST /v1/reports/{id}/export`), s oprávněními a rozsahem dat exportujícího, bez uložení souboru v CRM. Oprávnění `crm:reports:export` a citlivé `crm:reports:export_personal` pro sloupce s osobními údaji a odkazy na kontakt nebo lead. Strop řádků v politice `report_export_max_rows` (výchozí 50 000) vrací 422 místo zkráceného souboru, denní strop `report_export_daily_limit_per_user` v denních čítačích, 5 tokenů kvóty, jeden export naráz v podu, audit `report.exported` s formátem a počtem řádků bez hodnot. CSV strojově čitelné s ochranou proti vzorcům, XLSX s typovanými buňkami a formátem podle jazyka, zápis vlastním modulem bez knihovny. Sdílení odkazem v CRM podle viditelnosti a rozsahu příjemce, kopie reportu jako vlastního, vlastník `owner_id` a předání vlastnictví reportu a nástěnky s auditem, záznamy zakázaného uživatele najde a předá správce v pohledu neaktivních vlastníků, firemní a týmové fungují dál. Pevné období od a do ve filtru nástěnky i v editoru reportu. Měření exportu 50 000 řádků: XLSX 1,5 s, CSV 0,8 s (`docs/data/vykon-reportu.md`). CI ověřuje manifesty bez sítě nad schématy připnutými v `deploy/schemas` (`docs/provoz/schemata-kubernetes.md`). Zbývá R6 plánované rozesílání reportu a nástěnky e-mailem (potřebuje odesílání e-mailu z CRM a asynchronní export s uloženým souborem, samostatný ADR), forecast a pět reportů F2 na stejné vrstvě.

## 3. Vlastní pole, rozložení a validace (P)

**Cíl:** admin přidá pole k firmě, kontaktu, leadu nebo obchodu, nastaví jeho typ, povinnost, výchozí hodnotu, číselník, překlady a umístění na stránce. Přidá validační pravidlo. Vše bez nasazení.

**Návrh:**
- Metadata polí v modulu settings: klíč, typ (text, číslo, částka s měnou, datum, ano a ne, číselník, vícenásobný číselník, odkaz na uživatele nebo záznam), povinnost, výchozí hodnota, překlady (_translations, ADR-96), příznak osobního údaje.
- Uložení hodnot v JSONB sloupci `custom` u entity s validací podle metadat v API. Indexy pro filtrování a reporty jako výrazové indexy nad často filtrovanými poli, zakládané migrací na vyžádání admina úlohou plánovače (aditivní, CONCURRENTLY).
- Kontrakt: entity dostanou objekt `custom` s dynamickým schématem. Nová operace vrací aktuální schéma vlastních polí a web podle něj generuje formuláře a sloupce. Tím zůstává pravidlo, že implementace se řídí kontraktem, ale proměnná část je popsaná metadaty. Potřebuje ADR, protože mění ADR-94 a zásadu pevného kontraktu.
- Validační pravidla: deklarativní výrazy v bezpečném jazyce bez vedlejších účinků (například CEL nebo vlastní podmnožina), vyhodnocení v API při zápisu, text chyby přes msg() a překlady.
- Rozložení stránky: sekce a pořadí polí podle role, povinná pole na rozložení. Jen ovládání, oprávnění k poli zůstávají v API.
- Výmaz: pole s příznakem osobního údaje anonymizuje modul vlastníka entity (ADR-67, ADR-107).
- Vlastní objekty (nové entity) až v druhé vlně. Znamenají vlastní oprávnění, rozsah dat, vazby, výmaz a reporty. Odhad dalších 40 až 60 MD.

**ADR:** dynamická část kontraktu, JSONB s validací, jazyk validačních pravidel, výrazové indexy na vyžádání, osobní údaje ve vlastních polích.

**Úkoly:** P1 metadata a API (12 až 18), P2 kontrakt a generování formulářů ve webu (10 až 15), P3 validační pravidla (8 až 12), P4 rozložení stránek (8 až 12), P5 indexy, reporty a import vlastních polí (8 až 15), P6 výmaz a audit (4 až 8).

**P1 a P2 hotovo (26. 12. 2026, ADR-196 až ADR-199 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.47):** metadata polí v `platform.custom_fields` se správou v nastavení (`/v1/settings/custom-fields`, oprávnění `crm:settings:fields`), jedenáct typů včetně částky, vícenásobného číselníku a odkazů na uživatele a záznam, stabilní klíč, změna typu jen z textu na dlouhý text, povinnost, výchozí hodnoty, překlady, příznak osobního údaje, archivace bez zpětného účinku a politiky stropů. Dynamická část kontraktu (`CustomValues`, `CustomValuesInput`, rozšíření `x-custom-fields`, schéma pro klienty v `/v1/custom-fields/schemas/{entity}`) s ověřením hodnot v transakci zápisu a pojistkou, že každá operace hodnoty ověřila. Odkazy v rozsahu dat s popisky jako ADR-192. Výmaz vyprázdní vlastní pole kontaktu a leadu a u obchodů odebere osobní hodnoty, hodnoty nejsou v událostech, auditu ani logu. Web: nastavení Vlastní pole, sekce Další údaje ve formulářích a detailu firmy, kontaktu, leadu a obchodu, ukázka s Oborem a Datem narození. Z P5 předem: vlastní pole typů text, číslo, datum, okamžik, ano a ne, číselník, uživatel a odkaz v katalogu reportů včetně filtru obchodů firem z oboru přes odkaz. Zbývá z P5 výrazové indexy, částka, vícenásobný číselník a dlouhý text v reportech a mapování importu, P3, P4 a P6 (sloučení hodnot při deduplikaci, audit hodnot) beze změny.

**P3 a P4 hotovo (26. 12. 2026, ADR-200 až ADR-203 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.48):** validační pravidla jako strom JSON vlastního jazyka podmínek (sdílený balíček `@crm/conditions` pro API, web a budoucí automatizaci okruhu A) se statickou kontrolou proti standardním polím z `x-record-fields` a vlastním polím, stropy uzlů a aktivních pravidel v politikách, vyhodnocení v transakci uživatelského zápisu (založení, úprava, změna stavu leadu včetně konverze a fáze obchodu) s chybou 422 u pole a textem pravidla v jazyce uživatele, pojistka `x-validation-rules`. Pravidla nepůsobí zpětně a nevyhodnocují se při importu, výmazu, sloučení, konektorech a u záznamů založených konverzí. Okamžitá zpětná vazba ve formulářích stejným kódem. Rozložení detailu a formulářů firmy, kontaktu, leadu a obchodu se sekcemi, pořadím, šířkou, povinností jen v UI, přiřazením rolím s prioritou a výchozím rozložením, editor s přetažením i klávesnicí a náhledem. Rozložení není ochrana dat. Mapování vlastních polí leadu na novou firmu, kontakt a obchod při konverzi s kontrolou typů, nepřijatá hodnota se vynechá a vrátí v odpovědi. Měření dopadu 20 pravidel na zápis obchodu v `docs/data/vykon-reportu.md`. Zbývá P5 (výrazové indexy, mapování importu) a P6 beze změny. Navazuje A1: pravidla automatizace použijí `@crm/conditions` a pole z `x-record-fields`.

**P5 a P6 hotovo (27. 12. 2026, ADR-204 až ADR-210 navržené implementátorem a čekající na schválení vlastníkem, kontrakt v1.49):** mapování vlastností zdroje importu (HubSpot, Salesforce, rozhraní adaptéru pro další zdroje) na vlastní pole firem, kontaktů, leadů a obchodů s převodem typů, mapou hodnot číselníku a ověřením stejnou funkcí jako zápis z API. Nepřijatá hodnota je varování u pole a záznam se převede bez ní, výchozí hodnoty import nedoplňuje, leady HubSpotu mají vlastnosti kontaktů. Zkušební běh ukáže přehled porušení aktivních validačních pravidel jen s počty. Editor validačních pravidel vybírá firmu, kontakt, lead a obchod hledáním v rozsahu dat a fázi, pipeline a subjekt ze seznamu, ukládá jen id a nedostupný záznam označí. Indexy na vlastní pole podle měření nezakládá, index za běhu zamítnut, budoucí index migrací s CREATE INDEX CONCURRENTLY podle ADR-210. Reporty nesou částku s vlastní měnou s přepočtem po řádcích, dlouhý text a vícenásobný číselník (typ multi_enum). Sloučení duplicit doplní přeživšímu chybějící vlastní pole nebo převezme hodnoty podle volby v dialogu sloučení, výmaz sloučeného záznamu zůstává konzistentní (ADR-83). Historie změn hodnot vlastních polí v samostatné tabulce platformy s oprávněním, rozsahem dat, skrytými hodnotami osobních údajů bez citlivého oprávnění, anonymizací při výmazu a uchováním v politice. Měření indexů a dopadu historie v `docs/data/vykon-reportu.md`. Okruh P bez vlastních objektů (druhá vlna) je hotový.

## 4. Správa konfigurace a sandboxy (K)

**Cíl:** konfigurace (pipeline, definice podprocesů, pravidla slev, politiky, oprávnění rolí, vlastní pole, rozložení, validační pravidla, automatizace, reporty firmy) jde exportovat, porovnat, verzovat a přenést z testu do produkce. Sandbox je kopie produkce s anonymizovanými daty.

**Návrh:**
- Balíček konfigurace jako soubor (JSON) se schématem a verzí, export a import přes API s náhledem rozdílu a suchým během. Import respektuje schválení druhou osobou u citlivých oprávnění (ADR-78) a jde do auditu.
- Verze konfigurace v CRM: každá změna konfigurace vytvoří verzi s autorem a důvodem, porovnání a návrat k verzi.
- Volitelně balíček v gitu firmy a přenos přes CI, ale ne povinně.
- Sandbox: nové prostředí z obnovené zálohy produkce, na které proběhne anonymizace všech subjektů stejným kódem jako výmaz (ADR-59), a teprve pak se zpřístupní. Ověřuje se, že v sandboxu nezůstal osobní údaj (kontrola vzorkem a deníkem).
- Role se dál přiřazují v Keycloaku přes Terraform (ADR-90). Oprávnění rolí a jejich historie se doplní o přehledovou obrazovku a porovnání.

**ADR:** formát balíčku, verzování, anonymizovaný sandbox.

**Úkoly:** K1 export, import a rozdíl (8 až 12), K2 verze a návrat (5 až 8), K3 sandbox s anonymizací (7 až 15).

**Stav 27. 12. 2026 (větev feat/konfigurace-k1-k2):**
- K1 hotovo podle ADR-211 a ADR-212 (kontrakt v1.50): balíček se schématem a stabilními klíči, náhled rozdílů se zkušebním zápisem, konflikty, aplikace v jedné transakci, schválení druhou osobou u citlivých oprávnění a podle politiky, historie s uchováním, balíčky v gitu kontrolované v CI, oddíl Konfigurace ve webu. Postup v `docs/provoz/konfigurace.md`.
- Sandbox (zadání K2, v tabulce úkol K3) podle ADR-213: nástroj anonymizace kopie databáze s klasifikací sloupců v registru modulů a ověřením hotový a otestovaný, overlay, job obnovy a realm jen navržené v `docs/provoz/sandbox.md`, čekají na infrastrukturu a stanovisko právníka.
- Verze konfigurace v CRM s návratem (původní K2) zůstává otevřená. Balíček s historií importů a otisky je jejím základem.

## 5. Dokončení integrací (I)

**Cíl:** integrace, které firma skutečně používá, plus otevřené rozhraní pro ostatní.

**Návrh:**
- F1: C2 M365, C3 DocuSign, C4 ERP, C5 UI. Blokuje je přístup zvenku, ne kapacita (plán do pilotu).
- F2: Google Workspace, Shoptet, forecast. F3: telefonie, kalendář, BI export, zbytek ERP.
- Náhrada AppExchange: veřejné API pro třetí strany (OAuth klienti v Keycloaku s omezenými oprávněními, pool bulk v kvótách), odchozí webhooky s podpisem, opakováním a dead letter (ADR-135), dokumentace pro vývojáře a sandbox. Na to se napojí Make, Zapier, n8n a vlastní skripty firmy bez práce týmu.
- ~~Marketing: nepsat vlastní. Napojení na existující nástroj (například Ecomail, Mailchimp, HubSpot Marketing) přes API a webhooky, se souhlasy a výmazem.~~ **Nahrazeno 28. 12. 2026** rozhodnutím vlastníka vyvinout vlastní marketingový nástroj jako samostatnou aplikaci (ADR-221, návrh v `docs/plan/plan-marketing.md`).

**ADR:** veřejné API a OAuth klienti třetích stran, odchozí webhooky, strategie marketingu.

**Úkoly navíc k F1 až F3:** I1 OAuth klienti a dokumentace (5 až 8), I2 odchozí webhooky (6 až 10), ~~I3 první marketingová integrace (4 až 7)~~, nahrazeno okruhem MK podle ADR-221 a `docs/plan/plan-marketing.md`.

**I1 a I2 hotovo (28. 12. 2026, ADR-214 až ADR-219 čekají na schválení vlastníkem, kontrakt v1.51):** integrační klient je důvěrný klient Keycloaku s grantem client credentials založený přes Terraform a záznam v registru CRM (modul `integrations`) s necitlivými oprávněními operací pro integrace, rozsahem dat vůči vlastníkovi, právním subjektem, stavem a kvótami pod `/v1/settings/integration-clients` s citlivým `crm:integrations:manage`. Klient smí jen operace s `x-integration-access`, neznámý klient vrací 401, pozastavený 403, obojí s auditem, audit a události nesou aktéra client. Vlastní bucket v poolu bulk s hlavičkami RateLimit-Policy a RateLimit, denní strop požadavků a přehled spotřeby. Veřejná část kontraktu `docs/integrace/crm-public-api.yaml` z `tools/ci/public-contract.py` s kontrolou v CI a průvodce `docs/integrace`. Odchozí webhooky (modul `webhooks`): odběry klienta s allowlistem domén a ochranou proti SSRF i po překladu DNS a bez přesměrování, doručení z outboxu přes bránu odchozích volání s podpisem Standard Webhooks, tajemstvím šifrovaným klíčem ze správce klíčů a zobrazeným jednou, rotací se dvěma podpisy, exponenciálním odstupem, dead letter s replay-cli, automatickým pozastavením s upozorněním, historií doručení, ručním opakováním a pingem. Tenká událost s ověřením oprávnění a rozsahu klienta při každém doručení. Web: oddíl nastavení Integrace. Provoz: `docs/provoz/integrace.md`, komponenta `deploy/components/webhooks`, alerty `CrmWebhookDeadLetter` a `CrmWebhookSubscriptionSuspended`. Číselníky důvodů pro integrace (ADR-220, kontrakt v1.52): GET /v1/reason-codes mimo nastavení s x-integration-access, takže klient diskvalifikuje lead a uzavře obchod jako prohraný s kódem důvodu. Zbývá: rozhodnutí vlastníka v ADR-215 bod 2 o konverzi leadu, pozastavení, položkách obchodu k zápisu, přílohách a podprocesech a v ADR-219 bod 3, I3 marketingová integrace (nahrazeno okruhem MK, ADR-221, rozhodnutí o události výmazu z ADR-219 bod 3 navrhuje ADR-225), allowlist podle FQDN v síti clusteru.

## 6. Automatizace (A)

**Cíl:** admin nastaví pravidlo „když nastane událost a platí podmínka, proveď akci“ bez vývojáře. Například upozornit, založit úkol, změnit pole, poslat webhook.

**Návrh:**
- Pravidla nad existujícími událostmi z katalogu (ADR-36), ne nad zápisy do databáze. Podmínky stejným jazykem jako validační pravidla (bod 3). Akce z uzavřeného seznamu s oprávněním a auditem.
- Běh v relay s idempotencí, dead letter a kill switchem (ADR-135, ADR-137). Ochrana proti zacyklení (pravidlo nesmí spustit samo sebe) a limit kroků.
- Žádný BPMN ani obecný workflow engine (ADR-54). Procesy obchodu zůstávají v modulu processes.
- Časovače: „3 dny bez aktivity“ přes plánovač.

- Přidělování leadů: pravidla podle teritoria, země, jazyka a zdroje, střídání mezi obchodníky nebo podle vytížení, v nastavení. Navazuje na lhůtu první reakce (ADR-105) a stav uživatele (ADR-138), nedostupného přeskočí.
- Playbooky fází: vstup obchodu do fáze založí úkoly a připomínky podle šablony fáze, například follow-up 3 dny po Nabídce. Je to předkonfigurované pravidlo nad událostí přechodu fáze, ne nový mechanismus.
- ~~Sekvence kroků: řada e-mailů a úkolů pro lead nebo kontakt s automatickým zastavením, když kontakt odpoví nebo se změní stav. Potřebuje konektor M365 (C2), souhlasy a výmaz (ADR-59).~~ **Nahrazeno 28. 12. 2026** jedním enginem řad v Marketingu (ADR-228 schválený 29. 12. 2026, `docs/plan/plan-marketing.md` oddíl 13). Automatizace CRM zůstává u pravidel událost, podmínka a akce.
- Obohacení firem z veřejných registrů (ARES, VIES) při založení firmy. IČO po vytvoření spravuje ERP (ADR-55), obohacení proto plní jen pole, která ERP nevlastní, a ukáže návrh k potvrzení.
- Pravidla vznikají souběžně s vlastními poli (bod 3), protože sdílejí jazyk podmínek. Proto začátek už v F2.

**ADR:** model pravidel, seznam akcí, ochrana proti cyklům, vztah k ADR-54, přidělování leadů, sekvence a souhlasy, obohacení z registrů a vztah k ADR-55.

**Úkoly:** A1 model a vyhodnocení (12 až 18), A2 akce a časovače (10 až 18), A3 UI a historie běhů (8 až 14), A4 přidělování leadů (5 až 8), A5 playbooky fází (4 až 6), ~~A6 sekvence po C2 (8 až 12)~~ (nahrazeno řadami Marketingu podle ADR-228, schváleno 29. 12. 2026), A7 obohacení z registrů (4 až 7).

## 7. Mobilní aplikace (M)

**Cíl:** obchodník v terénu vidí své záznamy, zapíše schůzku, poznámku, hlasovou poznámku, úkol a fotku i bez signálu.

**Varianty:**
- **M-a PWA:** stejný web, responzivní, instalovatelný, s offline čtením posledních záznamů a frontou zápisů. 35 až 50 MD. Omezení na iOS (úložiště, pozadí, notifikace).
- **M-b React Native s offline-first synchronizací:** lokální databáze v zařízení, synchronizace změn s konflikty podle verzí (ETag, If-Match už API má), push notifikace. 60 až 90 MD a údržba dvou klientů.
- Doporučení: nejdřív M-a. M-b, až pilot ukáže, že offline v terénu je skutečná potřeba.

**Klíčové věci v obou:** synchronizace jen v rozsahu dat uživatele, šifrované lokální úložiště, vymazání lokálních dat při odhlášení a zakázání uživatele (ADR-138), výmaz se musí propsat i do zařízení, konflikty řešené verzí záznamu, kvóty (ADR-163).

**ADR:** varianta, offline data a jejich výmaz, správa zařízení.

## 8. AI asistent a predikce (AI)

**Cíl:** shrnutí záznamu a časové osy, návrh odpovědi na e-mail, návrh dalšího kroku. Predikce pravděpodobnosti výhry až nad vlastními daty.

**Rozhodnutí vlastníka 22. 12. 2026:** lokální model provozovaný ve vlastní infrastruktuře, žádná data k cizímu dodavateli.

**Návrh:**
- Model s otevřenými váhami a licencí pro komerční použití, provozovaný serverem s rozhraním kompatibilním s OpenAI API (například vLLM na GPU, pro menší zátěž llama.cpp). Volba modelu podle vlastní sady testů v češtině nad daty CRM (shrnutí, návrh odpovědi, extrakce), ne podle obecných žebříčků.
- Nasazení jako samostatná služba v clusteru na uzlu s GPU, mimo pody API, s NetworkPolicy jen z API a bez přístupu do internetu. Váhy modelu jako artefakt připnutý otiskem stejně jako image (ADR-166).
- Volání modelu jen přes platformní bránu odchozích volání s kvótou (ADR-163), audit volání bez obsahu, vypínač firmy a funkce (ADR-137). Do modelu jde jen to, co uživatel smí vidět. Model nic nezapisuje, návrhy potvrzuje člověk.
- Žádné ukládání promptů ani odpovědí mimo výsledek, který uživatel uloží. Výmaz (ADR-59) se tak modelu netýká.
- Přepis hlasových poznámek (ADR-169) lokálním modelem pro řeč stejnou cestou, po rozhodnutí vlastníka.
- Roztřídění příchozích e-mailů k obchodům a návrh překladu nového textu UI pro držitele crm:i18n:translate (ADR-108). Vždy jako návrh, který člověk potvrdí.
- Predikce pravděpodobnosti výhry není úloha pro jazykový model. Je to klasický model nad historií obchodů (ADR-32, ADR-40), běží bez GPU a smysl má po 6 až 12 měsících dat.

**Co z toho je opravdu práce:** samotné spuštění modelu je jednoduché. Čas stojí výběr modelu a sada testů kvality v češtině, kapacita GPU pro 100 uživatelů a latence, provoz uzlu s GPU (ovladače, aktualizace, monitoring) a obrazovky v CRM, které z výstupu udělají užitečnou věc.

**ADR:** lokální model, server modelu, uzel s GPU, testy kvality, data a audit.

**Úkoly:** AI0 sada testů v češtině a výběr modelu (4 až 6), AI1 služba modelu v clusteru a brána s auditem a kvótou (6 až 10), AI2 shrnutí a návrhy v UI (10 až 18), AI3 predikce (7 až 15, později).

**Mimo tým:** uzel s GPU v clusteru nebo samostatný server s GPU, odhad velikosti podle zvoleného modelu.

## 9. Mezinárodní využití (G)

**Cíl:** CRM používají dceřiné firmy a obchodníci v dalších zemích a pracují se zákazníky z celé EU, aniž by se tým musel vracet k datovému modelu.

**Dnes hotové:** jazykové verze za běhu bez nasazení (ADR-96), překlady konfigurovaných názvů, chyby API podle jazyka uživatele (ADR-110), prahy slev po měnách bez přepočtu (ADR-77), obchod s vlastní měnou.

**Návrh:**
- **Více právních subjektů.** Subjekt jako dimenze dat: vlastní měna, ceník z ERP, číselné řady, výchozí jazyk a kalendář, rozsah dat po subjektu (ADR-104), reporty po subjektu i souhrnně. Jediná věc z tohoto okruhu, kterou později nejde snadno doplnit, protože prochází datovým modelem, oprávněními, výmazem i reporty. Proto ADR hned, i když implementace přijde až s expanzí.
- **Kurzy a přepočet.** Konektor na kurzovní lístek (ČNB nebo ECB) přes bránu odchozích volání (ADR-163), denní kurzy uložené s datem. Obchod drží původní měnu. Reporty a forecast přepočítají na měnu firmy kurzem k datu uzavření, otevřené obchody kurzem dne. Měna firmy a zdroj kurzů jako politiky. Prahy slev zůstávají po měnách (ADR-77).
- **Pracovní kalendáře a časová pásma.** Lhůty SLA, první reakce na lead a pozastavení dnes počítají hodiny. Nově pracovní dny a svátky podle kalendáře země a časové pásmo řešitele. Kalendáře jako konfigurace v nastavení s výchozím českým. Změna nepůsobí zpětně, běžící podproces drží snapshot (ADR-62, ADR-74).
- **Kontaktní údaje podle země.** Telefony v mezinárodním formátu E.164 s ověřením, adresy podle formátu země, DIČ ověřené přes VIES, identifikátory firem podle země (IČO dál spravuje ERP podle ADR-55), preferovaný jazyk komunikace u kontaktu pro šablony e-mailů.
- **Soukromí podle jurisdikce.** Lhůty uchování a právní základ zpracování podle země subjektu jako politiky. Výmaz je už fázový (ADR-67), rozšíří se jen o pravidla. Rezidence dat zůstává v EU.
- **Formátování podle jazyka.** Čísla, data, měny a jednotky všude přes Intl podle jazyka uživatele, nikdy ručně. Hlídá to test stejně jako odkazy na ADR v textech.

**ADR:** více právních subjektů, zdroj a uložení kurzů, pracovní kalendáře a lhůty, kontaktní údaje podle země, soukromí podle jurisdikce.

**Úkoly:** G0 ADR k více subjektům a dimenze subjektu (2 až 3, hotovo), G1 více právních subjektů (25 až 40), G2 kurzy a přepočet (5 až 8, hotovo), G3 pracovní kalendáře a časová pásma (5 až 8, hotovo), G4 kontaktní údaje podle země a VIES (5 až 8), G5 soukromí podle jurisdikce (5 až 10), G6 formátování a test (3 až 5, hotovo).

**První země (rozhodnutí vlastníka 23. 12. 2026):** Česko, Německo, Polsko, Španělsko, Itálie, Spojené království a USA. Z toho plyne:
- Jazyky UI: čeština, němčina, polština, španělština, italština a angličtina. Mechanismus je hotový (ADR-96), chybí překlady.
- Měny CZK, EUR, PLN, GBP a USD. Kurzovní lístek ČNB je pokrývá všechny.
- DIČ: VIES pokryje Česko, Německo, Polsko, Španělsko a Itálii. Formáty identifikátorů se liší (španělské NIF, italské partita IVA a codice fiscale), ověření formátu podle země. Spojené království není od roku 2021 ve VIES, potřebuje ověření přes službu HMRC. USA DIČ nemají, identifikátor firmy je EIN a daň z obratu se řeší podle státu.
- Časová pásma: Evropa má tři (Kanárské ostrovy mají jiné pásmo než pevninské Španělsko), USA čtyři hlavní. Lhůty a připomínky proto musí počítat s pásmem řešitele, ne serveru.
- Kalendáře svátků pro všech sedm zemí, ve Španělsku s regionálními svátky, v USA s rozlišením podle státu jen tam, kde to bude potřeba.
- Soukromí: Česko, Německo, Polsko, Španělsko a Itálie GDPR, Spojené království UK GDPR s rozhodnutím o odpovídající ochraně (data mohou zůstat v EU), USA zákony jednotlivých států (například CCPA v Kalifornii). Rezidence dat v EU zůstává, pro zákazníky z USA posoudit právníkem.
- Itálie má povinnou elektronickou fakturaci přes SDI a Španělsko ji zavádí. Fakturace zůstává v ERP, CRM jen nesmí počítat s tím, že faktura vzniká mimo ERP.
- Pokud budou v USA nebo ve Spojeném království vlastní obchodníci, je více právních subjektů (G1) skutečná potřeba, ne výhled.

**Riziko:** G1 až po prvním ostrém provozu znamená migraci všech dat do výchozího subjektu. Proto rozhodnout v G0, zda se dimenze subjektu založí aditivně už teď s jediným výchozím subjektem.

**G0 hotovo (23. 12. 2026, ADR-176, kontrakt v1.39):** tabulka právních subjektů v jádře s jediným výchozím subjektem (Česko, CZK, cs-CZ, Europe/Prague), `legal_entity_id` u firem, kontaktů, leadů a obchodů založené online migrací bez přepisu dat, dědění subjektu při založení (kontakt a obchod od firmy, konverze od leadu), čtení subjektů přes `/v1/legal-entities`, subjekt v událostech o založení a výchozí subjekt u importu. Rozsah dat se zatím nemění, test hlídá, že každá tabulka s vlastníkem subjekt nese, takže G1 přidá jen filtr a ne migraci dat. Zbývá pro G1: správa subjektů, subjekty uživatelů a filtr rozsahu dat, převod záznamu mezi subjekty, volba subjektu u importu, mapování na ERP s ceníkem a číselnými řadami, reporty po subjektu, zobrazení subjektu ve webu a odebrání výchozí hodnoty sloupců.

**G2 hotovo (24. 12. 2026, ADR-177, kontrakt v1.40):** konektor `fx` s kill switchem stahuje kurzovní lístek ČNB přes bránu odchozích volání (systém `cnb`): denní úloha `fx.cnb_daily` od dneška zpět po poslední potvrzený den, víkend a svátek jedním požadavkem, a ruční doplnění historie z ročních souborů přes `/v1/settings/exchange-rates/fetches` s auditem. Kurzy všech měn lístku s datem vyhlášení a potvrzené dny, díra v historii vrací 404 místo staršího kurzu. Přepočet přes CZK (`/v1/currency-conversion`, `convertMoney`) a pravidlo data obchodu (`conversionDate`: uzavřený k datu uzavření, otevřený posledním dostupným kurzem) pro reporty a forecast, cílová měna je měna subjektu, souhrn skupiny v politice `group_currency`. Ukazatel `crm_fx_rates_missing_working_days` podle českého kalendáře a alert `CrmFxRatesMissing` s testem promtool, postup v `docs/provoz/kurzy.md`. Zbývá: reporty a forecast (F2) přepočet použijí, egress na `www.cnb.cz` od provozu a obrazovka kurzů ve webu, pokud ji admin bude potřebovat.

**G3 hotovo (24. 12. 2026, ADR-178, kontrakt v1.40):** pracovní kalendáře v `core.work_calendars` jako data spravovaná adminem (pracovní dny, pracovní doba, pravidla svátků včetně Velikonoc, n-tého dne v týdnu, náhradních dnů a roků platnosti), kalendáře Česka, Německa, Polska, Španělska, Itálie, USA a tří částí Spojeného království z migrace, regionální a firemní dny rozšiřujícím kalendářem. Výchozí subjekt má český kalendář, uživatel časové pásmo v nastavení. Lhůty podprocesů (`process_sla_time_basis`, snapshot s kalendářem) a první reakce na lead (`lead_first_response_time_basis`) umí pracovní dny nebo pracovní hodiny v pásmu řešitele, výchozí skutečný čas nic nemění. Obrazovka Pracovní kalendáře a volba pásma v profilu, postup v `docs/provoz/kalendare.md`. Zbývá pro G1: kalendář a pásmo po subjektu ve správě subjektů, subjekty uživatelů, sjednocení `company_timezone` s pásmem subjektu a zobrazení času ve webu v pásmu uživatele.

**G2 doplněno (25. 12. 2026, ADR-179, kontrakt v1.41):** běhy denní úlohy `fx.cnb_daily` v `fx.daily_runs` s uchováním 30 dní a v `GET /v1/exchange-rate-runs` (kód chyby jen správci), obrazovka Kurzy měn ukazuje poslední automatický běh. Dnešní víkend nebo svátek se od 15:30 potvrdí podle kalendáře CZ lístkem posledního pracovního dne, ukazatel alertu i potvrzení čtou kalendář jednou funkcí a potvrzený den nemění pozdější úprava kalendáře.

**G6 hotovo (25. 12. 2026, bez změny kontraktu):** formátování ve webu jen přes `apps/web/src/i18n/format.ts` a `useI18n()` podle jazyka uživatele (čísla, částky přesně jako řetězec, procenta, data, časy, seznamy, velikosti souborů, délky nahrávek). Seznamy, částky v porovnání konfliktu, procenta importu a slev, počty a názvy dnů převedeny z ručního skládání. Kalendářní den se neposouvá podle pásma, okamžik se zobrazuje v pásmu `company_timezone` podle ADR-178 a pole `datetime-local` se čte a plní ve stejném pásmu místo pásma prohlížeče, s posunem při přechodu na letní čas. Vstup čísel a částek jednou funkcí `parseDecimal` podle jazyka pro cs, de, pl, es, it a en. Architektonický test `noManualFormat.test.ts` hlídá ruční formátování s jmenovanými výjimkami. Chyby API předávají seznamy jako pole a překlad je vyjmenuje podle jazyka uživatele. Zbývající body (obrazovka kurzů, čas v pásmu uživatele a měny PLN, GBP a USD) řeší odstavec G6 doplněno a měny obchodu níže.

**G6 doplněno a měny obchodu (25. 12. 2026, ADR-180 až ADR-182 schválené vlastníkem 25. 12. 2026, kontrakt v1.42):** měny obchodu určuje politika `allowed_currencies` (výchozí CZK a EUR, další měnu admin přidá po doplnění prahů slev), `Money.currency` je kód ISO 4217 místo výčtu a nová částka v měně mimo politiku vrací 422 u pole při založení, konverzi leadu, úpravě, opravě skutečné částky a v importu. Odebraná měna nepůsobí zpětně, obchod v ní se čte, posouvá, uzavírá a mění v ostatních polích. Přidat do politiky nebo do `group_currency` jde jen CZK a měny posledního lístku ČNB přes volitelný port `settings.currency_catalog`. Prahy slev musí při uložení pokrýt měny politiky a pravidlo bez prahu v měně obchodu má podmínku částky splněnou pro každou kladnou slevu, chybějící práh schválení neobejde. Databázová kontrola měny je jen formát kódu, zrušení původní kontroly je jmenovaná výjimka z aditivních migrací (ADR-182). Web zobrazuje okamžiky a čte pole data a času v efektivním pásmu uživatele z `/v1/users/me` (vlastní pásmo, jinak pásmo subjektu, jinak `company_timezone`), firemní den a lhůty se nemění. Obrazovka kurzů je na společném formátování bez výjimek v `noManualFormat.test.ts`. Ukázka a seed nastaví politiku na CZK, EUR, PLN, GBP a USD a mají obchody v těchto měnách. Zbývá pro G1: sjednocení `company_timezone` s pásmem subjektu (doporučení v ADR-180 bod 5) a subjekt uživatele v portu `org.user_entity_time_zone`.

## 10. Provoz a certifikace (O)

**Cíl:** spolehlivý provoz a doložitelná bezpečnost. Upřímně: 24/7 pohotovost tři lidé dlouhodobě neunesou.

**Návrh:**
- Spravované služby místo vlastního provozu, kde to jde: spravovaný Postgres s PITR, spravovaný Kubernetes, spravované úložiště a Valkey. Zmenší to, co tým musí provozovat.
- SLO 99,5 % už je měřené (ADR-161, ADR-164). Pohotovost jen v pracovní době s jasnou eskalací, nebo smlouva s externím provozovatelem pro noc a víkend.
- Test obnovy čtvrtletně (už v CLAUDE.md), cvičení výpadku dvakrát ročně, nezávislý penetrační test jednou ročně.
- Certifikace: ISO 27001 je certifikace organizace, ne produktu. Pro firmu v ČR a EU dává smysl spíš než SOC 2 a pokryje i požadavky NIS2. Připravenost 3 až 6 měsíců, audit externí. SOC 2 jen pokud by zákazníci z USA vyžadovali.
- Bezpečnost dodavatelského řetězce už běží (ADR-166 až ADR-168).

**Úkoly:** O1 runbooky a pohotovost (5 až 8), O2 cvičení obnovy a výpadku (5 až 10), O3 příprava ISO 27001 (10 až 20 MD týmu a konzultant), O4 penetrační test (externí).

## 11. Co nedohánět

- AppExchange jako tržiště. Nahradí ho veřejné API a webhooky (bod 5).
- ~~Vlastní marketingová automatizace~~ (nahrazeno ADR-221, okruh MK), service desk, komunita a portály. Na to existují samostatné nástroje.
- Obecný low-code pro libovolné aplikace. Vlastní pole, rozložení a automatizace pokryjí většinu potřeb admina.

## 12. Rozhodnutí vlastníka před startem

Rozhodnuto vlastníkem 22. a 23. 12. 2026:

1. Pořadí okruhů podle tabulky v bodě 1.
2. Dynamická část kontraktu pro vlastní pole (bod 3) ano, s novým ADR. Pevná část kontraktu zůstává, proměnnou část popisují metadata polí.
3. Mobilní aplikace: nejdřív M-a (PWA), M-b až když pilot ukáže potřebu práce bez signálu.
4. AI: lokální model (bod 8) na uzlu s GPU v clusteru.
5. Spravované služby (Postgres, Kubernetes, úložiště, Valkey) a externí pohotovost na noc a víkend (bod 10).
6. ISO 27001 později, audit po roce provozu, příprava průběžně. Kvůli zákazníkům z USA posoudit i SOC 2.
7. Více právních subjektů (bod 9): dimenzi subjektu založit aditivně hned s jedním výchozím subjektem, plná podpora s expanzí.
8. Zdroj kurzů ČNB.
9. První země: Česko, Německo, Polsko, Španělsko, Itálie, Spojené království a USA (bod 9).

Navrženo 28. 12. 2026, čeká na rozhodnutí vlastníka:

10. Vlastní marketingový nástroj jako samostatná aplikace (rozhodnuto vlastníkem 28. 12. 2026, ADR-221). Návrh architektury, pořadí okruhu MK a otázky O1 až O11 jsou v `docs/plan/plan-marketing.md` oddíl 20.

Zbývá: stanovisko právníka k rezidenci dat a soukromí zákazníků z USA a Spojeného království.

Ke každému okruhu vznikne ADR a zadání v `docs/plan/zadani/` ve stejné formě jako dosavadní zadání.
