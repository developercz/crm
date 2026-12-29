# Kvóty

Provozní postup pro kvóty API a bránu odchozích volání. Řídí se ADR-163, zadáním `docs/plan/zadani/zadani-kvoty.md` a ADR-161 (429 není chyba SLO).

## Jak to funguje

**Příchozí kvóta.** Každý přihlášený uživatel má token bucket v Redisu (Valkey) podle `sub` tokenu, zvlášť v poolu realtime a v poolu bulk. Pool určuje klient, který token vydal (`azp`). Klienti z `QUOTA_REALTIME_CLIENTS` (výchozí `crm-web`) čerpají z poolu realtime, každý jiný klient a token bez `azp` z poolu bulk. Kontrola běží hned po ověření tokenu, před načtením oprávnění, zápisem `users.touch`, autorizací a auditem 403. Operace stojí počet tokenů z rozšíření kontraktu `x-quota-cost` (výchozí 1, `getEmailBody` 5, `searchRecords` a `initAttachmentUpload` 2). Překročení vrací 429 s typem `rate-limited` a hlavičkou `Retry-After` v celých sekundách. Operace nic nezmění a klíč idempotence se nerezervuje. Odpověď 429 se neaudituje a do SLO se nepočítá (ADR-161).

**Denní stropy.** Denní strop plného těla e-mailu na uživatele (`mail_body_daily_limit_per_user`) je čítač v Postgresu v tabulce `platform.quota_daily_usage`, den podle `company_timezone`. Překročení vrací 429 s `Retry-After` do půlnoci v pásmu firmy. První překročení za den a uživatele je v auditu jako `quota.daily_exceeded`. Čítač nezávisí na Redisu, platí i během jeho výpadku.

**Odchozí volání.** Moduly volají externí systémy jen přes bránu v `apps/api/src/platform/outbound.ts`, která je napojením sdíleného balíčku `packages/outbound-gateway` (ADR-255) na katalog limitů, politiky a Redis CRM. Brána každé volání posílá s `redirect: error`, přesměrování zdroje je chyba sítě. Brána drží token bucket na systém a rozsah limitu (účet, schránka), bucket bulk se zmenšenou kapacitou, semafor souběhu a sdílené čekání podle `Retry-After` zdroje pro všechny pody. Pool realtime (akce, na kterou čeká uživatel) čeká na token nejvýš 2 s, jinak operace vrátí 503 s typem `upstream-throttled`. Pool bulk (úlohy, import, synchronizace) čeká v rámci časového rozpočtu úlohy a po jeho vyčerpání úlohu ukončí bez chyby, další průchod pokračuje. Katalog limitů výrobců je v `apps/api/src/platform/outbound-limits.ts`. Limity závislé na tarifu zákazníka (HubSpot, Salesforce) brána čte z hlaviček odpovědí zdroje. Denní spotřeba odchozích volání se zapisuje po dávkách do `platform.quota_daily_usage` s klíčem `out:<systém>` a je v metrice `crm_outbound_daily_usage`.

**Výpadek Redisu.** Kvóta chrání dostupnost, ne data, proto výpadek Redisu není výpadek CRM. Příkaz Redisu má časový limit 50 ms, po pěti chybách za sebou jistič Redis 5 s přeskakuje a pak ho zkusí jedním požadavkem. Během výpadku:

| Část | Chování |
|---|---|
| Příchozí kvóta | lokální bucket v podu se stejnými limity, efektivní limit uživatele je nejvýš počet podů krát politika |
| Denní strop | beze změny, je v Postgresu |
| Odchozí realtime | lokální bucket v podu a lokální čekání podle `Retry-After` |
| Odchozí bulk | čeká, úloha skončí bez chyby a další průchod to zkusí znovu |
| Odchozí souběh | lokální semafor s hodnotou 1 na pod |

Sonda `/readyz` na Redisu nezávisí. Stav ukazuje metrika `crm_quota_backend_up` a alert `CrmQuotaBackendDown`.

## Změna limitů

Limity jsou politiky v `/v1/settings/policies` (obrazovka Nastavení, Politiky). Změna se audituje, publikuje `settings.policies_changed` a platí ve všech podech do 60 s, běžně do několika sekund (ADR-62, ADR-136). Nepůsobí zpětně: snížení kapacity ořízne uložené tokeny od dalšího požadavku.

