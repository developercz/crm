# Výkon reportů na syntetických datech

Stav k 26. 12. 2026, větev `feat/reporty-r5`, kontrakt v1.46 (ADR-185, ADR-187, ADR-191, ADR-193). Měření je lokální, v CI neběží.

## Jak měření spustit

```
TEST_DATABASE_URL=postgres://<superuživatel>@127.0.0.1:5432/postgres PERF_OUT=/tmp/reports-perf.txt pnpm --filter @crm/api perf:reports
```

Test `apps/api/perf/reports.perf.ts` založí vlastní testovací databázi s migracemi, naplní ji daty, každý report spustí pětkrát přes `POST /v1/reports/preview` a zapíše medián, nejhorší čas a plán `EXPLAIN (ANALYZE, BUFFERS)` každého hlavního dotazu do souboru `PERF_OUT`. Druhý test složí nástěnku ze šesti uložených reportů a změří zobrazení přes `POST /v1/dashboards/{id}/components/{component_id}/run` (R4) (výchozí `reports-perf.txt` v dočasném adresáři). Třetí test měří export 10 000 a 50 000 řádků do CSV a XLSX (R5). Samotný export jde spustit filtrem `-t export` a s `NODE_OPTIONS=--max-old-space-size=384` v podmínkách paměti podu. Velikost dat mění `PERF_DEALS` a `PERF_ACTIVITIES`. Databáze se po běhu smaže.

## Data

- 100 000 obchodů, 90 % v CZK, 7 % v EUR a 3 % v PLN, šest fází (čtyři otevřené, výhra, prohra), vznik rovnoměrně za dva roky, uzavřené obchody s datem uzavření za dva roky.
- 1 000 000 aktivit za dva roky v měsíčních partition (ADR-140), polovina u obchodu, čtvrtina e-mailů.
- 10 000 firem, 40 vlastníků ve čtyřech týmech po deseti, manažer prvního týmu.
- Kurzy EUR a PLN pro každý den od 1. 1. 2025 do včera, potvrzené dny.

Prostředí: Postgres 16 s výchozí konfigurací (`work_mem` 4 MB, `shared_buffers` 128 MB), Node.js v jednom procesu, data v cache.

## Výsledky

Čas je celé volání API včetně ověření, oprávnění, auditu a popisků, v milisekundách. Sloupce Medián a Nejhorší jsou z běhu 26. 12. 2026 (R3) ve stejném běhu pro všechny reporty. Sloupec R2 je medián z běhu 25. 12. 2026 na stejném stroji, stroj byl při běhu R3 zatížený víc, proto jsou i reporty bez změny kódu pomalejší. Porovnávat jde jen řádky téhož běhu. Sloupec R4 je medián z běhu 26. 12. 2026 s kódem R4 (brána souběhu a srovnání s předchozím obdobím), reporty se nezměnily a rozdíly jsou v rozptylu stroje.

