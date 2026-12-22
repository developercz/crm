# Plán vývoje: dohnat Salesforce tam, kde na tom záleží

Stav k 22. 12. 2026. Dokument je interní plán, ne dokumentace pro uživatele. Název Salesforce se tu používá jen jako měřítko srovnání (CLAUDE.md, ADR-71).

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
| 5 | Automatizace (A) | Opakované úkony a upozornění bez vývojáře. | 30 až 50 | F3 |
| 6 | Mobilní aplikace (M) | Obchodníci v terénu. | 35 až 90 podle varianty | F3 |
| 7 | AI asistent a predikce (AI) | Shrnutí a doporučení. Predikce až s daty z provozu. | 25 až 45 | F3, predikce po 6 až 12 měsících dat |
| 8 | Provoz a certifikace (O) | Důvěra zákazníků a NIS2. Hlavně organizační práce, ne kód. | 20 až 40 MD týmu a externí audit | průběžně, certifikace po roce provozu |

Celkem zhruba 240 až 435 MD nad rámec F1 až F3. Při třech vývojářích a běžné údržbě je to 9 až 15 měsíců.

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

**Úkoly:** R1 katalog a kontrakt (8 až 12), R2 vyhodnocení s rozsahem dat a výkonem (12 až 18), R3 UI tvorby reportu (10 až 15), R4 grafy a dashboardy (10 až 15), R5 export a sdílení (5 až 10).

**Riziko:** únik dat přes agregace mimo rozsah. Proto rozsah dat platí už v dotazu, ne až ve výsledku, a test hlídá každou entitu.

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

## 5. Dokončení integrací (I)

**Cíl:** integrace, které firma skutečně používá, plus otevřené rozhraní pro ostatní.

**Návrh:**
- F1: C2 M365, C3 DocuSign, C4 ERP, C5 UI. Blokuje je přístup zvenku, ne kapacita (plán do pilotu).
- F2: Google Workspace, Shoptet, forecast. F3: telefonie, kalendář, BI export, zbytek ERP.
- Náhrada AppExchange: veřejné API pro třetí strany (OAuth klienti v Keycloaku s omezenými oprávněními, pool bulk v kvótách), odchozí webhooky s podpisem, opakováním a dead letter (ADR-135), dokumentace pro vývojáře a sandbox. Na to se napojí Make, Zapier, n8n a vlastní skripty firmy bez práce týmu.
- Marketing: nepsat vlastní. Napojení na existující nástroj (například Ecomail, Mailchimp, HubSpot Marketing) přes API a webhooky, se souhlasy a výmazem.

**ADR:** veřejné API a OAuth klienti třetích stran, odchozí webhooky, strategie marketingu.

**Úkoly navíc k F1 až F3:** I1 OAuth klienti a dokumentace (5 až 8), I2 odchozí webhooky (6 až 10), I3 první marketingová integrace (4 až 7).

## 6. Automatizace (A)

**Cíl:** admin nastaví pravidlo „když nastane událost a platí podmínka, proveď akci“ bez vývojáře. Například upozornit, založit úkol, změnit pole, poslat webhook.

**Návrh:**
- Pravidla nad existujícími událostmi z katalogu (ADR-36), ne nad zápisy do databáze. Podmínky stejným jazykem jako validační pravidla (bod 3). Akce z uzavřeného seznamu s oprávněním a auditem.
- Běh v relay s idempotencí, dead letter a kill switchem (ADR-135, ADR-137). Ochrana proti zacyklení (pravidlo nesmí spustit samo sebe) a limit kroků.
- Žádný BPMN ani obecný workflow engine (ADR-54). Procesy obchodu zůstávají v modulu processes.
- Časovače: „3 dny bez aktivity“ přes plánovač.

**ADR:** model pravidel, seznam akcí, ochrana proti cyklům, vztah k ADR-54.

**Úkoly:** A1 model a vyhodnocení (12 až 18), A2 akce a časovače (10 až 18), A3 UI a historie běhů (8 až 14).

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
- Predikce pravděpodobnosti výhry není úloha pro jazykový model. Je to klasický model nad historií obchodů (ADR-32, ADR-40), běží bez GPU a smysl má po 6 až 12 měsících dat.

**Co z toho je opravdu práce:** samotné spuštění modelu je jednoduché. Čas stojí výběr modelu a sada testů kvality v češtině, kapacita GPU pro 100 uživatelů a latence, provoz uzlu s GPU (ovladače, aktualizace, monitoring) a obrazovky v CRM, které z výstupu udělají užitečnou věc.

**ADR:** lokální model, server modelu, uzel s GPU, testy kvality, data a audit.

**Úkoly:** AI0 sada testů v češtině a výběr modelu (4 až 6), AI1 služba modelu v clusteru a brána s auditem a kvótou (6 až 10), AI2 shrnutí a návrhy v UI (10 až 18), AI3 predikce (7 až 15, později).

**Mimo tým:** uzel s GPU v clusteru nebo samostatný server s GPU, odhad velikosti podle zvoleného modelu.

## 9. Provoz a certifikace (O)

**Cíl:** spolehlivý provoz a doložitelná bezpečnost. Upřímně: 24/7 pohotovost tři lidé dlouhodobě neunesou.

**Návrh:**
- Spravované služby místo vlastního provozu, kde to jde: spravovaný Postgres s PITR, spravovaný Kubernetes, spravované úložiště a Valkey. Zmenší to, co tým musí provozovat.
- SLO 99,5 % už je měřené (ADR-161, ADR-164). Pohotovost jen v pracovní době s jasnou eskalací, nebo smlouva s externím provozovatelem pro noc a víkend.
- Test obnovy čtvrtletně (už v CLAUDE.md), cvičení výpadku dvakrát ročně, nezávislý penetrační test jednou ročně.
- Certifikace: ISO 27001 je certifikace organizace, ne produktu. Pro firmu v ČR a EU dává smysl spíš než SOC 2 a pokryje i požadavky NIS2. Připravenost 3 až 6 měsíců, audit externí. SOC 2 jen pokud by zákazníci z USA vyžadovali.
- Bezpečnost dodavatelského řetězce už běží (ADR-166 až ADR-168).

**Úkoly:** O1 runbooky a pohotovost (5 až 8), O2 cvičení obnovy a výpadku (5 až 10), O3 příprava ISO 27001 (10 až 20 MD týmu a konzultant), O4 penetrační test (externí).

## 10. Co nedohánět

- AppExchange jako tržiště. Nahradí ho veřejné API a webhooky (bod 5).
- Vlastní marketingová automatizace, service desk, komunita a portály. Na to existují samostatné nástroje.
- Obecný low-code pro libovolné aplikace. Vlastní pole, rozložení a automatizace pokryjí většinu potřeb admina.

## 11. Rozhodnutí vlastníka před startem

1. Pořadí okruhů podle tabulky v bodě 1.
2. Dynamická část kontraktu pro vlastní pole (bod 3). Mění zásadu pevného kontraktu.
3. Varianta mobilní aplikace (M-a nejdřív, nebo rovnou M-b).
4. AI: rozhodnuto, lokální model (bod 8). Zbývá uzel s GPU.
5. Spravované služby a externí pohotovost (bod 9).
6. Zda ISO 27001.

Po rozhodnutí vznikne ke každému okruhu ADR a zadání v `docs/plan/zadani/` ve stejné formě jako dosavadní zadání.
