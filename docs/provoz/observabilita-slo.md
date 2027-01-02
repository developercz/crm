# Observabilita a SLO

Co API CRM měří, jak se trasuje, jak je definované SLO dostupnosti 99,5 % a co dělat při alertu. Řídí se CLAUDE.md (Observabilita), ADR-103, ADR-116, ADR-128, ADR-130, ADR-132, ADR-142 a návrhem ADR na konci dokumentu.

## Co se měří

Metriky jsou na portu 9000 (`/metrics`) každého podu API, mimo trasy kontraktu (ADR-103). Sbírá je PodMonitor `crm-api` (`deploy/base/podmonitor.yaml`) každých 30 s se štítkem `job="crm-api"`. Anotace `prometheus.io/*` se nepoužívají, aby Prometheus nečetl pod dvakrát.

| Metrika | Typ | Štítky | K čemu |
|---|---|---|---|
| `crm_http_requests_total` | counter | `operation`, `status`, `problem` | SLI dostupnosti. Každá odpověď API včetně chyb vyhozených výjimkou, odmítnutí 401 a 403 a příchozích webhooků. `operation` je operationId z kontraktu, požadavek mimo kontrakt má `unmatched`. `problem` je typ odpovědi problem+json (například `module-disabled`, `internal`), u úspěchu chybí. |
| `crm_http_request_duration_seconds` | histogram | `operation` | Latence od přijetí požadavku po odeslání odpovědi, koše 5 ms až 2,5 s. |
| `crm_inbound_requests_total` | counter | `operation`, `result`, `reason` | Příchozí webhooky (ADR-141). |
| `crm_inbox_dead`, `crm_outbox_pending` | gauge | `handler` | Dead letter a neodeslané události (`docs/provoz/dead-letter-replay.md`). |
| `crm_sensitive_access_grants_total` | counter | žádné | Počet získaných citlivých oprávnění uživatelů z databáze, alert `CrmSensitiveAccessGranted` (`docs/provoz/citliva-opravneni.md`). |
| `crm_erasure_requests_overdue` | gauge | žádné | Žádosti o výmaz po lhůtě rozhodnutí, alert `CrmErasureRequestsOverdue` (`docs/provoz/zadosti-o-vymaz.md`). |
| ostatní `crm_*` | | | Partition aktivit, stav uživatelů, deník výmazů, posluchač nastavení a odmítnuté tokeny podle jejich runbooků. |

Štítky nikdy nenesou URL, hodnoty parametrů ani identifikátory záznamů. Test `apps/api/test/http-metrics.test.ts` to ověřuje.

## Trasování OpenTelemetry

API vytváří spany bez automatické instrumentace. Implementace je sdílený balíček `@crm/tracing` (`packages/tracing`), který používá i Marketing (ADR-330). `apps/api/src/platform/tracing.ts` jen definuje službu `crm-api`, prefix `crm.` a vlastní klíče atributů CRM:

| Span | Druh | Název | Atributy |
|---|---|---|---|
| Požadavek API | SERVER | `POST /v1/leads` (metoda a šablona trasy) | `http.request.method`, `http.route`, `http.response.status_code`, `url.scheme`, `network.protocol.version`, `crm.operation_id`, `crm.correlation_id`, `crm.problem`, `error.type` |
| Dotaz do Postgresu | CLIENT | `INSERT leads.leads` | `db.system.name`, `db.operation.name`, `db.collection.name`, `db.response.status_code` (SQLSTATE), `server.address`, `server.port` |
| Odchozí HTTP (fetch: Keycloak, adaptéry importu, node:http a node:https: S3, transport brány odchozích volání `@crm/outbound-gateway` k příjemcům webhooků) | CLIENT | `GET` | `http.request.method`, `server.address`, `server.port`, `url.scheme`, `http.response.status_code`, `error.type` |
| Doručení události z outboxu | CONSUMER | `process lead.created` | `messaging.*`, `crm.correlation_id`, odkaz (link) na span, který událost zapsal |
| Odběratel události | INTERNAL | `handle <odběratel>` | `crm.event.handler`, `messaging.destination.name` |
| Běh úlohy plánovače | INTERNAL | `job <úloha>` | `crm.job.name`, `crm.job.items`, `crm.correlation_id` |

