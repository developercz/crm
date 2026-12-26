# Výkon reportů na syntetických datech

Stav k 26. 12. 2026, větev `feat/reporty-r3`, kontrakt v1.44 (ADR-185, ADR-187). Měření je lokální, v CI neběží.

## Jak měření spustit

```
TEST_DATABASE_URL=postgres://<superuživatel>@127.0.0.1:5432/postgres PERF_OUT=/tmp/reports-perf.txt pnpm --filter @crm/api perf:reports
```

Test `apps/api/perf/reports.perf.ts` založí vlastní testovací databázi s migracemi, naplní ji daty, každý report spustí pětkrát přes `POST /v1/reports/preview` a zapíše medián, nejhorší čas a plán `EXPLAIN (ANALYZE, BUFFERS)` každého hlavního dotazu do souboru `PERF_OUT` (výchozí `reports-perf.txt` v dočasném adresáři). Velikost dat mění `PERF_DEALS` a `PERF_ACTIVITIES`. Databáze se po běhu smaže.

## Data

- 100 000 obchodů, 90 % v CZK, 7 % v EUR a 3 % v PLN, šest fází (čtyři otevřené, výhra, prohra), vznik rovnoměrně za dva roky, uzavřené obchody s datem uzavření za dva roky.
- 1 000 000 aktivit za dva roky v měsíčních partition (ADR-140), polovina u obchodu, čtvrtina e-mailů.
- 10 000 firem, 40 vlastníků ve čtyřech týmech po deseti, manažer prvního týmu.
- Kurzy EUR a PLN pro každý den od 1. 1. 2025 do včera, potvrzené dny.

Prostředí: Postgres 16 s výchozí konfigurací (`work_mem` 4 MB, `shared_buffers` 128 MB), Node.js v jednom procesu, data v cache.

## Výsledky

Čas je celé volání API včetně ověření, oprávnění, auditu a popisků, v milisekundách. Sloupce Medián a Nejhorší jsou z běhu 26. 12. 2026 (R3) ve stejném běhu pro všechny reporty. Sloupec R2 je medián z běhu 25. 12. 2026 na stejném stroji, stroj byl při běhu R3 zatížený víc, proto jsou i reporty bez změny kódu pomalejší. Porovnávat jde jen řádky téhož běhu.

| Report | Uživatel | Medián | Nejhorší | Řádků | R2 |
|---|---|---|---|---|---|
| obchody podle fáze, počet a součet částky s přepočtem | admin | 219 | 273 | 6 | 178 |
| obchody podle vlastníka a měsíce vzniku, součet částky | admin | 444 | 503 | 970 | 316 |
| totéž pro manažera (tým 10 vlastníků) | manager | 151 | 199 | 244 | 129 |
| totéž pro obchodníka (vlastní obchody) | sales | 52 | 55 | 24 | 41 |
| vyhrané obchody podle měsíce uzavření, skutečná částka s přepočtem k datu uzavření | admin | 96 | 99 | 24 | 84 |
| tabulka obchodů seřazená podle částky, 5000 řádků | admin | 171 | 210 | 5000 | 136 |
| aktivity podle druhu a měsíce | admin | 936 | 1411 | 96 | 622 |
| aktivity obchodníka podle druhu a měsíce | sales | 98 | 100 | 96 | 83 |
| aktivity za minulé čtvrtletí podle autora | admin | 53 | 53 | 40 | 46 |
| aktivity u obchodů, hovory za minulý měsíc podle autora | admin | 24 | 47 | 40 | 17 |
| přes odkaz: obchody firem vlastníků týmu 1 podle fáze, součet částky | admin | 93 | 103 | 6 | |
| totéž pro manažera (rozsah obchodů i firem) | manager | 60 | 79 | 6 | |
| přes odkaz: vlastní obchody obchodníka u jeho firem podle fáze | sales | 55 | 59 | 6 | |
| přes odkaz: aktivity obchodů ve fázi Nabídka podle druhu a měsíce | admin | 443 | 457 | 48 | |
| totéž pro obchodníka (rozsah aktivit i obchodů) | sales | 75 | 85 | 32 | |
| přes odkaz: aktivity firem s názvem od Firma 1 za minulé čtvrtletí podle autora | admin | 66 | 73 | 40 | |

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
