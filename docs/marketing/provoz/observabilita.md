# Observabilita Marketingu

Co Marketing měří, jak se trasuje, jaká má SLO a co dělat při alertech SLO. Řídí se plánem Marketingu (oddíl 15), ADR-161 (povolený seznam atributů), ADR-164 (SLO API CRM) a ADR-320 až ADR-325 (čekají na schválení vlastníkem). Provozní alerty mají runbooky v tematických dokumentech, přehled je na konci.

## Metriky

Metriky jsou na portu 9000 (`/metrics`) každého podu mimo trasy kontraktu. Sbírá je PodMonitor `marketing` (`deploy/marketing/base/podmonitor.yaml`) každých 30 s se štítkem `job` podle `app.kubernetes.io/name` (`marketing-api`, `marketing-public`, `marketing-inbound`, `marketing-worker`).

### Pravidla

- **Povolený seznam štítků.** Klíč štítku musí být v `ALLOWED_LABELS` (`apps/marketing-api/src/platform/metrics.ts`) a metrika ho musí deklarovat předem. Jiný klíč je chyba programu a metrika nevznikne. Každý povolený klíč má omezený výčet hodnot daný kódem: operationId kontraktu, druh zprávy, proud, kód chyby poskytovatele, název úlohy nebo smyčky, stav. Žádný klíč nenese adresu, id odběratele, id tenanta, id záznamu CRM, URL, IP ani text chyby.
- **Hodnoty.** Hodnota štítku, která nemá tvar kódu (písmena, číslice, `_ . : + -`, nejvýš 64 znaků), vypadá jako UUID, IP adresa nebo URL, se nahradí hodnotou `invalid`. Osobní údaj se tak do metriky nedostane ani chybou volajícího.
- **Kardinalita.** Jedna metrika má nejvýš 200 řad. Další kombinace štítků se sečtou do řady s hodnotami `overflow`.
- **Ukazatele z databáze** (fronty, stavy, dead letter, RLS, předání, řady) vystavuje jen proces worker, aby sběr podů api, public a inbound nečetl databázi přes všechny tenanty. Jsou to souhrny nebo nejhorší hodnoty přes tenanty bez štítku tenanta, detail tenanta je v API (`GET /v1/delivery/status`, přehled Skórování). Pool databáze a Valkey hlásí každý proces sám za sebe. Selhání čtení ukazatele řadu vynechá a zvýší `marketing_metrics_read_errors_total`.
- Test `apps/marketing-api/test/metrics-allowlist.test.ts` ověřuje povolený seznam, strop řad, nahrazení hodnot, shodu katalogu metrik s tabulkami níže a to, že po přihlášení, odeslání a odhlášení žádná řada nenese adresu, token, IP ani UUID.

### Metriky procesů