- Span požadavku navazuje na hlavičku `traceparent` (W3C). Odchozí volání `traceparent` posílají. Baggage se nepřijímá ani neposílá.
- Doručení události je samostatná stopa s odkazem na stopu původce. Kontext původce je ve sloupci `platform.outbox.traceparent` (migrace 0014), odběratelům se neposílá.
- Dotaz a odchozí volání dostanou span jen pod aktivním spanem požadavku, události nebo úlohy. Relay a plánovač bez práce tak stopy nevytvářejí.
- `crm.correlation_id` je id požadavku z auditu a událostí (ADR-130), takže z auditního záznamu jde najít stopu a naopak.
- JSON log nese `trace_id` a `span_id`. Log požadavku je má od začátku požadavku, log relay a plánovače z aktivního spanu.
- Chyba ve spanu je jen `error.type` (typ a kód chyby, například `DatabaseError:23505`). Text výjimky ani zásobník se do spanu nezapisuje (ADR-128).
- Atributy jsou jen z povoleného seznamu `SPAN_ATTRIBUTES`. Tvoří ho společné klíče balíčku (`COMMON_SPAN_ATTRIBUTES`: `http.*`, `url.scheme`, `network.protocol.version`, `server.*`, `db.*`, `messaging.*`, `error.type`) a vlastní klíče CRM s prefixem `crm.` (`CRM_SPAN_ATTRIBUTES`). Klíč bez prefixu, společný klíč nebo duplikát v seznamu aplikace zastaví start (ADR-331). Nový klíč CRM se přidává do `CRM_SPAN_ATTRIBUTES` a do testu, nový společný klíč jen v balíčku s revizí obou aplikací. Závislost na OpenTelemetry deklaruje jen balíček a test `packages/tracing/test/boundary.test.ts` hlídá, že ji nemá ani neimportuje nic jiného (ADR-333). Test `apps/api/test/tracing.test.ts` posílá e-mail, jméno, telefon, hodnoty dotazu a hlavičku Authorization a ověřuje, že je žádný span nenese.

### Konfigurace

Standardní proměnné OpenTelemetry. Base nastavuje `OTEL_SERVICE_NAME=crm-api` a `OTEL_TRACES_SAMPLER=parentbased_always_on`, overlay `OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=<prostředí>`.

| Proměnná | Význam |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` nebo `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Adresa sběrače. Bez ní se nic neexportuje, kontext, `traceparent` a id v logu fungují dál. Pro sběrač v namespace `monitoring` například `http://otel-collector.monitoring.svc:4318`, NetworkPolicy propouští port 4318 do namespace `monitoring`. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Jen `http/protobuf` (výchozí). Jiná hodnota zastaví start. |
| `OTEL_EXPORTER_OTLP_HEADERS`, `_TIMEOUT`, `_COMPRESSION`, `_CERTIFICATE` | Čte exportér. Hlavičky s tokenem sběrače patří do tajemství, ne do ConfigMap. |
| `OTEL_TRACES_EXPORTER` | `otlp` (výchozí) nebo `none`. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Vzorkování, například `parentbased_traceidratio` a `0.2`. Neznámá hodnota zastaví start. |
| `OTEL_PROPAGATORS` | `tracecontext` (výchozí) nebo `none`. |
| `OTEL_BSP_*` | Dávkový export (zpoždění, fronta, dávka, časový limit). |
| `OTEL_SDK_DISABLED=true` | Trasování úplně vypne. |

Chyby exportu, například nedostupný sběrač, jsou v logu API jako `OpenTelemetry: ...` s úrovní warn nebo error. Aplikace běží dál a spany, které se nevešly do fronty, zahodí.

Web v prohlížeči OpenTelemetry nemá. Stopa začíná na API, protože prohlížeč by musel posílat data přímo sběrači (další původ v CSP, ADR-116, ADR-157) a stopa z prohlížeče by nesla adresy stránek s hledaným výrazem (ADR-132).

## SLO dostupnosti API