| Report | Uživatel | Medián | Nejhorší | Řádků | R2 | R4 |
|---|---|---|---|---|---|---|
| obchody podle fáze, počet a součet částky s přepočtem | admin | 219 | 273 | 6 | 178 | 319 |
| obchody podle vlastníka a měsíce vzniku, součet částky | admin | 444 | 503 | 970 | 316 | 390 |
| totéž pro manažera (tým 10 vlastníků) | manager | 151 | 199 | 244 | 129 | 145 |
| totéž pro obchodníka (vlastní obchody) | sales | 52 | 55 | 24 | 41 | 52 |
| vyhrané obchody podle měsíce uzavření, skutečná částka s přepočtem k datu uzavření | admin | 96 | 99 | 24 | 84 | 95 |
| tabulka obchodů seřazená podle částky, 5000 řádků | admin | 171 | 210 | 5000 | 136 | 204 |
| aktivity podle druhu a měsíce | admin | 936 | 1411 | 96 | 622 | 748 |
| aktivity obchodníka podle druhu a měsíce | sales | 98 | 100 | 96 | 83 | 96 |
| aktivity za minulé čtvrtletí podle autora | admin | 53 | 53 | 40 | 46 | 72 |
| aktivity u obchodů, hovory za minulý měsíc podle autora | admin | 24 | 47 | 40 | 17 | 22 |
| přes odkaz: obchody firem vlastníků týmu 1 podle fáze, součet částky | admin | 93 | 103 | 6 | | 118 |
| totéž pro manažera (rozsah obchodů i firem) | manager | 60 | 79 | 6 | | 61 |
| přes odkaz: vlastní obchody obchodníka u jeho firem podle fáze | sales | 55 | 59 | 6 | | 55 |
| přes odkaz: aktivity obchodů ve fázi Nabídka podle druhu a měsíce | admin | 443 | 457 | 48 | | 469 |
| totéž pro obchodníka (rozsah aktivit i obchodů) | sales | 75 | 85 | 32 | | 77 |
| přes odkaz: aktivity firem s názvem od Firma 1 za minulé čtvrtletí podle autora | admin | 66 | 73 | 40 | | 66 |

## Nástěnka se šesti díly (R4, ADR-191)

Nástěnka ze šesti uložených reportů: pipeline podle fáze s přepočtem, vyhrané obchody podle měsíce se skutečnou částkou, obchody podle vlastníka a stavu (skládaný graf), otevřené obchody za čtvrtletí s trendem (dva dotazy, aktuální a předchozí čtvrtletí), aktivity podle druhu a aktivity podle měsíce (souhrn nad milionem aktivit). Každý díl je samostatný požadavek `runDashboardComponent`. Čas je celé zobrazení nástěnky od prvního požadavku po poslední odpověď v milisekundách, pětkrát, medián a nejhorší. Pool reportů `REPORTS_POOL_MAX` 3, brána pustí jednomu uživateli nejvýš dvě vyhodnocení naráz.

| Uživatel | Filtr nástěnky | Spouštění dílů | Medián | Nejhorší |
|---|---|---|---|---|
| admin | bez filtru | jako web, 2 naráz | 969 | 1031 |
| admin | bez filtru | všech 6 naráz | 987 | 1582 |
| admin | bez filtru | po jednom | 1193 | 1343 |
| admin | období letos | jako web, 2 naráz | 574 | 581 |
| admin | období letos | všech 6 naráz | 569 | 621 |
| admin | období letos | po jednom | 752 | 771 |
| manager | bez filtru | jako web, 2 naráz | 450 | 501 |
| manager | bez filtru | všech 6 naráz | 445 | 451 |
| manager | bez filtru | po jednom | 618 | 625 |
| sales | vlastník já | jako web, 2 naráz | 105 | 116 |
| sales | vlastník já | všech 6 naráz | 106 | 114 |
| sales | vlastník já | po jednom | 156 | 162 |

- Nejhorší nástěnka (admin nad všemi daty) se zobrazí do 1,1 s při spouštění jako web. Celý čas určuje nejdražší díl, aktivity podle měsíce nad milionem aktivit (kolem 0,75 s jako samostatný report).
- Spuštění všech šesti dílů naráz není rychlejší než dva naráz, protože brána pustí jednomu uživateli jen dvě vyhodnocení a ostatní čekají ve frontě. Za běh přišlo 360 přijetí ihned a 80 po čekání (`crm_report_admissions_total`), žádné odmítnutí. Dva naráz ve webu tedy nic neztrácí a nechávají třetí spojení poolu ostatním uživatelům.
- Filtr nástěnky na období zkrátí nástěnku na polovinu, protože ořeže partition aktivit. Rozsah dat manažera a obchodníka používá indexy vlastníků jako samotné reporty.
- Číslo s trendem stojí jeden dotaz navíc ve stejné transakci, v měření desítky milisekund.
- Zobrazení nástěnky stojí 30 tokenů kvóty (šest dílů po pěti), výchozí kapacita poolu realtime je 120 tokenů.