| Metrika | Typ | Štítky | Význam |
|---|---|---|---|
| `marketing_access_token_rejected_total` | counter | žádné | Odmítnuté přístupové tokeny s platností nad limit |
| `marketing_consent_changes_total` | counter | `action`, `channel` | Změny souhlasu podle akce a kanálu |
| `marketing_crm_attribute_values_total` | counter | `outcome`, `code` | Převod hodnot polí CRM na atributy podle výsledku a kódu varování, bez hodnot |
| `marketing_crm_requests_total` | counter | `method`, `status` | Volání veřejného API CRM podle metody a stavu (třída 2xx, 4xx, 5xx, přesně 429 a error bez odpovědi), ADR-321 |
| `marketing_crm_sync_total` | counter | `kind`, `outcome` | Synchronizace s CRM podle druhu a výsledku |
| `marketing_delivery_deduplicated_total` | counter | `kind` | Zprávy, které brána odesílání nezařadila podruhé podle dedupe_key (ADR-276) |
| `marketing_delivery_frequency_capped_total` | counter | `window` | Obchodní sdělení odložená stropem zpráv na odběratele podle okna (ADR-309) |
| `marketing_delivery_provider_duration_seconds` | histogram | `stream` | Doba volání poskytovatele při odeslání zprávy včetně čekání v bráně odchozích volání podle proudu |
| `marketing_delivery_send_delay_seconds` | histogram | `stream` | Doba od zařazení zprávy do brány odesílání po přijetí poskytovatelem podle proudu, u hromadných včetně záměrných odkladů (ADR-320) |
| `marketing_delivery_uncertain_resent_total` | counter | žádné | Nejisté zprávy vrácené do fronty po lhůtě bez události send (ADR-276) |
| `marketing_delivery_warmup_transitions_total` | counter | `to`, `reason` | Změny stavu hromadného odesílání podle cílového stavu a důvodu (ADR-278) |
| `marketing_erasure_requests_total` | counter | `outcome` | Žádosti o výmaz v Marketingu podle výsledku |
| `marketing_form_submissions_total` | counter | `outcome` | Odeslání formulářů podle výsledku, bez adresy a formuláře |
| `marketing_http_request_duration_seconds` | histogram | `process`, `operation` | Doba odpovědi podle procesu a operace |
| `marketing_http_requests_total` | counter | `process`, `operation`, `status` | Odpovědi API podle procesu, operace a stavového kódu |
| `marketing_inbound_requests_total` | counter | `source`, `outcome`, `reason` | Příchozí webhooky podle zdroje a výsledku |
| `marketing_job_runs_total` | counter | `job`, `outcome` | Běhy úloh workeru podle úlohy a výsledku |
| `marketing_journal_writes_total` | counter | `journal`, `outcome` | Zápisy do deníků souhlasů a výmazů podle deníku a výsledku |
| `marketing_messages_total` | counter | `kind`, `stream`, `outcome` | Zprávy podle druhu a výsledku |
| `marketing_metrics_read_errors_total` | counter | `metric` | Ukazatele, jejichž čtení při sběru selhalo, podle metriky |
| `marketing_outbound_requests_total` | counter | `system`, `pool`, `status` | Odchozí volání brány podle systému, poolu a třídy stavu |
| `marketing_outbound_throttled_total` | counter | `system`, `source` | Zdržení odchozích volání bránou podle systému a zdroje limitu |
| `marketing_outbound_wait_seconds` | histogram | `system`, `pool` | Čekání odchozích volání na token a semafor podle systému a poolu |
| `marketing_provider_account_errors_total` | counter | `code` | Chyby účtu poskytovatele (pozastavení, přístup, konfigurační sada) podle kódu |
| `marketing_provider_event_delay_seconds` | histogram | `type` | Zpoždění zpracování události poskytovatele od jejího vzniku u poskytovatele podle typu (ADR-320) |
| `marketing_provider_events_total` | counter | `type` | Zpracované události poskytovatele e-mailu podle typu, bez adres (ADR-275) |
| `marketing_provider_limit` | gauge | `kind` | Limity účtu poskytovatele z posledního čtení (per_second, daily, sent_24h) |
| `marketing_queue_processed_total` | counter | `queue`, `type`, `outcome` | Zpracované položky inboxu a outboxu podle fronty, typu a výsledku |
| `marketing_quota_backend_fallback_total` | counter | žádné | Rozhodnutí kvóty lokálně při nedostupném Valkey |
| `marketing_scoring_crm_writes_total` | counter | `outcome` | Zápisy skóre do polí CRM spravovaných integrací podle výsledku (ADR-313) |
| `marketing_scoring_handover_duration_seconds` | histogram | `mode` | Doba od požadavku na předání do potvrzení zápisu v CRM podle způsobu (ADR-320) |
| `marketing_scoring_handovers_total` | counter | `mode`, `outcome` | Předání do CRM podle způsobu (create, update) a výsledku nebo kódu zablokování (ADR-313) |
| `marketing_scoring_points_total` | counter | `source`, `outcome` | Záznamy bodů skóre podle zdroje a výsledku (awarded, capped, duplicate), bez odběratelů (ADR-310) |
| `marketing_scoring_resets_total` | counter | `reason` | Vynulování skóre podle důvodu (ADR-314) |
| `marketing_sequence_runs_total` | counter | `event`, `reason` | Vstupy do řad a konce běhů podle události a důvodu, bez odběratelů (ADR-302, ADR-304) |
| `marketing_sequence_steps_total` | counter | `kind`, `outcome` | Proběhlé kroky řad podle druhu a výsledku (ADR-305) |
| `marketing_tracking_detached_total` | counter | žádné | Zprávy odpojené od odběratele odvoláním souhlasu s měřením nebo výmazem (ADR-295) |
| `marketing_tracking_events_total` | counter | `type`, `classification` | Zapsané události měření podle typu a označení human, machine, suspected_bot (ADR-294) |
| `marketing_tracking_instrumented_total` | counter | `kind` | Zprávy s měřením podle druhu, jen se souhlasem s měřením (ADR-292) |
| `marketing_tracking_rejected_total` | counter | `reason` | Odmítnuté tokeny a odkazy měření podle důvodu (ADR-293) |
| `marketing_tracking_retention_total` | counter | `action` | Zprávy shrnuté a smazané podle uchování (ADR-296) |
| `marketing_tracking_signals_total` | counter | `type`, `signal` | Signály rozpoznání strojových událostí podle typu události a signálu (ADR-294) |
| `marketing_tracking_skipped_total` | counter | `type`, `reason` | Nezapsané události měření podle typu a důvodu (odpojená zpráva, bez souhlasu, kvóta, chyba) |
| `marketing_worker_loop_duration_seconds` | histogram | `loop` | Doba jednoho průchodu smyčky workeru podle smyčky |
| `marketing_worker_loop_last_success_timestamp_seconds` | gauge | `loop` | Čas posledního dokončeného průchodu smyčky workeru v sekundách epochy podle smyčky (ADR-322) |
| `marketing_worker_loop_runs_total` | counter | `loop`, `outcome` | Průchody smyček a plánovače workeru podle smyčky a výsledku (ADR-321) |