- **Cíl:** 99,5 % odpovědí API za klouzavých 30 dní není chybou serveru, za každé prostředí (namespace) zvlášť. Rozpočet chyb je 0,5 %.
- **Chyba:** odpověď 5xx. Výjimky jsou 503 `upstream-throttled` (limit cizího systému nedovolil volání do 2 s, ADR-163, vyjmuto ADR-164), 503 `module-disabled` (modul vypnutý kill switchem, záměrné rozhodnutí admina podle ADR-137) a `connector-unavailable` (konektor není nasazený nebo cizí systém, například zdroj importu, odmítl volání). Ty mají vlastní signály: změna flagu je v auditu, selhání zdroje v běhu importu.
- **Není chyba:** 4xx včetně 401, 403, 404, 409, 422 a 429. Je to odpověď podle kontraktu. Odmítnuté tokeny hlídá `CrmAccessTokenLifetimeRejected`, kvóty metrika `crm_quota_decisions_total` a alert `CrmQuotaLimitedHigh` (`docs/provoz/kvoty.md`).
- **Nepočítá se:** požadavek mimo kontrakt (`operation="unmatched"`), aby skenery adres neředily podíl chyb.
- **Mez měření:** metriku tvoří aplikace. Požadavek, který k podu nedojde (ingress bez dostupného podu, pád podu), se v ní neobjeví. Úplný výpadek proto hlídají `CrmApiTargetsDown` a `CrmApiTargetsMissing`. Přesnější SLI z metrik ingressu je navazující krok, až bude jasné, zda ingress-nginx metriky vystavuje.

Pravidla jsou v `deploy/base/prometheusrule-slo.yaml`. Záznamy `crm:api_requests:rate<okno>`, `crm:api_errors:rate<okno>` a `crm:api_error_ratio:rate<okno>` pro okna 5m, 30m, 1h, 2h, 6h, 1d, 3d a 30d a `crm:api_error_budget_remaining:ratio30d` (1 je celý rozpočet, 0 a méně porušený SLO). Okno 30 dní vyžaduje retenci Promethea aspoň 30 dní.

### Alerty

Multi-window multi-burn-rate podle Google SRE Workbook (Alerting on SLOs). Dlouhé okno zachytí trvalý problém, krátké (1/12 dlouhého) alert brzy ukončí po odeznění.

| Alert | Podmínka | Spálený rozpočet | Severity |
|---|---|---|---|
| `CrmApiErrorBudgetBurnFast` | podíl chyb > 7,2 % (14,4x) za 1 h a 5 min, nebo > 3 % (6x) za 6 h a 30 min, 2 minuty | 2 % za hodinu nebo 5 % za 6 hodin | critical |
| `CrmApiErrorBudgetBurnSlow` | podíl chyb > 1,5 % (3x) za 1 den a 2 h, nebo > 0,5 % (1x) za 3 dny a 6 h, 15 minut | 10 % za den nebo za 3 dny | warning |
| `CrmApiTargetsDown` | žádný pod `crm-api` v namespace neodpovídá na sběr 5 minut | | critical |
| `CrmApiTargetsMissing` | Prometheus nemá žádný cíl `job="crm-api"` 10 minut | | critical |

Při pilotu s 10 uživateli je provoz malý a jednotlivá chyba v krátkém okně má velkou váhu. Alert vyžaduje překročení v dlouhém i krátkém okně zároveň, takže jedna chyba sama alert nespustí.

### Postup při alertu spalování rozpočtu

1. **Rozsah.** V Prometheu `sum by (operation, status, problem) (rate(crm_http_requests_total{job="crm-api",namespace="<ns>",status=~"5.."}[15m]))` ukáže, které operace selhávají a jak.
2. **Příčina v logu.** `problem="internal"` je neočekávaná chyba. Log API má záznam `neočekávaná chyba` s `err` bez osobních údajů (ADR-128) a s `trace_id`. `audit-unavailable` znamená nedostupný zápis auditu, tedy databázi.
3. **Stopa.** Podle `trace_id` z logu nebo `crm.correlation_id` z auditu najít stopu ve sběrači. Spany dotazů ukážou pomalou nebo selhávající tabulku (`db.response.status_code` je SQLSTATE), spany odchozích volání nedostupnou závislost (Keycloak, S3).
4. **Závislosti.** Databáze (`/readyz` vrací 503), Keycloak (JWKS při ověření tokenu), úložiště S3. Stav podů `kubectl -n <ns> get pods` a události nasazení. Chyby po nasazení řeší vrácení nasazení (ADR-155 bod 4).
5. **Po vyřešení.** Krátké okno alert ukončí do několika minut. Zbývající rozpočet ukazuje `crm:api_error_budget_remaining:ratio30d`. Při porušeném SLO dostanou opravy spolehlivosti přednost před novými funkcemi, rozhoduje vlastník.

### Postup při CrmApiTargetsDown a CrmApiTargetsMissing