## Export (R5, ADR-193)

Uložený tabulkový report obchodů pro správce (rozsah všech dat) se sedmi sloupci: název, firma, vlastník, fáze (tři odkazy s popisky), částka (dva sloupce, hodnota a měna), vytvořeno a stav, řazený podle data vzniku. Čas je celé volání `POST /v1/reports/{id}/export` včetně vyhodnocení, popisků, auditu a zápisu souboru v milisekundách, třikrát, medián a nejhorší. Halda je nejvyšší nárůst haldy během exportu, RSS nejvyšší paměť celého procesu testu (aplikace, testovací data a vitest, bez exportu zhruba 200 MB). Běh 26. 12. 2026 s `PERF_ACTIVITIES=100000` a `NODE_OPTIONS=--max-old-space-size=384`.

| Řádků | Formát | Medián | Nejhorší | Soubor MB | Halda MB | RSS MB |
|---|---|---|---|---|---|---|
| 10 000 | CSV | 341 | 368 | 0,9 | 32 | 220 |
| 10 000 | XLSX | 433 | 465 | 0,5 | 18 | 224 |
| 50 000 | CSV | 788 | 909 | 4,7 | 65 | 308 |
| 50 000 | XLSX | 1519 | 1551 | 2,6 | 8 | 312 |

- První verze zápisu XLSX trvala u 50 000 řádků 4,6 s. Příčinou bylo vytváření `Intl.DateTimeFormat` pro každý okamžik. Formátovač je teď jeden na pásmo a posun pásma se počítá jednou na čtvrthodinu, list se skládá po blocích a komprimuje průběžně v poolu vláken, takže velký export neblokuje smyčku událostí a nedrží celý nekomprimovaný list v paměti.
- Při vývoji se jednorázově měřilo i 100 000 řádků s dočasně vyšším stropem: XLSX 2,6 s a RSS procesu 445 MB. Při limitu podu 512 MiB je to příliš blízko, proto je horní mez politiky `report_export_max_rows` 50 000 a v podu běží jeden export naráz.
- Export nepřidává index. Dotaz je stejný jako tabulka reportu a řazení podle data vzniku používá stávající plán.

## Co ukázaly plány

- Filtr rozsahu dat obchodníka a manažera je `owner_id = any(...)`, plán používá `deals_owner` (bitmap index scan). U aktivit `actor_id = any(...)` používá `activities_actor` v každé partition.
- Relativní období `in_period` nad `occurred_at` ořeže partition aktivit už při plánování, čtvrtletí čte čtyři partition místo 27.
- Přepočet měn: dotaz na dvojice měna a datum přepočtu čte jen obchody v jiné měně než cílové a činitele se k řádkům připojí levým spojením (merge join) s tabulkou `unnest`, v měření 1224 dvojic měna a den. Přepočet tak report prodlouží o desítky milisekund.
- Souhrn přes celou tabulku (admin nad všemi aktivitami) čte všechny řádky paralelním sekvenčním čtením, řazení pro seskupení se při `work_mem` 4 MB rozlije na disk (kolem 9 MB na proces). Index tu nepomůže, protože report potřebuje všechny řádky. Zrychlit ho může jen větší `work_mem` pro roli reportů nebo čtecí replika.
- Celkový součet je samostatný dotaz ve stejném snímku, u souhrnu nad celou tabulkou proto report čte tabulku dvakrát.
- Filtr přes odkaz (ADR-187) je nekorelovaný poddotaz `IN`, plán ho provede jako hash semi join: zdroj odkazované entity se přečte jednou se svým filtrem rozsahu dat a podmínkou a výsledek se připojí k tabulce reportu. U manažera obsahuje poddotaz firem `owner_id = any(...)` z rozsahu i z `in_team` a čte firmy indexem vlastníka (bitmap index scan), obchody také. Aktivity obchodů ve fázi Nabídka čtou všechny partition aktivit a připojí téměř 17 000 obchodů z hashe, report je proto rychlejší než souhrn nad všemi aktivitami (443 proti 936 ms), protože seskupuje jen vybrané řádky. U obchodníka omezí aktivity index autora a obchody index vlastníka (75 ms).