### Ukazatele z databáze (proces worker) a stav podu

| Metrika | Typ | Štítky | Význam |
|---|---|---|---|
| `marketing_dead_letter_items` | gauge | `queue`, `type` | Položky inboxu a outboxu ve stavu dead podle fronty a typu položky, nulová řada type none drží graf spojitý (ADR-135) |
| `marketing_queue_pending` | gauge | `queue` | Splatné položky inboxu a outboxu čekající na zpracování |
| `marketing_queue_oldest_seconds` | gauge | `queue` | Stáří nejstarší splatné položky inboxu a outboxu |
| `marketing_db_rls_problems` | gauge | `kind` | Tabulky bez vynucené RLS a politiky tenanta (table) a aplikační role se superuživatelem nebo BYPASSRLS (role), správně 0 |
| `marketing_db_pool_connections` | gauge | `state` | Spojení poolu Postgresu v podu: total, idle, waiting (čekající požadavky) a max (strop DATABASE_POOL_MAX) |
| `marketing_valkey_available` | gauge | `client` | Dostupnost Valkey v podu pro kvóty veřejných operací (quota) a bránu odchozích volání (outbound) |
| `marketing_delivery_queue_messages` | gauge | `stream`, `status` | Zprávy ve frontě brány odesílání podle proudu a stavu queued, sending, uncertain |
| `marketing_delivery_queue_oldest_seconds` | gauge | `stream` | Stáří nejstarší splatné zprávy ve frontě podle proudu |
| `marketing_delivery_bulk_state` | gauge | `state` | Počet tenantů podle stavu hromadného odesílání active, slowed, paused |
| `marketing_delivery_reputation_rate` | gauge | `kind` | Nejvyšší míra trvalých odrazů a stížností v procentech za okno reputace |
| `marketing_sender_domain_ok` | gauge | `stream`, `check` | Stav odesílacích domén u poskytovatele, 1 v pořádku |
| `marketing_delivery_warmup` | gauge | `measure` | Den plánu nahřívání (day) a vyčerpaný podíl dnešního stropu (usage_ratio) |
| `marketing_sequence_steps_due` | gauge | `measure` | Splatné kroky řad bez lease (count) a stáří nejstaršího (oldest_seconds) |
| `marketing_scoring_handovers_open` | gauge | `state`, `code` | Předání do CRM ve stavu pending, blocked a failed podle kódu z ADR-313 |
| `marketing_scoring_handover_pending_oldest_seconds` | gauge | žádné | Stáří nejstaršího čekajícího předání od požadavku |
| `marketing_erasure_requests_overdue` | gauge | žádné | Čekající žádosti o výmaz po lhůtě erasure_request_due_days (ADR-270) |

