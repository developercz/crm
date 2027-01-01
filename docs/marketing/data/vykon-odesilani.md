# Výkon odesílání a předání do CRM

Stav k 1. 1. 2027, větev `feat/marketing-m13-provoz`, kontrakt Marketingu v0.8 (ADR-324, ADR-325). Měření je lokální, v CI neběží.

## Jak měření spustit

```
TEST_DATABASE_URL=postgres://<superuživatel>@127.0.0.1:5432/postgres TEST_REDIS_URL=redis://127.0.0.1:6379 PERF_REPORT=/tmp/vykon-odesilani.txt pnpm --filter @crm/marketing-api perf:delivery
```

Každý test si založí vlastní databázi s migracemi a aplikační rolí bez BYPASSRLS, po běhu ji smaže. Výsledky vypíše na standardní výstup a s `PERF_REPORT` je připojí do souboru. Samotný test se spustí filtrem souboru (`perf/delivery.perf.ts`, `perf/handover.perf.ts`).

- `perf/delivery.perf.ts` založí odběratele se souhlasem a 2 % bez souhlasu, šablonu, segment a kampaň, naplánuje ji a úlohou `campaigns.dispatch` udělá snímek příjemců. Mezi snímkem a odesláním 1 % odběratelů odvolá souhlas a 1 % adres se potlačí. Pak dispečery brány odesílání (jako pody workeru) posílají přes skutečnou bránu odchozích volání nad Valkey a falešného poskytovatele `perf/perf-transport.ts`. Nahřívání vypíná politika `warmup_daily_limits []` přes `PATCH /v1/settings/policies`. Proměnné `PERF_MESSAGES` (100 000), `PERF_RATE` rychlost účtu poskytovatele za sekundu (1 000), `PERF_LATENCY_MS` (20), `PERF_WORKERS` (2), `DELIVERY_CONCURRENCY`, `DELIVERY_BATCH` a `DELIVERY_BUDGET_MS` jako v provozu.
- `perf/handover.perf.ts` založí odběratele nad prahem s čekajícím předáním a zprávou `scoring.handover` v outboxu. Workery (jako pody) je zpracují skutečným klientem CRM přes HTTP proti falešnému CRM `perf/fake-crm-server.ts` s kvótou integračního klienta jako CRM (ADR-216): token bucket, 429 s Retry-After a hlavičky `RateLimit-Policy` a `RateLimit`. Proměnné `PERF_HANDOVERS` (3 000), `PERF_CRM_PER_MINUTE` (600), `PERF_CRM_BURST` (120), `PERF_CRM_LATENCY_MS` (20), `PERF_WORKERS` (2) a `PERF_CRM_GATEWAY=0` pro srovnání s voláním CRM mimo bránu.

Prostředí: 2 vCPU, 8 GB RAM, Postgres 16 s výchozí konfigurací, Valkey (redis-server 7) bez persistence, Node.js 22 v jednom procesu pro všechny dispečery. Aplikace, Postgres i Valkey sdílí tytéž dva procesory, čísla jsou proto dolní odhad.

## Odeslání 100 000 zpráv kampaně

| Měření | Výsledek |
|---|---|
| Založení 102 000 odběratelů se souhlasy | 4,4 s |
| Snímek příjemců a zařazení 100 000 zpráv do brány | 65 s, 1 540 zpráv za sekundu |
| Odeslání (2 dispečery, souběh 4, dávka 50, latence poskytovatele 20 ms, limit účtu 1 000 za sekundu) | 837 s |
| Propustnost brány | 117 zpráv za sekundu, po celou dobu stejná bez ohledu na délku fronty |
| Odesláno | 98 000 |
| Přeskočeno bez souhlasu (odvolání po snímku) | 1 000, přesně podle změny |
| Přeskočeno potlačených (po snímku) | 1 000, přesně podle změny |
| Duplicity u poskytovatele | 0 |
| Doba od zařazení po přijetí poskytovatelem | medián 444 s, p95 852 s, p99 891 s (pořadí ve frontě 100 000 zpráv) |
| Sběr metrik včetně ukazatelů z databáze s plnou frontou | medián 210 ms, nejvýš 472 ms (časový limit sběru 10 s) |

Průběh fronty: 100 000, po 105 s 84 250, po 315 s 57 250, po 524 s 33 400, po 730 s 11 150, po 837 s prázdná.