## Závěr

- R2 nepřidává žádný index. Rozsah dat a období používají stávající indexy a partition, souhrny přes všechno index nepotřebují.
- R3 nepřidává žádný index. Filtr přes odkaz používá stávající indexy vlastníků a cizích klíčů, nejhorší report s filtrem přes odkaz je pod 0,5 s.
- Pilot pro 10 uživatelů a rozšíření na 100 uživatelů repliku nepotřebují. Nejhorší report je v běhu R3 pod 1,5 s (v běhu R2 pod 0,7 s) při stropu času 10 s. Samostatný pool reportů (`REPORTS_POOL_MAX`, výchozí 3) omezuje souběh, takže reporty nevyčerpají spojení běžných operací.
- Repliku zapnout, když p95 reportů v provozu překročí jednotky sekund nebo když reporty znatelně zatíží primární databázi. Postup je v `docs/provoz/reporty.md`.
- Pokud provoz ukáže častý souhrn nad celou tabulkou aktivit, zvážit pro roli reportů `work_mem` 16 MB (`ALTER ROLE ... SET work_mem` na replice) místo indexů.
- R4 nepřidává žádný index. Nástěnka se šesti díly je do 1,1 s i pro správce nad všemi daty, souběh omezuje brána podle poolu reportů a web spouští dva díly naráz.
- R5 nepřidává žádný index. Export 50 000 řádků trvá do 1,6 s ve formátu XLSX a do 0,9 s v CSV, synchronní stažení proto stačí (ADR-193).

## Vlastní pole v JSONB (P1, P2, ADR-197, ADR-199)

Měření 26. 12. 2026, větev `feat/vlastni-pole-p1-p2`, kontrakt v1.47. Test `apps/api/perf/custom-fields.perf.ts` běží stejným příkazem `perf:reports` (výstup v `PERF_CUSTOM_OUT`, výchozí `/tmp/custom-fields-perf.txt`). Založí 100 000 obchodů a 10 000 firem, každé volání API pustí pětkrát a změří stejné dotazy nejdřív s prázdným `custom` a pak po naplnění hodnot jako po roce provozu: obor u všech firem (číselník s pěti volbami), u obchodů kanál (číselník se čtyřmi volbami), priorita, počet licencí a text kolem 60 znaků. Prostředí jako výše, data v cache, bez výrazových indexů nad vlastními poli.

Velikost tabulky `deals.deals` vzrostla z 55 MB na 60 MB (o 9 %), `core.accounts` zůstala kolem 3 MB.

| Dotaz | Uživatel | Prázdné custom medián / nejhorší | Naplněné custom medián / nejhorší |
|---|---|---|---|
| seznam obchodů, 50 řádků | admin | 9 / 12 | 8 / 8 |
| seznam obchodů, 50 řádků | sales | 6 / 7 | 6 / 10 |
| report počet obchodů přes firmu podle stavu (pevné pole, srovnání) | admin | 43 / 60 | 47 / 60 |
| report obchody firem z oboru přes odkaz (vlastní pole firmy) | admin | 11 / 12 | 39 / 48 |
| report obchody firem z oboru přes odkaz | sales | 7 / 13 | 12 / 17 |
| report filtr obchodů podle kanálu, 50 řádků | admin | 75 / 82 | 11 / 14 |
| report počet obchodů seskupený podle kanálu | admin | 54 / 57 | 65 / 91 |

