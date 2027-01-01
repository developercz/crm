# Provoz Marketingu

## Alerty

| Alert | Co dělat |
|---|---|
| MarketingJournalWriteFailing | Úložiště deníku souhlasů nebo výmazů nepřijímá zápis. Souhlasy a odhlášení se nepotvrzují (503). Ověřte dostupnost úložiště a klíče zapisovače pod `marketing/consent-journal-writer` a `marketing/erasure-journal-writer`, kontrolní součty SHA-256 a pravidla bucketu (ADR-243). |
| MarketingDeadLetter | Položka inboxu nebo outboxu vyčerpala pokusy. Kód chyby je v `last_error_code`. Po opravě příčiny ji vraťte do fronty: `UPDATE platform.outbox SET status = 'pending', attempts = 0, available_at = now() WHERE id = <id>` v transakci s nastaveným tenantem (`SELECT set_config('marketing.tenant_id', '<tenant>', true)`), stejně pro `platform.inbox`. Nástroj replay-cli pro Marketing je další krok. |
| MarketingErasureRequestOverdue | Žádost o výmaz odběratele bez vazby na CRM čeká po lhůtě `erasure_request_due_days`. Postup v `vymaz.md`. |
| MarketingCrmSyncFailing | Rekonciliace s CRM selhává. Kód v `crm_connector.sync_state.last_error_code`, například `crm_unavailable`, `crm_401` (klient marketing v realmu CRM, tajemství `marketing/crm`), `crm_403` (oprávnění klienta v registru CRM). |
| MarketingPublicErrors | Veřejný host vrací 5xx nad 0,1 %. Odhlášení je zákonná povinnost, řešte okamžitě. |
| MarketingQuotaBackendDown | Valkey je nedostupný, kvóty běží lokálně v podech. Formuláře a odhlášení fungují. |
| MarketingComplaintRateHigh, MarketingComplaintRateCritical, MarketingBounceRateHigh, MarketingBulkSendingPaused, MarketingTransactionalQueueStuck, MarketingDeliveryUncertain, MarketingDeliveryFailed, MarketingProviderAccountError, MarketingProviderEventsRejected, MarketingSenderDomainUnhealthy | Doručení přes Amazon SES, nahřívání a reputace, postup v `doruceni.md` (ADR-279). |
| MarketingAccessTokenLifetimeRejected | Realm marketing vydává tokeny delší než 5 minut nebo bez iat. Opravte nastavení realmu v Terraformu. |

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