1. `kubectl -n <ns> get pods -l app.kubernetes.io/name=crm-api` a události podů. Neběžící pody jsou výpadek API.
2. Pody běží, ale Prometheus je nesbírá: NetworkPolicy `crm-api` propouští port 9000 jen z namespace `monitoring`. Prometheus jinde sběr nedostane.
3. `CrmApiTargetsMissing` při běžících podech znamená, že Prometheus PodMonitor `crm-api` nevybírá (`podMonitorSelector` a `podMonitorNamespaceSelector` Prometheus Operatoru) nebo operátor v clusteru není. Bez operátoru neplatí ani pravidla, otevřený bod v CLAUDE.md.

## Latence

Druhé SLO na latenci zatím není, protože chybí data o skutečném provozu a dlouhé operace (import, export, nahrání přílohy) by sdílený cíl zkreslily. Záznamy `crm:api_latency_p95_seconds:rate5m` a `crm:api_latency_under_500ms:ratio_rate1h` slouží ke sledování. Návrh: po čtyřech týdnech pilotu stanovit cíl ve tvaru „X % požadavků operací pro práci uživatele pod 500 ms za 30 dní“ s výčtem vyloučených hromadných operací a doplnit ho jako nový ADR.

## Ověření pravidel

`deploy/check-prometheus-rules.py` čte vyrenderované manifesty a kontroluje tvar pravidel (severity, summary, runbook s existující cestou, názvy záznamů, PodMonitor). S `--promtool <cesta>` spustí `promtool check rules` a jednotkové testy `deploy/prometheus/*-test.yaml` (`promtool test rules`). `slo-test.yaml` ověřuje práh rychlého a pomalého spalování, vyloučení `module-disabled`, `connector-unavailable`, `upstream-throttled`, 4xx a `unmatched` a alerty cílů, `kvoty-test.yaml` alerty kvót a `citliva-opravneni-a-vymaz-test.yaml` alerty žádostí o výmaz po lhůtě a nového držitele citlivého oprávnění. CI je spouští v úloze deploy nad každým overlay.

## Mimo repozitář

- Prometheus Operator v namespace `monitoring`, který vybírá PodMonitor a PrometheusRule z namespace CRM, s retencí aspoň 30 dní (bod 17 plánu, otevřený bod v CLAUDE.md).
- Sběrač OpenTelemetry (OTLP HTTP na portu 4318) v namespace `monitoring` s backendem stop a s retencí podle zásad pro logy. Potom nastavit `OTEL_EXPORTER_OTLP_ENDPOINT` v overlay.
- Směrování alertů v Alertmanageru: critical na pohotovost, warning do kanálu týmu.

## Návrh ADR

Text pro registr (číslo přidělí vlastník):

> Provoz. Upřesňuje CLAUDE.md (Observabilita) a ADR-103. (1) SLO dostupnosti API je 99,5 % odpovědí za klouzavých 30 dní za prostředí. SLI je podíl odpovědí bez chyby serveru z metriky crm_http_requests_total, kterou aplikace zapisuje pro každou odpověď. Chyba je odpověď 5xx kromě 503 module-disabled a connector-unavailable, protože vypnutý modul je záměrné rozhodnutí admina a selhání cizího systému má vlastní signál. 4xx včetně 429 chybou není a požadavky mimo kontrakt se nepočítají. Alerty jsou multi-window multi-burn-rate podle Google SRE Workbook, rychlé spalování critical a pomalé warning, úplný výpadek hlídá dostupnost cílů sběru. SLO latence se stanoví po čtyřech týdnech pilotu. (2) Metriky sbírá PodMonitor, ne anotace, aby se pod nečetl dvakrát. (3) OpenTelemetry v API je ruční instrumentace nad SDK bez automatické instrumentace. Spany vytváří jen kód CRM s atributy z povoleného seznamu bez osobních údajů, dotazy do Postgresu přes obalení klienta poolu, odchozí HTTP přes diagnostics_channel Node.js. Automatická instrumentace zamítnuta, protože v ESM vyžaduje zavaděč import-in-the-middle, který nahrazuje moduly při načtení, a její výchozí atributy nesou plnou URL s dotazem, text SQL a hlavičky, takže by ochrana osobních údajů závisela na výčtu výjimek místo povoleného seznamu. (4) Doručení události je samostatná stopa s odkazem na stopu původce uloženou v platform.outbox.traceparent. (5) Export OTLP http/protobuf podle proměnných OTEL_*, bez adresy sběrače se neexportuje. Web v prohlížeči trasování nemá kvůli CSP a adresám stránek s hledaným výrazem (ADR-132).