## Trasování OpenTelemetry

Marketing vytváří spany bez automatické instrumentace stejnou implementací jako CRM (`docs/provoz/observabilita-slo.md`), sdíleným balíčkem `@crm/tracing` v `packages/tracing` (ADR-330). Aplikace nesmí importovat jedna druhou (ADR-222, ADR-246), sdílí jen balíček. `apps/marketing-api/src/platform/tracing.ts` jen definuje službu `marketing-api`, prefix `marketing.` a vlastní klíče atributů Marketingu (`MARKETING_SPAN_ATTRIBUTES`).

| Span | Druh | Název | Atributy |
|---|---|---|---|
| Požadavek api, public a inbound | SERVER | `POST /v1/public/forms/:form_key/submissions` (metoda a šablona trasy) | `http.request.method`, `http.route`, `http.response.status_code`, `url.scheme`, `network.protocol.version`, `marketing.process`, `marketing.operation_id`, `marketing.correlation_id`, `marketing.problem`, `error.type` |
| Dotaz do Postgresu | CLIENT | `SELECT delivery.suppressions` | `db.system.name`, `db.operation.name`, `db.collection.name`, `db.response.status_code`, `server.address`, `server.port` |
| Odchozí HTTP (fetch do CRM a Keycloaku, node:https brány k SES a SNS, S3 deníků) | CLIENT | `POST` | `http.request.method`, `server.address`, `server.port`, `url.scheme`, `http.response.status_code`, `error.type` |
| Položka outboxu a inboxu | CONSUMER | `process scoring.handover` | `messaging.*` s technickým id položky, odkaz na span, který položku zařadil |
| Odeslání zprávy bránou odesílání | CONSUMER | `send campaigns.message` | `messaging.*` s id zprávy, `marketing.delivery.stream`, `marketing.delivery.kind`, `marketing.delivery.outcome`, odkaz na span modulu, který zprávu zařadil |
| Úloha plánovače | INTERNAL | `job campaigns.dispatch` | `marketing.job.name` |

- Stopa přes worker a bránu odesílání: zpráva outboxu (`platform.outbox.traceparent`) a zpráva brány (`delivery.outgoing.traceparent`) nesou traceparent požadavku nebo zpracování, které je zařadilo. Zpracování je samostatná stopa s odkazem (link), takže z přihlášení formulářem jde dojít k odeslání potvrzovacího e-mailu a naopak. Sloupce mají kontrolu tvaru W3C a nic jiného nenesou.
- Kontroly souhlasu, zámku, výmazu, potlačení a stropu zpráv jsou dotazy pod spanem odeslání, volání poskytovatele je jeho potomek přes bránu odchozích volání.
- Span požadavku navazuje na hlavičku `traceparent`. Baggage se nepřijímá ani neposílá. Veřejný host má token v dotazu, proto span nese jen šablonu trasy.
- JSON log nese `trace_id` a `span_id`. Chyba ve spanu je jen `error.type`, text výjimky se nezapisuje.
- Atributy jsou jen z povoleného seznamu `SPAN_ATTRIBUTES`: společné klíče balíčku a vlastní klíče s prefixem `marketing.`. Klíč bez prefixu, společný klíč nebo duplikát v seznamu aplikace zastaví start (ADR-331). Kód chyby v `error.type` má tvar písmen, číslic, tečky, podtržítka a pomlčky, kód s dvojtečkou se nezapíše (ADR-332). Test `apps/marketing-api/test/tracing.test.ts` projde přihlášení až po odeslání potvrzení a ověří odkaz mezi stopami a to, že žádný span nenese adresu, token formuláře ani id tenanta.
- Konfigurace je stejná jako v CRM: `OTEL_EXPORTER_OTLP_ENDPOINT`, jen `http/protobuf`, vzorkování `OTEL_TRACES_SAMPLER`, `OTEL_SDK_DISABLED=true` vypne. Bez adresy sběrače se neexportuje, kontext a id v logu běží dál. Base nastavuje `OTEL_SERVICE_NAME` podle procesu.

