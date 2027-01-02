# Provoz Marketingu

## Observabilita

Metriky, povolený seznam štítků, trasování, SLO a přehled všech alertů jsou v `observabilita.md` (ADR-320 až ADR-323). Každý alert má oddíl pojmenovaný jako alert v jednom z runbooků: platforma, fronty a deníky níže, doručení v `doruceni.md`, řady v `rady.md`, předání do CRM v `skore.md`, výmaz v `vymaz.md`, identita v `identita.md` a SLO v `observabilita.md`.

Dotazy do databáze v postupech běží v transakci s nastaveným tenantem: `BEGIN` a `SELECT set_config('marketing.tenant_id', '<tenant>', true)`, jinak RLS nevrátí žádný řádek.

## Runbooky alertů platformy a front

### MarketingJournalWriteFailing

**Příčina.** Úložiště deníku souhlasů nebo výmazů nepřijímá zápis. Souhlasy, odvolání a odhlášení se nepotvrzují a vrací 503 (ADR-243), odhlášení jedním kliknutím odpoví stránkou s výzvou k opakování.

**Diagnostika.** `marketing_journal_writes_total` podle `journal` a `outcome`. `failed` je nedostupné úložiště nebo odmítnutý klíč, `invalid` položka neprošla schématem deníku (chyba programu). Log procesu api a public obsahuje typ chyby bez obsahu položky.

**Postup.** Ověřit dostupnost úložiště S3, klíče zapisovače pod `marketing/consent-journal-writer` a `marketing/erasure-journal-writer`, kontrolní součty SHA-256 a pravidla bucketu (zápis bez mazání). Po obnově zápisu se nic nepřehrává, nepotvrzené změny uživatel zopakuje. `invalid` řešit opravou kódu a novým nasazením.

### MarketingTargetsDown

**Příčina.** Žádný pod procesu (štítek `job`) neodpovídá na sběr metrik. Bez workeru nic neodchází a ukazatele z databáze chybí, takže ostatní alerty mlčí.

**Diagnostika.** `kubectl -n <ns> get pods -l app.kubernetes.io/name=<job>` a události podů (OOMKilled, CrashLoopBackOff, neúspěšné sondy). Log podu při startu: neplatná konfigurace nebo kontrakt proces zastaví hned.

**Postup.** Pody neběží: opravit příčinu v konfiguraci nebo vrátit nasazení. Pody běží, ale sběr selhává: NetworkPolicy `marketing-metrics` propouští port 9000 jen z namespace `monitoring`.

### MarketingTargetsMissing

**Příčina.** Prometheus nemá pro proces žádný cíl sběru. PodMonitor `marketing` se nenačetl nebo proces není nasazený.

**Diagnostika.** `kubectl -n <ns> get podmonitor marketing` a v Prometheu stránka Targets. Prometheus Operator vybírá PodMonitor podle `podMonitorSelector` a `podMonitorNamespaceSelector`.

**Postup.** Nasadit chybějící proces nebo upravit výběr PodMonitorů v Prometheu. Bez operátoru neplatí ani pravidla a alerty (otevřený bod v CLAUDE.md).

### MarketingWorkerStalled

**Příčina.** Smyčka workeru (`delivery.dispatch`, `queue`, `sequences.steps`, `scheduler`) neskončila úspěšně průchod déle než 5 minut. Proces žije, ale práce stojí, například dotaz visí na zámku nebo každý průchod končí chybou.

**Diagnostika.** `marketing_worker_loop_runs_total{loop="<smyčka>"}` podle `outcome` a `marketing_worker_loop_duration_seconds`. Log workeru `chyba smyčky workeru`, `chyba průchodu fronty` nebo `chyba plánovače` s typem chyby. V Postgresu `SELECT pid, state, wait_event_type, now() - query_start FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle'` ukáže dlouhé dotazy a čekání na zámek.

**Postup.** Chyba databáze nebo zámek: ukončit blokující spojení a najít příčinu. Opakovaná chyba kódu: vrátit nasazení. Restart podu workeru je bezpečný, lease v `delivery.outgoing`, `platform.outbox` a `sequences.runs` po vypršení práci vrátí (nejistá zpráva čeká na událost Send podle ADR-276).

### MarketingDbRlsViolation

**Příčina.** Tabulka Marketingu nemá zapnutou a vynucenou RLS s politikou tenanta, nebo aplikační role `marketing_app` dostala superuživatele nebo BYPASSRLS. Data tenantů pak nejsou oddělená (ADR-229, ADR-241).

