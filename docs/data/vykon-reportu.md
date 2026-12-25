# Výkon reportů na syntetických datech

Stav k 25. 12. 2026, větev `feat/reporty-r1-r2`, kontrakt v1.43 (ADR-185). Měření je lokální, v CI neběží.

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

Čas je celé volání API včetně ověření, oprávnění, auditu a popisků, v milisekundách.

| Report | Uživatel | Medián | Nejhorší | Řádků |
|---|---|---|---|---|
| obchody podle fáze, počet a součet částky s přepočtem | admin | 178 | 241 | 6 |
| obchody podle vlastníka a měsíce vzniku, součet částky | admin | 316 | 359 | 970 |
| totéž pro manažera (tým 10 vlastníků) | manager | 129 | 134 | 244 |
| totéž pro obchodníka (vlastní obchody) | sales | 41 | 42 | 24 |
| vyhrané obchody podle měsíce uzavření, skutečná částka s přepočtem k datu uzavření | admin | 84 | 85 | 24 |
| tabulka obchodů seřazená podle částky, 5000 řádků | admin | 136 | 169 | 5000 |
| aktivity podle druhu a měsíce | admin | 622 | 690 | 96 |
| aktivity obchodníka podle druhu a měsíce | sales | 83 | 85 | 96 |
| aktivity za minulé čtvrtletí podle autora | admin | 46 | 48 | 40 |
| aktivity obchodů, hovory za minulý měsíc podle autora | admin | 17 | 22 | 40 |

## Co ukázaly plány

- Filtr rozsahu dat obchodníka a manažera je `owner_id = any(...)`, plán používá `deals_owner` (bitmap index scan). U aktivit `actor_id = any(...)` používá `activities_actor` v každé partition.
- Relativní období `in_period` nad `occurred_at` ořeže partition aktivit už při plánování, čtvrtletí čte čtyři partition místo 27.
- Přepočet měn: dotaz na dvojice měna a datum přepočtu čte jen obchody v jiné měně než cílové a činitele se k řádkům připojí levým spojením (merge join) s tabulkou `unnest`, v měření 1224 dvojic měna a den. Přepočet tak report prodlouží o desítky milisekund.
- Souhrn přes celou tabulku (admin nad všemi aktivitami) čte všechny řádky paralelním sekvenčním čtením, řazení pro seskupení se při `work_mem` 4 MB rozlije na disk (kolem 9 MB na proces). Index tu nepomůže, protože report potřebuje všechny řádky. Zrychlit ho může jen větší `work_mem` pro roli reportů nebo čtecí replika.
- Celkový součet je samostatný dotaz ve stejném snímku, u souhrnu nad celou tabulkou proto report čte tabulku dvakrát.

## Závěr

- R2 nepřidává žádný index. Rozsah dat a období používají stávající indexy a partition, souhrny přes všechno index nepotřebují.
- Pilot pro 10 uživatelů a rozšíření na 100 uživatelů repliku nepotřebují. Nejhorší report je pod 0,7 s při stropu času 10 s. Samostatný pool reportů (`REPORTS_POOL_MAX`, výchozí 3) omezuje souběh, takže reporty nevyčerpají spojení běžných operací.
- Repliku zapnout, když p95 reportů v provozu překročí jednotky sekund nebo když reporty znatelně zatíží primární databázi. Postup je v `docs/provoz/reporty.md`.
- Pokud provoz ukáže častý souhrn nad celou tabulkou aktivit, zvážit pro roli reportů `work_mem` 16 MB (`ALTER ROLE ... SET work_mem` na replice) místo indexů.