## SLO

| SLO | Cíl za 30 dní | SLI | Rozpočet | Alerty |
|---|---|---|---|---|
| API (proces api) | 99,5 % | odpovědi bez 5xx z `marketing_http_requests_total`, bez `operation="unmatched"` | 0,5 % | MarketingApiErrorBudgetBurnFast (critical), MarketingApiErrorBudgetBurnSlow |
| Veřejný host (formuláře a odhlášení) | 99,9 % | totéž pro `process="public"` | 0,1 % | MarketingPublicErrorBudgetBurnFast (critical), MarketingPublicErrorBudgetBurnSlow |
| Odeslání transakčních zpráv | 99 % do 5 minut | `marketing_delivery_send_delay_seconds` proudu transactional s košem 300 s | 1 % | MarketingTransactionalSendSloBurn |
| Zprávy bez selhání | 99,9 % | `marketing_messages_total` sent proti dead, přeskočení pro souhlas nebo potlačení není chyba | 0,1 % | MarketingDeliveryFailureSloBurn |
| Doručení událostí poskytovatele | 99 % do 15 minut | `marketing_provider_event_delay_seconds` od vzniku u poskytovatele po zpracování ve workeru s košem 900 s | 1 % | MarketingProviderEventsSloBurn |
| Předání do CRM | 99 % do hodiny | `marketing_scoring_handover_duration_seconds` od požadavku po zápis v CRM s košem 3600 s | 1 % | MarketingHandoverSloBurn |

- 4xx včetně 429 chybou nejsou. Marketing nemá kill switche modulů, proto se z 5xx nic nevyjímá. 503 `journal-unavailable` je chyba, protože deník je vlastní úložiště Marketingu, a 503 `segment-timeout` také, protože ukazuje přetíženou databázi.
- Požadavek „odhlášení do 60 sekund pro 99,9 % požadavků“ z plánu plní synchronní zápis odhlášení. Hlídá ho SLO veřejného hostu a `marketing_http_request_duration_seconds` operací odhlášení.
- Pravidla jsou v `deploy/marketing/base/prometheusrule-slo.yaml`. Záznamy `marketing:http_error_ratio:rate<okno>` pro okna 5m až 30d podle procesu, `marketing:http_error_budget_remaining:ratio30d` a `marketing:<sli>:ratio_rate<okno>` pro SLO zpoždění. Okno 30 dní vyžaduje retenci Promethea aspoň 30 dní.
- Alerty jsou multi-window multi-burn-rate jako u CRM: rychlé 14,4x za 1 h a 5 min nebo 6x za 6 h a 30 min, pomalé 3x za 1 den a 2 h nebo 1x za 3 dny a 6 h.
- Metrika vzniká v aplikaci, pod, který neodpovídá, v ní chybí. Úplný výpadek hlídají `MarketingTargetsDown` a `MarketingTargetsMissing` (`provoz.md`).

## Runbooky alertů SLO

### MarketingApiErrorBudgetBurnFast

API rychle spaluje rozpočet chyb, při trvání se SLO poruší do hodin.

1. **Rozsah.** `sum by (operation, status) (rate(marketing_http_requests_total{namespace="<ns>",process="api",status=~"5.."}[15m]))` ukáže operace a stavové kódy.
2. **Log a stopa.** Log API má záznam `neočekávaná chyba` s `err` bez osobních údajů a s `trace_id`. Stopa ukáže pomalý nebo selhávající dotaz (`db.response.status_code` je SQLSTATE) nebo odchozí volání.
3. **Závislosti.** Databáze (`/readyz` vrací 503, `MarketingDbPoolSaturated`), Keycloak realmu marketing (JWKS), úložiště deníků (`MarketingJournalWriteFailing`). Chyby po nasazení řeší vrácení nasazení.
4. Po vyřešení krátké okno alert ukončí do několika minut. Zbývající rozpočet je `marketing:http_error_budget_remaining:ratio30d`.