**Diagnostika.** Štítek `kind` řekne, zda jde o tabulku (`table`) nebo roli (`role`). Tabulky najde kontrola migrací: `SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`. Roli `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'marketing_app'`.

**Postup.** Jde o bezpečnostní incident. Zjistit, kdo změnu provedl (log Postgresu, změny mimo migrace), vrátit `FORCE ROW LEVEL SECURITY` a politiku z migrace, odebrat roli práva. Posoudit, zda mohl proces číst data jiného tenanta (provoz je zatím jednoho tenanta), a postupovat podle pravidel pro bezpečnostní incident.

### MarketingDbPoolSaturated

**Příčina.** Požadavky procesu čekají na volné spojení poolu Postgresu. Pool je malý pro zátěž (`DATABASE_POOL_MAX`, výchozí 10) nebo spojení drží pomalé dotazy.

**Diagnostika.** `marketing_db_pool_connections` podle `state` a `job`, `marketing_http_request_duration_seconds` procesu, v Postgresu dlouhé dotazy z `pg_stat_activity` a `max_connections`.

**Postup.** Pomalý dotaz opravit (index, plán). Při trvalé zátěži zvýšit `DATABASE_POOL_MAX` v overlay jen tak, aby součet přes všechny pody a procesy nepřekročil `max_connections` Postgresu se zálohou pro migrace a správu.

### MarketingQuotaBackendDown

**Příčina.** Valkey kvót veřejných operací je nedostupný. Kvóty formulářů a odhlášení běží lokálně v podech (ADR-163 bod 4), formuláře a odhlášení fungují.

**Diagnostika.** `marketing_valkey_available{client="quota"}`, stav Valkey v namespace `marketing-valkey`, tajemství `VALKEY_URL` a `VALKEY_CA`, NetworkPolicy `marketing-valkey-storage`.

**Postup.** Obnovit Valkey. Valkey je bez persistence, po obnovení kvóty začnou znovu od plného bucketu.

### MarketingOutboundBackendDown

**Příčina.** Brána odchozích volání nemá Valkey. Hromadné zprávy bez sdíleného stavu limitu nesmí odcházet z více podů, proto čekají, transakční jdou lokálním bucketem s dílem limitu podle `MAX_REPLICAS` (ADR-163 bod 4, ADR-255).

**Diagnostika.** `marketing_valkey_available{client="outbound"}`, `marketing_messages_total{outcome="deferred"}` roste, zprávy mají `last_error_code` `deferred_backend` a `marketing_delivery_queue_messages{stream="bulk",status="queued"}` se nezmenšuje.

**Postup.** Obnovit Valkey a ACL uživatele Marketingu pro prefix `mk:q:` (`doruceni.md`). Fronta se po obnovení sama rozjede, pokusy se odkladem nespotřebovaly.

### MarketingMetricsReadErrors

**Příčina.** Ukazatel ze štítku `metric` nejde při sběru přečíst, typicky vypršení dotazu nebo nedostupná databáze. Alerty nad tímto ukazatelem neplatí.

**Diagnostika.** Log workeru v čase sběru, stav databáze a `marketing_db_pool_connections`. Při 100 000 zprávách ve frontě trvá sběr ukazatelů kolem 200 ms a nejvýš půl sekundy (`docs/marketing/data/vykon-odesilani.md`), výrazně delší sběr ukazuje problém databáze.

**Postup.** Odstranit příčinu v databázi. Alert sám skončí po 15 minutách bez chyb.

### MarketingDeadLetter

**Příčina.** Položka inboxu nebo outboxu vyčerpala `outbox_max_attempts` pokusů nebo selhala trvale. Štítky `queue` a `type` řeknou, o jakou frontu a druh jde. Předání do CRM má vlastní alert `MarketingHandoverDeadLetter` se stavem předání.

**Diagnostika.** `SELECT id, type, attempts, last_error_code, available_at FROM platform.outbox WHERE status = 'dead' ORDER BY available_at` v transakci s tenantem, stejně `platform.inbox` se sloupcem `source`. Kód chyby je bez osobních údajů.

**Postup.** Po opravě příčiny vrátit položku do fronty: `UPDATE platform.outbox SET status = 'pending', attempts = 0, available_at = now() WHERE id = '<id>'`, stejně pro `platform.inbox`. Obsluhy jsou idempotentní. Nástroj replay-cli pro Marketing je další krok.

### MarketingQueueBacklog