Závěr: seznam obchodů hodnoty vlastních polí nezpomalí, protože čte stránku podle indexu a JSONB jen přenese. Filtr podle vlastního pole je sekvenční průchod s podmínkou `custom ->> 'klíč'` (plán v souboru výstupu), u filtru s limitem skončí po nalezení stránky, bez shody projde celou tabulku (75 ms s prázdným custom). Filtr přes odkaz na obor firmy projde 10 000 firem sekvenčně a pak obchody vybraných firem přes index `deals_account`, 39 ms pro 20 000 obchodů. Seskupení podle vlastního pole je o 20 % dražší než u prázdných hodnot, protože čte a rozbaluje JSONB každého řádku. Při 100 000 obchodech jsou všechny časy hluboko pod stropem `report_statement_timeout_ms`, výrazové indexy na vyžádání (P5) se vyplatí až u často filtrovaných polí nad větším objemem nebo při filtru bez limitu nad celou tabulkou.

## Validační pravidla při zápisu obchodu (P3, ADR-200, ADR-201)

Měření 26. 12. 2026, větev `feat/vlastni-pole-p3-p4`, kontrakt v1.48. Test `apps/api/perf/validation-rules.perf.ts` běží stejným příkazem `perf:reports` (výstup v `PERF_RULES_OUT`, výchozí `/tmp/validation-rules-perf.txt`, počet opakování `PERF_RULE_RUNS`, výchozí 100). Po zahřátí pustí stokrát úpravu názvu obchodu a změnu fáze přes API, nejdřív bez pravidel a pak s 20 aktivními pravidly obchodu na úpravu i změnu fáze. Každé pravidlo má pět uzlů (porovnání částky, skupina any s prázdným vlastním polem a začátkem textu, stav v množině) a zápis žádné neporuší, takže se vyhodnotí všechna. Prostředí jako výše, Postgres 16 lokálně, jeden pod.

| Operace | Bez pravidel medián / 95. percentil | 20 pravidel medián / 95. percentil |
|---|---|---|
| úprava obchodu (PATCH) | 3,3 / 7,1 ms | 4,1 / 7,1 ms |
| změna fáze obchodu | 4,3 / 8,0 ms | 5,1 / 8,2 ms |
| samotné vyhodnocení 20 pravidel v procesu | – | 0,02 / 0,04 ms |

Závěr: 20 aktivních pravidel přidá k zápisu obchodu kolem 0,8 ms v mediánu. Téměř celý rozdíl je jeden indexovaný dotaz na aktivní pravidla entity a načtení metadat vlastních polí v transakci, samotné vyhodnocení jazyka podmínek trvá setiny milisekundy. Výchozí strop 50 aktivních pravidel na entitu (`validation_rules_max_active_per_entity`) drží zápis v jednotkách milisekund, cache pravidel v podu by ušetřila jen jeden dotaz a zatím není potřeba.

## Indexy na vlastní pole (P5, ADR-208)

Měření 27. 12. 2026, větev `feat/vlastni-pole-p5-p6`, kontrakt v1.49. Druhý test v `apps/api/perf/custom-fields.perf.ts` (stejný příkaz `perf:reports`, výstup v `PERF_CUSTOM_OUT`) nad daty po naplnění z předchozí části: 100 000 obchodů s kanálem (číselník), počtem licencí (číslo) a textem, vzácná hodnota kanálu u 100 obchodů. Každé volání API pětkrát, medián a nejhorší čas v ms, plány EXPLAIN ve výstupu. Indexy zakládá test vlastníkem schémat příkazem CREATE INDEX CONCURRENTLY, API na to právo nemá (ADR-131). Prostředí jako výše, Postgres 16 lokálně, data v cache.