### Dodržení limitu účtu

Stejný test s `PERF_MESSAGES=1500 PERF_RATE=14` (výchozí limit nového produkčního účtu SES): 1 470 zpráv za 134 s, tedy 11 zpráv za sekundu. Hromadný proud nechá transakčním zprávám rezervu `delivery_transactional_reserve_percent` (bucket bulk je 11 ze 14 za sekundu), limit účtu se nepřekročí. Sběr metrik medián 35 ms.

### Kde je strop

Brána odesílání úzkým hrdlem není. Propustnost 117 zpráv za sekundu na 2 vCPU (přes 400 000 za hodinu) je nad limity účtů SES, které se u nových účtů pohybují v jednotkách až desítkách zpráv za sekundu, skutečný strop tedy dává limit poskytovatele. Stopa OpenTelemetry jednoho odeslání ukazuje 27 dotazů do Postgresu ve dvou transakcích (kontrola výmazu a zámku, souhlasu a účelu, potlačení, stropu zpráv na odběratele se zámkem, složení obsahu z připnuté verze šablony, identifikace odesílatele a atributů, zápis výsledku a vyrovnání příjemce kampaně). Procesory byly po celou dobu z velké části vytížené aplikací a Postgresem (kolem 75 %). Kdyby limit poskytovatele v budoucnu překročil propustnost, další krok je přidat pod workeru (fronta se dělí přes SKIP LOCKED) a teprve potom skládat obsah kampaně jednou na dávku místo na zprávu, což by byla změna ADR-286.

## Předání do CRM

### Před opravou (volání CRM mimo bránu, `PERF_CRM_GATEWAY=0`)

3 000 předání, kvóta CRM 600 za minutu s kapacitou 120, ideální doba podle kvóty 288 s.

| Měření | Výsledek |
|---|---|
| Doba | 435 s |
| Volání CRM | 10 935, z toho 7 935 odpovědí 429 (3,65 volání na lead) |
| Pokusy v outboxu | průměr 3,65, nejvýš 5 |
| Doba předání | medián 156 s, p95 392 s, p99 415 s |

Každá položka po 429 spotřebovala pokus a dostala exponenciální odstup, další položky dál volaly CRM, které je odmítalo. Průběh měl dlouhé prodlevy (mezi 205 a 285 s přibylo jen 64 předání). Při delším omezení by předání došla k `outbox_max_attempts` a skončila v dead letter.

### Po opravě (ADR-324)

Volání CRM jdou přes bránu odchozích volání systémem `crm`: Retry-After a vyčerpaná kvóta z hlaviček RateLimit jsou sdílené čekání ve Valkey pro všechny pody a 429 je odklad bez započítání pokusu.

| Měření | 3 000 předání, kvóta 600 za minutu | 10 000 předání, kvóta 3 000 za minutu a kapacita 300 |
|---|---|---|
| Ideální doba podle kvóty | 288 s | 194 s |
| Doba | 291 s | 196 s |
| Volání CRM | 3 225, z toho 225 odpovědí 429 | 10 000, žádná 429 |
| Volání na lead | 1,08 | 1,00 |
| Pokusy v outboxu | průměr 1, nejvýš 1 | průměr 1, nejvýš 1 |
| Odklad bez volání (pokus se nezapočítal) | 225 | 0 |
| Doba předání | medián 139 s, p95 273 s, p99 286 s | medián 94 s, p95 184 s, p99 192 s |
| Duplicitní lead podle klíče idempotence | 0 | 0 |
| Dead letter | 0 | 0 |

Zbylé odpovědi 429 v prvním běhu vznikají souběhem dvou workerů na hraně kvóty, brána po nich počká a položky se odloží bez pokusu. Kritéria ADR-325 (nejvýš 1,1 volání na lead, doba nejvýš 1,2krát ideální, žádný dead letter ani duplicitní lead) běh splnil.

## Co měření nepokrývá

- Skutečné Amazon SES a SNS (limity účtu, latence, události) a skutečné CRM s vlastní databází. Měření v produkčním prostředí je mimo tým.
- Více podů workeru ve více procesech. Dispečery i workery běží v jednom procesu Node.js se sdíleným poolem databáze, sdílený stav limitu je ve Valkey stejně jako v provozu.
- Složení zpráv řad a kampaní s měřením (pixel a osobní přesměrování). Šablona testu nemá účel měření.