**Příčina.** Nejstarší splatná položka inboxu nebo outboxu čeká déle než 15 minut. Worker nestíhá, stojí, nebo položky opakovaně selhávají a vrací se.

**Diagnostika.** `marketing_queue_pending` a `marketing_queue_oldest_seconds` podle `queue`, `marketing_queue_processed_total` podle `type` a `outcome` (podíl `retry`), `MarketingWorkerStalled`. Druhy čekajících položek `SELECT type, count(*) FROM platform.outbox WHERE status = 'pending' AND available_at <= now() GROUP BY 1`.

**Postup.** Opakované chyby jednoho druhu řešit podle jeho runbooku (předání do CRM v `skore.md`, události poskytovatele v `doruceni.md`). Trvalá zátěž: přidat pod workeru, fronta se dělí přes SKIP LOCKED.

### MarketingCrmSyncFailing

**Příčina.** Rekonciliace s CRM selhává déle než hodinu. Změny kontaktů a leadů z CRM se nepropisují a oznámení výmazu se nedočítají.

**Diagnostika.** Kód v `crm_connector.sync_state.last_error_code`: `crm_unavailable` (síť nebo CRM nedostupné), `crm_401` (klient marketing v realmu CRM, tajemství `marketing/crm`), `crm_403` (oprávnění klienta v registru CRM), `crm_429` (kvóta klienta, `skore.md#marketingcrmthrottled`). `marketing_crm_requests_total` podle stavu.

**Postup.** Opravit příčinu v CRM nebo tajemství. Rekonciliace pokračuje od uloženého `updated_since` minus 15 minut (ADR-234), nic se neztratí.

## Měření otevření a kliků

Pixel a přesměrování jen u příjemců se souhlasem s měřením, politiky heuristik, uchování, rotace klíčů odkazů a metriky `marketing_tracking_*` popisuje `mereni.md` (ADR-292 až ADR-297). Alert zatím nemá, selhání zápisu událostí nezastaví přesměrování.

## Automatické řady

Engine řad, okno odesílání, stropy zpráv, zastavení a postupy jsou v `rady.md` (ADR-300 až ADR-309).

Skórování, stavy a kódy předání do CRM, přepočet a metriky skóre jsou v `skore.md` (ADR-310 až ADR-319).

## Blokace odesílání

`delivery.sending_gate` se stavem `blocked_restore` zastaví odesílání tenanta, zprávy čekají ve frontě `delivery.outgoing` a pokus se nepočítá. Stav nastavuje a ruší jen nástroj obnovy (`obnova-ze-zalohy.md`).

## Poskytovatel e-mailu

Prvním adaptérem je Amazon SES v eu-central-1 (ADR-272, ADR-273), zapíná ho komponenta `deploy/marketing/components/ses` s hodnotou `SES_TENANTS` v overlay, zřízení účtu, DNS, SNS a runbooky jsou v `doruceni.md`. Bez komponenty běží `EMAIL_TRANSPORT=disabled` a zprávy čekají ve frontě `delivery.outgoing` bez spotřeby pokusů. `EMAIL_TRANSPORT=memory` je jen pro dev a test, ve staging a produkci ho konfigurace i kontrola manifestů odmítne.

## Adresy odesílatele a šablony

`MARKETING_SENDERS` nese po tenantech adresu `transactional` (potvrzení odběru) a `bulk` (obchodní sdělení z oddělené subdomény, ADR-226 bod 4). Bez `bulk` vrací testovací odeslání šablony 409. Testovací e-maily jdou bránou odesílání jako druh `templates.test_send` proudem bulk, potvrzovací zprávy jako `delivery.doi_confirmation` proudem transactional (ADR-276). Identifikaci odesílatele pro patičku vyplní správce v Nastavení (ADR-260), domény obrázků šablon jsou politika `template_image_hosts` (ADR-259). Úloha `templates.prune_versions` jednou denně maže staré nepřipnuté verze šablon podle `template_version_retention_days` (ADR-261).

## Image a release

Release workflow pro image Marketingu je další krok. Overlay nesou nulové digesty a ArgoCD aplikace pro Marketing se do té doby nezakládá (ADR-248).

## Předpoklady v clusteru

Namespace `marketing-dev`, `marketing-staging` a `marketing-prod` se štítkem Pod Security restricted, ClusterSecretStore `marketing`, Postgres v namespace `marketing-database` s rolemi `marketing_owner` a `marketing_app` (NOBYPASSRLS), Valkey v `marketing-valkey`, buckety deníků bez mazání (v produkci Object Lock nebo verzování), DNS a TLS pro tři hosty.