| Politika | Výchozí | Rozsah | Význam |
|---|---|---|---|
| `api_quota_realtime_per_minute` | 600 | 60 až 6000 | doplňování bucketu uživatele z webu za minutu |
| `api_quota_realtime_burst` | 120 | 10 až 1000 | kapacita bucketu z webu |
| `api_quota_bulk_per_minute` | 120 | 10 až 6000 | doplňování bucketu uživatele z jiného klienta |
| `api_quota_bulk_burst` | 30 | 5 až 1000 | kapacita bucketu z jiného klienta |
| `outbound_realtime_reserve_percent` | 20 | 0 až 80 | podíl limitu externího systému, který bulk nechá realtime |
| `outbound_partner_reserve_percent` | 10 | 0 až 50 | podíl limitu, který CRM nechá jiným integracím zákazníka |
| `mail_body_daily_limit_per_user` | 200 | 1 až 10000 | denní strop zobrazení plného těla e-mailu |

Kapacita bucketu musí být aspoň nejvyšší `x-quota-cost` v kontraktu (5), jinak API vrátí 422. Výchozí hodnoty jsou odhad a ověří je výkonový test X1 a provoz pilotu (D-K4).

## Postup při alertu

### CrmQuotaBackendDown

Redis kvót je nedostupný déle než 5 minut aspoň z jednoho podu. CRM běží, příchozí kvóty jsou slabší (lokálně v podu) a hromadná odchozí volání (import, synchronizace) čekají.

1. Zkontrolovat pod Redisu v namespace `crm-redis` (nebo stav spravované služby) a jeho události.
2. Z podu API ověřit síť: NetworkPolicy `crm-api-redis` propouští egress na port 6379 do `crm-redis`.
3. Zkontrolovat chyby podle druhu v `crm_quota_backend_errors_total{kind}`: `connection` je síť nebo server, `timeout` přetížený server nebo síť nad 50 ms, `script` chyba skriptu nebo oprávnění ACL (uživatel nemá příkaz, který skript volá).
4. Po obnovení se jistič zavře sám prvním úspěšným požadavkem, alert zhasne. Restart Redisu jen vynuluje buckety (plné buckety), nic se neztratí.

### CrmQuotaLimitedHigh

Víc než 1 % požadavků z webu dostává 429 déle než 15 minut.

1. Podle `crm_http_requests_total{status="429"}` najít operace s nejvíc odmítnutími.
2. Smyčka v UI (opakované načítání stejné operace) je chyba webu, předat Dev C. Limit se kvůli chybě webu nezvyšuje.
3. Pokud jde o běžnou práci (například hromadné akce v seznamu), zvýšit `api_quota_realtime_burst` nebo `api_quota_realtime_per_minute` v politikách a zaznamenat do výsledků X1.

### CrmOutboundRemoteThrottled

Externí systém (štítek `system`) vrací 429 nebo 503 s `Retry-After` déle než 30 minut. Rezerva brány nestačí nebo zdroj snížil limit.

1. Ověřit aktuální limity výrobce a porovnat s katalogem v `apps/api/src/platform/outbound-limits.ts`. Změna katalogu je změna kódu s odkazem na dokumentaci výrobce.
2. Zjistit, zda limit nevyčerpává jiná integrace zákazníka nad stejným účtem. Pokud ano, zvýšit `outbound_partner_reserve_percent`.
3. Pokud čeká hlavně realtime, zvýšit `outbound_realtime_reserve_percent`, aby hromadná práce nechala víc kapacity uživatelům.

### CrmOutboundRealtimeWait

Akce uživatelů čekají na token brány déle než 1 s (p95) déle než 15 minut.

1. Podle `crm_outbound_throttled_total{source}` rozlišit, zda brzdí vlastní bucket brány (`local`), nebo zdroj (`remote`).
2. Při `local` zvýšit `outbound_realtime_reserve_percent` (bulk bere méně) a zkontrolovat, zda běží neobvykle velký import nebo synchronizace.
3. Při `remote` postupovat podle CrmOutboundRemoteThrottled.

Alerty platí jen tehdy, když Prometheus v clusteru načítá PrometheusRule (otevřený bod v CLAUDE.md, D11).

## Požadavky na instanci Redisu (provoz, mimo repozitář CRM)