### MarketingApiErrorBudgetBurnSlow

API pomalu spaluje rozpočet, typicky jedna operace selhává trvale v malém podílu. Postup jako u rychlého spalování, bez nutnosti zásahu mimo pracovní dobu. Při porušeném SLO dostanou opravy spolehlivosti přednost před novými funkcemi, rozhoduje vlastník.

### MarketingPublicErrorBudgetBurnFast

Formuláře nebo odhlášení selhávají. Nedostupné odhlášení porušuje požadavky Gmailu a Yahoo i zákon, řešte okamžitě.

1. `sum by (operation, status) (rate(marketing_http_requests_total{namespace="<ns>",process="public",status=~"5.."}[15m]))`. Operace `oneClickUnsubscribe` a `unsubscribe` mají přednost.
2. 503 z odhlášení znamená nedostupný deník souhlasů, postup `provoz.md#marketingjournalwritefailing`.
3. Stav podů `kubectl -n <ns> get pods -l app.kubernetes.io/name=marketing-public`, databáze a Valkey (kvóty veřejných operací běží při výpadku Valkey lokálně, `MarketingQuotaBackendDown`).

### MarketingPublicErrorBudgetBurnSlow

Veřejný host pomalu spaluje rozpočet 0,1 %. Postup jako u rychlého spalování. Opakovaná jednotlivá chyba formuláře může pocházet z neplatného těla, které aplikace neumí odmítnout jako 4xx, je to chyba k opravě v kódu.

### MarketingTransactionalSendSloBurn

Potvrzovací e-maily (double opt-in) odchází později než 5 minut od zařazení. Odběratel potvrzení nedostane včas a formulář ztrácí konverzi.

1. `histogram_quantile(0.95, sum by (le) (rate(marketing_delivery_send_delay_seconds_bucket{stream="transactional"}[15m])))` a `marketing_delivery_queue_oldest_seconds{stream="transactional"}`.
2. Dispečer běží (`MarketingWorkerStalled` pro smyčku `delivery.dispatch`), blokace po obnově (`sending_gate`), chyba účtu poskytovatele (`MarketingProviderAccountError`).
3. Limit poskytovatele: `marketing_outbound_wait_seconds{system="ses",pool="realtime"}` a `marketing_outbound_throttled_total{system="ses"}`. Transakční zprávy mají rezervu `delivery_transactional_reserve_percent`, při trvalém čekání zvýšit limit účtu SES nebo rezervu.
4. Postup fronty v `doruceni.md#marketingtransactionalqueuestuck`.

### MarketingDeliveryFailureSloBurn

Víc zpráv než rozpočet končí ve stavu failed po vyčerpání `delivery_max_attempts`. Kód je v `delivery.outgoing.last_error_code`, po odstranění příčiny postup `doruceni.md#marketingdeliveryfailed`. Typicky dlouhý výpadek poskytovatele nebo sítě (egress na `email.eu-central-1.amazonaws.com`).

### MarketingProviderEventsSloBurn

Události poskytovatele (odrazy, stížnosti, doručení) se zpracují později než 15 minut od vzniku. Reputace se pak počítá ze starých dat a potlačení odrazů přichází pozdě.

1. Host inbound přijímá (`marketing_inbound_requests_total{source="provider"}`, `MarketingProviderEventsRejected`).
2. Inbox ve workeru nestíhá: `marketing_queue_oldest_seconds{queue="inbox"}`, `MarketingQueueBacklog`, `MarketingWorkerStalled` pro smyčku `queue`.
3. Zpoždění u poskytovatele: SNS opakuje doručení podle politiky odběru. Po výpadku hostu inbound zpoždění odezní samo, zprávy starší než `provider_event_max_age_seconds` host odmítne (`doruceni.md`).

