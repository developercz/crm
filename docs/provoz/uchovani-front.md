# Uchování technických front CRM

Postup pro provoz úklidu technických front a úložišť CRM (ADR-326, ADR-327). Stejné zásady platí pro Marketing, jeho runbook je `docs/marketing/provoz/uchovani-front.md`.

## Co se maže a kdy

Úloha plánovače `platform.housekeeping` běží každých 10 minut pod lease v jednom podu. Maže jen položky v konečném stavu po lhůtě, po dávkách 1 000 řádků v samostatných krátkých transakcích a nejvýš 60 sekund za běh. Zbytek smaže další běh. Dávku vybírá materializovaná CTE s `FOR UPDATE SKIP LOCKED`, takže řádek, se kterým právě pracuje relay nebo doručení webhooku, úklid přeskočí a nečeká na něj.

| Tabulka | Co se maže | Lhůta | Zdroj lhůty |
|---|---|---|---|
| `platform.outbox` | doručené události (`published_at`) bez položky inboxu ve stavu `dead` | 30 dní od doručení | ADR-61, pevná |
| `platform.inbox` | stav `processed` od `processed_at` a uzavřená položka dead letter `closed` od `closed_at` | 30 dní | ADR-61, ADR-327, pevná |
| `platform.idempotency_keys` | všechny klíče | 24 hodin od založení | kontrakt (ADR-142), pevná |
| `platform.quota_daily_usage` | dny | 400 dní | ADR-163, pevná |
| `inbound.events` | zpracované příchozí události bez události v dead letter | 30 dní od zpracování | ADR-61, pevná |
| `webhooks.deliveries` a `webhooks.attempts` | doručení ve stavu `succeeded`, `skipped` a `closed`, pokusy kaskádou | politika `webhook_delivery_retention_days` (výchozí 30) od založení | ADR-218 |

Nikdy se nemaže: položka inboxu ve stavu `dead` ani `failed`, nedoručená událost v outboxu, událost s položkou `dead`, doručení webhooku ve stavu `pending`, `retrying` a `dead`. Dead letter zmizí jen přehráním nebo uzavřením nástrojem replay-cli (`docs/provoz/dead-letter-replay.md`, ADR-135, ADR-158). Uzavřená položka zůstává 30 dní jako stopa a záznam o uzavření s důvodem je trvale v auditu.

Vlastní uchování mají mimo tuto úlohu historie kurzů `fx.daily_runs` (30 dní, ADR-177), oznámení (`notification_retention_days`), historie importů konfigurace (`config_import_retention_days`) a historie vlastních polí (`custom_value_history_retention_days`).

## Metriky

- `crm_retention_deleted_total{table}` počet smazaných položek podle tabulky, čítač v podu, který úlohu spustil.
- `crm_retention_oldest_age_seconds{table}` stáří nejstarší položky v konečném stavu, kterou úklid smí smazat. Položky dead letter se nepočítají.
- `crm_retention_period_seconds{table}` lhůta uchování, u webhooků aktuální hodnota politiky.

Štítek nese jen název tabulky, nikdy data položky.

## Runbooky alertů

### CrmRetentionLagging

Nejstarší smazatelná položka tabulky je o víc než den starší než lhůta déle než hodinu. Úklid neběží, nestíhá nebo se zasekl.

1. Ověřte, že úloha běží: log `chyba úlohy plánovače` s `job=platform.housekeeping` a stopa `job platform.housekeeping` v trasování. Úloha běží pod lease v `platform.job_leases`, prošlý lease převezme další běh.
2. Ověřte, že `crm_retention_deleted_total` tabulky roste. Roste-li a stáří neklesá, úklid nestíhá přírůstek. Zjistěte příčinu přírůstku (například zahlcení událostmi) a velikost tabulky. Rozpočet běhu a dávku nezvyšujte ručně, změna patří do ADR.
3. Neroste-li, hledejte dlouhou transakci, která drží zámky řádků (`pg_stat_activity` se stavem `idle in transaction`), nebo chybu dotazu v logu. Dávka zamčené řádky přeskočí, takže stále stejná nejstarší položka znamená trvale zamčený řádek.
4. U `platform.inbox` a `webhooks.deliveries` ověřte, že existují indexy `inbox_processed`, `inbox_closed` a `webhooks_deliveries_finished` a jsou platné (`pg_index.indisvalid`). Neplatný index po přerušené migraci opraví další běh migrace (ADR-210).
5. Po odstranění příčiny alert skončí, až úklid dožene lhůtu. Nic se nemaže ručně mimo úlohu.

## Vztah k výmazu, obnově ze zálohy a deníkům

- Technická úložiště neobsahují osobní údaje (ADR-142), úklid proto do výmazu nezasahuje a výmaz na úklid nečeká.
- Po obnově ze zálohy se mohou vrátit řádky smazané po okamžiku obnovy. Úklid je smaže znovu při nejbližším běhu, protože podmínky jsou stejné. Deník výmazů v samostatném bucketu úklid nečte ani nemaže (ADR-148).
- Klíč idempotence platí podle kontraktu 24 hodin. Klient, který opakuje zápis později, musí nejdřív ověřit stav záznamu v CRM (`docs/integrace/idempotence.md`).