Repozitář CRM obsahuje jen stranu API: tajemství, NetworkPolicy a konfiguraci (D-K8). Instanci nasadí provoz ve vlastním namespace `crm-redis`, nebo použije spravovanou službu Valkey.

- **Server Valkey 9.2** (D-K7). Ověřeno 21. 12. 2026: poslední vydání 9.2.2, obraz `valkey/valkey:9.2` a `valkey/valkey:9.2.2` mají v Docker Hubu stejný index `sha256:1789cb9924bde095461d6d1f4543deefa5929aaff7808a86f4b8f0f275a60b91`. Obraz připnout digestem, změna digestu jen PR s testy (stejný digest používá `compose.yaml` a CI).
- **Bez persistence** (`--save ''`, `--appendonly no`), `maxmemory 256mb`, `maxmemory-policy allkeys-lru`, samostatná instance jen pro kvóty. Ztráta stavu znamená jen plné buckety.
- **TLS** (`rediss://`) s certifikátem od provozu, CA v tajemství, ověření jména serveru je v klientovi zapnuté.
- **Uživatel ACL `crm-api`**, výchozí uživatel vypnutý. Skript Lua běží pod oprávněními uživatele, takže uživatel potřebuje i příkazy volané ze skriptů. Ověřeno integračními testy proti Valkey 9.2.2 s tímto uživatelem:

  ```
  user default off
  user crm-api on >HESLO ~crm:q:* resetchannels -@all +evalsha +eval +script|load +ping +hello +auth +client|setname +client|setinfo +time +get +set +hmget +hset +pexpire +zremrangebyscore +zcard +zadd +zrange +zrem
  ```

  Bez příkazů ze skriptů (`time`, `hmget`, `hset` a dalších) vrací skript chybu oprávnění, metrika ji hlásí jako `kind="script"` a kvóty běží lokálně.
- **Pod Security restricted.** Oficiální obraz nemá direktivu `USER` a skript `docker-entrypoint.sh` při běhu pod rootem mění vlastníka `/data` a přepne se na uživatele `valkey` (uid 999). Pod restricted proto musí nastavit `runAsNonRoot: true`, `runAsUser: 999`, `runAsGroup: 999`, `readOnlyRootFilesystem: true` s `emptyDir` pro `/data` a `allowPrivilegeEscalation: false` s `capabilities.drop: [ALL]`. Při běhu pod jiným uid než 0 skript vlastníka nemění. Ověřit ve staging.
- **Dostupnost.** Jedna replika stačí, výpadek pokryje lokální bucket. Restart podu kvóty jen vynuluje.

### Tajemství

Ve správci klíčů s rotací (ADR-30) pod klíčem `crm/redis`:

| Vlastnost | Obsah | Proměnná API |
|---|---|---|
| `url` | `rediss://crm-api:HESLO@HOST:6379` | `REDIS_URL` |
| `ca` | CA serveru v PEM | `REDIS_CA` |

ExternalSecret `crm-api` je předá do tajemství `crm-api`. Bez `REDIS_URL` API nenaběhne. Režim bez Redisu (`QUOTA_BACKEND=local`) je jen pro lokální vývoj a testy, v nasazení se nepoužívá.

Rotace hesla: nastavit nové heslo uživateli `crm-api` jako druhé (`ACL SETUSER crm-api >NOVE`), změnit `url` ve správci klíčů, po obnovení ExternalSecret a rolling restartu API odebrat staré heslo (`ACL SETUSER crm-api <STARE`).

### Síť

NetworkPolicy `crm-api-redis` propouští egress z podů API do namespace `crm-redis` na port 6379. Při spravované službě mimo cluster overlay nahradí cíl rozsahem adres služby, volba podle síťového řešení clusteru (D4).

## Lokální prostředí a testy

`compose.yaml` spouští Valkey ve výchozím profilu pro testy (`docker compose up -d`, port 6379 jen na 127.0.0.1, bez hesla) a v profilu `local` s heslem a uživatelem ACL z `.env.local`, které generuje `tools/local/up.sh`. TLS lokálně není, síť je jen lokální. Testy kvót potřebují `TEST_REDIS_URL` a bez něj selžou, nepřeskočí se. CI má Valkey jako servisní kontejner se stejným digestem.
