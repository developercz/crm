# Partition aktivit

Postup při alertu partition aktivit. Řídí se ADR-140 a ADR-145.

## Jak to funguje

Tabulka `activities.activities` je partitionovaná po kalendářních měsících v UTC. Partition pro aktuální a tři následující měsíce zakládá úloha plánovače `activities.partitions` v procesu API, po startu a pak každou hodinu, jen v jedné replice. Úloha volá funkci `activities.ensure_partitions`, která běží s právy vlastníka schématu, a přesouvá řádky z výchozí partition `activities_default` do partition jejich měsíce. Výchozí partition je jen pojistka, aby zápis nikdy neselhal. V ustáleném stavu je prázdná.

Ukazatele na portu 9000 (`/metrics`):

- `crm_activities_partitions_missing`: chybějící partition v okně aktuálního a tří následujících měsíců.
- `crm_activities_default_partition_rows`: řádky ve výchozí partition, omezené na 10 000.

Alerty `CrmActivitiesPartitionsMissing` a `CrmActivitiesDefaultPartitionRows` v `deploy/base/prometheusrule.yaml` se spustí, když je hodnota větší než nula déle než dvě hodiny, tedy po dvou neúspěšných bězích úlohy. Pravidla platí jen tam, kde Prometheus čte PrometheusRule (otevřený bod v `CLAUDE.md`).

## Postup při alertu

1. V logu `crm-api` hledat záznam „chyba úlohy plánovače“ s polem `job` rovným `activities.partitions`. Text chyby řekne příčinu.
2. Vypršení `lock_timeout` (chyba „canceling statement due to lock timeout“): připojení partition čekalo přes 5 sekund na zámek výchozí partition nebo nadřazené tabulky. Najít dlouhé transakce v `pg_stat_activity` nad `activities.*` a nechat je doběhnout. Úloha to zkusí při dalším běhu. Okno tří měsíců dopředu dává čas.
3. Zkontrolovat, zda modul activities není vypnutý kill switchem (ADR-137). Úlohy vypnutého modulu neběží, nové řádky pak končí ve výchozí partition. Po zapnutí je úloha přesune.
4. Chyba práv (42501) znamená, že role API nemá EXECUTE na funkce. Spustit znovu job `crm-api-migrate`, `grantRuntime` práva nastaví.
5. Řádky ve výchozí partition bez chyby v logu: aktivita s datem mimo okno (ruční zápis do vzdálené minulosti nebo budoucnosti, import bez volání `ensure_partitions`). Úloha je při příštím běhu přesune do nové partition jejich měsíce. Pokud se stav opakuje, hledat zdroj zápisu.
6. Ruční spuštění funkce pod vlastníkem schémat, například pro prosinec 2026 až březen 2027: `SELECT activities.ensure_partitions('2026-12-01', '2027-03-01')`. Vrací počet založených partition. Stav ukáže `SELECT * FROM activities.partition_status()`.

## Nová databáze a přestavba

Přestavbu na partition dělá migrace `activities/0002_partition_activities.sql`, jediná povolená výjimka z aditivních migrací. Podmínkou je značka prostředí databáze, kterou zapíše první běh migrací z proměnné `CRM_DB_ENVIRONMENT` (nastavuje overlay). Se značkou prod přestavba proběhne jen nad prázdnou tabulkou aktivit. Jinak migrace skončí chybou s odkazem na ADR-140 a nic nezmění. Převod produkčních dat by vyžadoval nový ADR.

Přestavba drží výhradní zámek aktivit po celou dobu převodu. Orientačně 200 000 řádků trvá zhruba 4,5 sekundy. Log jobu migrací obsahuje řádek „přestavba aktivit podle ADR-140 v prostředí …: převedeno N aktivit a M klíčů konektorů“, který je součástí přijetí nasazení.