### MarketingHandoverSloBurn

Předání do CRM trvají déle než hodinu. Obchodník dostane lead pozdě.

1. `marketing_crm_requests_total` podle stavu: podíl 429 ukazuje vyčerpanou kvótu klienta marketing v CRM (`skore.md#marketingcrmthrottled`), 5xx a error nedostupné CRM.
2. `marketing_scoring_handover_pending_oldest_seconds` a `marketing_queue_oldest_seconds{queue="outbox"}`.
3. Postup v `skore.md#marketinghandoverdelayed`.

## Přehled alertů

| Alert | Severity | Runbook |
|---|---|---|
| MarketingApiErrorBudgetBurnFast, MarketingPublicErrorBudgetBurnFast | critical | tento dokument |
| MarketingApiErrorBudgetBurnSlow, MarketingPublicErrorBudgetBurnSlow, MarketingTransactionalSendSloBurn, MarketingDeliveryFailureSloBurn, MarketingProviderEventsSloBurn, MarketingHandoverSloBurn | warning | tento dokument |
| MarketingJournalWriteFailing, MarketingTargetsDown, MarketingTargetsMissing, MarketingWorkerStalled, MarketingDbRlsViolation | critical | `provoz.md` |
| MarketingDbPoolSaturated, MarketingQuotaBackendDown, MarketingOutboundBackendDown, MarketingMetricsReadErrors, MarketingDeadLetter, MarketingQueueBacklog, MarketingCrmSyncFailing | warning | `provoz.md` |
| MarketingAccessTokenLifetimeRejected | critical | `identita.md` |
| MarketingErasureRequestOverdue | warning | `vymaz.md` |
| MarketingComplaintRateCritical, MarketingBulkSendingPaused, MarketingTransactionalQueueStuck, MarketingProviderAccountError | critical | `doruceni.md` |
| MarketingComplaintRateHigh, MarketingBounceRateHigh, MarketingBulkQueueStalled, MarketingDeliveryUncertain, MarketingDeliveryFailed, MarketingProviderEventsRejected, MarketingSenderDomainUnhealthy | warning | `doruceni.md` |
| MarketingSequenceStepsDelayed | warning | `rady.md` |
| MarketingHandoverDeadLetter, MarketingHandoverRejected, MarketingHandoverDelayed, MarketingHandoverBlocked, MarketingCrmThrottled | warning | `skore.md` |

Každý alert má anotaci `runbook` s cestou k souboru a `runbook_url` s odkazem na oddíl pojmenovaný jako alert. `deploy/check-marketing.py` v CI ověří, že soubor i oddíl existují, a spustí `promtool check rules` a jednotkové testy `deploy/prometheus/marketing/*-test.yaml` (doručení, platforma, fronty, řady, předání a SLO). Severity critical patří na pohotovost, warning do kanálu týmu (návrh ADR-322, směrování nastavuje Alertmanager mimo repozitář).

## Zátěžový test

Odeslání 100 000 zpráv a předání do CRM proti falešnému CRM s 429 měří `pnpm --filter @crm/marketing-api perf:delivery` jen lokálně. Postup a výsledky jsou v `docs/marketing/data/vykon-odesilani.md` (ADR-325).

## Mimo repozitář

- Prometheus Operator, který vybírá PodMonitor a PrometheusRule z namespace Marketingu, s retencí aspoň 30 dní. Bez něj alerty neplatí. Ověřit, že pravidla `marketing` a `marketing-slo` jsou načtená (`/api/v1/rules`).
- Alertmanager: směrování podle `severity` (critical na pohotovost, warning do kanálu týmu) a šablona upozornění s `runbook_url`. Cíle a příjemci jsou otevřený bod.
- Sběrač OpenTelemetry (OTLP HTTP na portu 4318) v namespace `monitoring` a `OTEL_EXPORTER_OTLP_ENDPOINT` v overlay. NetworkPolicy Marketingu propouští port 4318 do namespace `monitoring`.