| Dotaz reportu | Bez indexu | Výrazové indexy btree | GIN jsonb_path_ops nad custom |
|---|---|---|---|
| počet obchodů se vzácnou hodnotou kanálu (100 z 100 000) | 24 / 31 | 6 / 7 | 24 / 29 |
| počet obchodů s kanálem web (25 %) | 29 / 31 | 14 / 16 | 30 / 33 |
| tabulka s filtrem bez shody, 50 řádků (celá tabulka) | 68 / 71 | 4 / 4 | 70 / 77 |
| počet a součet obchodů s licencemi 10 až 12 (rozsah čísla) | 49 / 52 | 6 / 7 | 45 / 50 |
| tabulka s filtrem kanál web, 50 řádků | 7 / 9 | 6 / 11 | 9 / 14 |

Velikost: výrazový index nad kanálem 0,7 MB, nad licencemi 2,2 MB, GIN nad celým custom 6,3 MB. Založení dvou výrazových indexů CONCURRENTLY trvalo 141 ms, GIN 316 ms. Zápis 2 000 úprav custom jednotlivými příkazy UPDATE: 0,39 ms na úpravu bez indexu, 0,36 ms s výrazovými indexy, 0,38 ms s GIN (rozdíl je v šumu měření, změna hodnoty mimo indexovaný výraz používá HOT update). Přímý dotaz s operátorem @> přes GIN najde vzácnou hodnotu za 0,06 ms, dotazy katalogu s ->> ho ale nepoužijí.

Závěr: nejhorší filtr podle vlastního pole bez indexu je 70 ms na 100 000 obchodech, tedy pod 1 % stropu `report_statement_timeout_ms` (10 000 ms). Výrazový index ho zrychlí na jednotky milisekund, rozdíl je ale v desítkách milisekund a seskupení ani součty přes velkou část tabulky nezrychlí. GIN nad celým custom dotazy reportů nepoužijí. Indexy se proto teď nezakládají, za běhu podle metadat vůbec (ADR-208), a až provoz ukáže filtr podle konkrétního pole nad 1 s, založí se výrazový index migrací modulu s CREATE INDEX CONCURRENTLY (ADR-210).

## Historie změn hodnot vlastních polí (P6, ADR-207)

Měření 27. 12. 2026, větev `feat/vlastni-pole-p5-p6`, kontrakt v1.49. Test `apps/api/perf/custom-value-history.perf.ts` běží stejným příkazem `perf:reports` (výstup v `PERF_HISTORY_OUT`, výchozí `/tmp/custom-value-history-perf.txt`, počet opakování `PERF_HISTORY_RUNS`, výchozí 200, velikost historie `PERF_HISTORY_ROWS`, výchozí 1 000 000). Tabulka historie má předem milion řádků rozložených do dvou let (255 MB s indexy). Po zahřátí se dvěstěkrát střídá úprava názvu obchodu, úprava jednoho vlastního pole a úprava pěti vlastních polí přes API. Prostředí jako výše, jeden pod.

| Operace | Medián / 95. percentil |
|---|---|
| úprava názvu obchodu (historie se nezapisuje) | 3,05 / 5,59 ms |
| úprava jednoho vlastního pole (ověření hodnoty a 1 řádek historie) | 4,02 / 9,20 ms |
| úprava pěti vlastních polí (ověření hodnot a 5 řádků historie) | 4,19 / 9,42 ms |
| čtení historie obchodu, 50 položek | 2,03 / 2,73 ms |
| jeden běh úklidu, dávka 10 000 řádků | 155 ms |

Závěr: zápis historie stojí kolem 0,04 ms na změněné pole (rozdíl mezi jedním a pěti řádky), rozdíl proti úpravě názvu je hlavně ověření hodnot podle metadat (načtení metadat se sdíleným zámkem, které by úprava vlastního pole dělala i bez historie). Čtení historie záznamu jde přes index `custom_value_history_record` a nezávisí na velikosti tabulky. Úklid maže po dávkách 10 000 řádků za stovky milisekund, hodinová úloha tak stačí i na zkrácení uchování o velký objem.
