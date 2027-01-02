# Registr modulů Marketingu

Podle kódu v `apps/marketing-api/src/modules/index.ts` (ADR-33, ADR-38, ADR-240). Modul má vlastní schéma Postgresu se stejným jménem a do cizího schématu nepřistupuje. Cizí modul používá jen přes jeho port z `index.ts`. Obojí hlídá `apps/marketing-api/test/architecture.test.ts`.

## Procesy

Jeden image, role podle `MARKETING_PROCESS` (ADR-222, ADR-240).

| Proces | Trasy | Host | Co dělá |
|---|---|---|---|
| api | operace s `x-process: api` | marketing | přihlášení uživatelé realmu marketing a klient crm |
| public | `x-process: public` | forms | hostovaný formulář, výzva, odeslání s CORS, potvrzení double opt-in, centrum preferencí, odhlášení podle RFC 8058, skript pro vložení, pixel a přesměrování měření (GET i HEAD, ADR-293) |
| inbound | `x-process: inbound` | inbound.marketing | webhooky CRM a poskytovatele (SNS s certifikátem přes bránu odchozích volání), ověření podpisu, inbox, 202 |
| worker | žádné | žádný | inbox, outbox, úlohy po tenantech, smyčky modulů (dispečer brány odesílání) |

Sondy a metriky běží ve všech procesech na portu 9000 (`/healthz`, `/readyz`, `/metrics`).

## Moduly

| Modul | Kategorie | Závisí na | Port | Operace a práce |
|---|---|---|---|---|
| tenants | platforma | | `TenantsPort.info` | getCurrentUser, getMessageBundle |
| settings | platforma | tenants | `SettingsPort.activeOrigins`, `SettingsPort.senderIdentity` | politiky, povolené původy, identifikace odesílatele |
| audit | platforma | tenants | | listAudit |
| audience | doménový | tenants | `AudiencePort` (odběratelé, odkazy na CRM, zámky výmazu s původem, výmaz, úklid, atributy z CRM) | |
| delivery | doménový | tenants, audience | `DeliveryPort` (potlačení, denní strop potvrzení, zařazení zprávy do brány odesílání `submit` s deduplikací, registrace composerů, kontrola souhlasu `useConsentGate`, adresa odhlášení, blokace odesílání, počty výsledků doručení podle záznamu modulu `outcomes`) | potlačovací seznam, brána odesílání `delivery.outgoing` s proudy transactional a bulk, nahřívání a reputace, stav doručení a ruční zastavení a obnovení, inbox poskytovatele, adaptér Amazon SES za portem `EmailTransport`, smyčka `delivery.dispatch`, úloha `delivery.domain_status` (ADR-273 až ADR-279) |
| consent | doménový | tenants, audience, delivery | `ConsentPort` (účely, žádost, stav, výmaz, přehrání deníku, `mayReceive` pro bránu odesílání, `mayTrack` a volitelný port `onTrackingConsentEnded` pro měření) | odběratelé a souhlasy, účely, potvrzení, preference, odhlášení, outbox `consent.complaint_received`, úloha `consent.pending_cleanup` |
| forms | doménový | tenants, settings, audience, consent, delivery | | formuláře, kód pro vložení, veřejné odeslání |
| templates | doménový | tenants, settings, audience, delivery | `TemplatesPort` (připnutí verze pro kampaň, vykreslení připnuté verze pro příjemce s volitelným přepisem odkazů `rewriteLink` pro měření) | šablony a verze, jazyky šablon, náhled s ukázkovými daty a s daty odběratele, testovací odeslání jako druh `templates.test_send` brány odesílání, úloha `templates.prune_versions` |
| segments | doménový | tenants, audience, consent, delivery | `SegmentsPort` (pole a kontrola podmínky, příjemci a počty, registrace poskytovatele polí) | segmenty, pole segmentu, náhled počtu (ADR-282, ADR-284) |
| tracking | doménový | tenants, consent, segments | `TrackingPort` (přístroj měření pro composer `begin`, zahození záznamu neodeslané zprávy `discard`, počty otevření a kliků `engagement`, výmaz `eraseFor`, volitelný port lidských událostí `onHumanEvent` a označení události `eventInfo` pro skórování) | pixel `trackOpen` a přesměrování `trackClick` a `trackClickHead` na hostu public, rozpoznání strojových otevření a skenerů, odpojení po odvolání souhlasu, outbox `tracking.reconcile`, úloha `tracking.retention`, poskytovatel polí zapojení `clicks_30d`, `last_click_at` a `last_open_at` (ADR-292 až ADR-297) |
| privacy | doménový | tenants, audience, consent, delivery, tracking | `PrivacyPort` (výmaz z CRM s deníkem, přehrání, počet žádostí po lhůtě) | žádosti o výmaz odběratele bez vazby na CRM se schválením druhou osobou (ADR-269), výmaz maže i události měření (ADR-295) |
| campaigns | doménový | tenants, settings, audience, consent, delivery, templates, segments, tracking | | kampaně, plánování, zrušení, přehled s otevřeními a kliky, composer brány odesílání `campaigns.message` s měřením přes `TrackingPort.begin`, úloha `campaigns.dispatch`, poskytovatel polí zapojení (ADR-285 až ADR-287, ADR-292) |
| scoring | doménový | tenants, settings, audience, consent, forms, segments, tracking | `ScoringPort` (registrace akcí CRM `registerCrm`, signály z CRM `crmSignal`, krok řady `addFromSequence`, posluchači `onHandover` a `onReset`) | pravidla bodů, přehled jen s počty, skóre odběratele s auditem, přepočet, outbox `scoring.engagement`, `scoring.handover`, `scoring.crm_sync`, `scoring.tracking_reconcile` a `scoring.recalculate`, úlohy `scoring.decay`, `scoring.retention` a `scoring.handover_retry`, poskytovatel polí `score`, `score_handover` a `crm_won_at` (ADR-310 až ADR-315) |
| sequences | doménový | tenants, settings, audience, consent, delivery, forms, templates, segments, tracking, scoring | `SequencesPort` (registrace akcí CRM, signály z CRM, předání obchodníkovi) | řady, krok Zápis skóre, historie kroků v `step_log`, verze a publikace, pozastavení a archivace, zařazení, běhy a historie, composer brány odesílání `sequences.email` s měřením přes `TrackingPort.begin`, smyčka `sequences.steps`, úloha `sequences.segment_entry`, posluchači souhlasů, zámku a výmazu a potlačení (ADR-300 až ADR-306) |
| crm_connector | konektor | tenants, audience, privacy, sequences, scoring | | katalog polí, mapování na atributy, náhled a přepočet (ADR-265 až ADR-268), inbox CRM, outbox `crm_connector.confirm_erasure`, `crm_connector.refresh_field_catalog`, `crm_connector.preview_mapping` a `crm_connector.recalculate`, úlohy `crm_connector.reconcile`, `crm_connector.field_catalog` a `crm_connector.users`, signály řad z událostí leadů a `activity.created` a akce CRM pro kroky řad (ADR-306), signály skóre z leadů, aktivit a obchodů `deal.created` a `deal.stage_changed`, akce CRM pro předání (nový lead, zápis polí s If-Match) a stav polí skóre z katalogu (ADR-313, ADR-314) |

Doménový modul nezávisí na konektoru, Marketing běží i bez CRM (ADR-224, ADR-240). Obousměrné vazby jdou přes volitelné porty registrací (ADR-290): konektor CRM registruje do audience účely, popisky a příznak osobního údaje atributů z mapování (`registerAttributeUse`), moduly kampaní a měření registrují do segmentů poskytovatele polí zapojení (`registerProvider`) a modul měření registruje do consent posluchače konce souhlasu s měřením (`onTrackingConsentEnded`, ADR-295), konektor CRM registruje do řad akce v CRM a Reply-To (`registerCrm`) a řady se registrují jako posluchači do consent (`onStateChange`), audience (`onLifecycle`) a delivery (`onSuppressed`) (ADR-304, ADR-306). Poskytovatele polí segmentu mají audience, consent, delivery, tracking a campaigns, každý čte jen své schéma. Pořadí modulů v registru a migrací je tenants, settings, audit, audience, delivery, consent, forms, templates, segments, tracking, privacy, scoring, sequences, crm_connector, campaigns. Řady stojí před konektorem, protože konektor na nich závisí, skórování před oběma, protože řady i konektor závisí na něm. Skórování dostává lidské události z měření přes `TrackingPort.onHumanEvent`, konektor mu registruje akce v CRM (`ScoringPort.registerCrm`) a řady se registrují jako posluchači předání a vynulování (`onHandover`, `onReset`, ADR-318). Sdílený balíček `@crm/conditions` používají segmenty, šablony (podmínky bloků) a web. Konektor CRM zpracuje události kontaktů `contact.created`, `contact.updated`, `contact.archived`, `contact.merged` a leadů `lead.created`, `lead.status_changed`, `lead.converted`, `lead.merged` (lead nemá událost úpravy, změny zachytí rekonciliace) a `activity.created` (dočtení vazby a směru pro řady) a události výmazu. Že je CRM všechny nabízí a že klient CRM volá jen operace, parametry a pole veřejné části kontraktu CRM, hlídá `test/crm-contract.test.ts` (ADR-256). Sdílené balíčky: `@crm/standard-webhooks`, `@crm/i18n-runtime` a `@crm/email-templates` (model, kontrola, výběr jazyka a vykreslení šablon, stejné v API i ve webu, ADR-258), `@crm/outbound-gateway` (brána odchozích volání s kvótami ve Valkey a transportem s ochranou proti SSRF, ADR-255, ADR-273). Zprávu zařazuje modul do brány odesílání přes `DeliveryPort.submit` a obsah skládá vlastním composerem těsně před odesláním (kampaně druhem `campaigns.message`, ADR-286, řady druhem `sequences.email`, ADR-303), souhlas s účelem ověřuje doručení přes `ConsentPort.mayReceive`, který mu registr předá (ADR-276, ADR-277). Měření doplňuje composer, ne šablona ani doručení: u příjemce se souhlasem s měřením si vyžádá přístroj `TrackingPort.begin`, předá jeho `rewriteLink` vykreslení a `finish` uloží cíle odkazů a vloží pixel (ADR-292). Stejně to dělá composer řad `sequences.email`. Seznam odběratelů je v modulu consent, protože detail nese souhlasy a potlačení a consent závisí na audience i delivery.

## Fronty a úlohy

Inbox a outbox v `platform` s lease přes SKIP LOCKED, odstupem `outbox_retry_base_seconds` krát 2 na (pokus minus 1) do `outbox_retry_max_seconds` s náhodnou složkou, nejméně podle Retry-After, a dead letter po `outbox_max_attempts` (ADR-135). Položka dead zůstává a provoz ji vrátí do pending po opravě příčiny (`provoz.md`). Hotové a zpracované položky maže úloha `platform.retention` (ADR-328).

| Typ | Fronta | Obsluha |
|---|---|---|
| `consent.complaint_received` | outbox | stížnost odvolá souhlas s obchodním sdělením (P4) |
| `crm_connector.confirm_erasure` | outbox | potvrzení výmazu do CRM |
| `crm_connector.refresh_field_catalog` | outbox | načtení katalogu polí entity z CRM, chyba jako kód v katalogu |
| `crm_connector.preview_mapping` | outbox | náhled dopadu mapování nad vzorkem, jen počty |
| `crm_connector.recalculate` | outbox | jedna stránka přepočtu atributů, další stránku naplánuje novou zprávou |
| `scoring.engagement` | outbox, s odkladem okna skeneru | body za lidský klik, otevření a cílovou stránku po ustálení rozpoznání (ADR-310) |
| `scoring.handover` | outbox | předání do CRM: nový lead se zdrojem marketing nebo zápis skóre a stavu mql s If-Match, zablokování s kódem (ADR-313) |
| `scoring.crm_sync` | outbox | zápis aktuálního skóre a stavu do CRM po předání a vynulování, slité podle příznaku (ADR-313) |
| `scoring.tracking_reconcile` | outbox | po archivaci účelu měření odebere body z měření odběratelům bez jiného souhlasu (ADR-312) |
| `scoring.recalculate` | outbox | jedna stránka přepočtu skóre z historie (ADR-311) |
| `tracking.reconcile` | outbox | po archivaci účelu měření odpojí po dávkách odběratele bez jiného uděleného souhlasu s měřením (ADR-295) |
| `delivery.dispatch` | smyčka workeru, každou sekundu | brána odesílání: nejdřív transakční, pak hromadné zprávy (`delivery.doi_confirmation`, `templates.test_send`, `campaigns.message`, `sequences.email`), strop zpráv na odběratele a odklad composerem (defer), kontrola blokace, výmazu, zámku, souhlasu a potlačení, kvóty brány, nahřívání, nejisté zprávy (ADR-276) |
| `crm` | inbox | události kontaktů a leadů, zámek, uvolnění a dokončení výmazu (stav potvrzení `waived` se potvrdí, ADR-250) |
| `provider` | inbox | události SES ze SNS: Send, doručení, odrazy, stížnosti, odmítnutí, potvrzení odběru SNS (ADR-275) |
| `consent.pending_cleanup` | úloha, hodinově | smaže nepotvrzená přihlášení po `pending_subscriber_retention_days` |
| `platform.retention` | úloha platformy, každých 10 minut po tenantech | úklid technických front po dávkách: hotové položky outboxu a inboxu po `queue_retention_days`, zprávy v konečném stavu a události poskytovatele po `delivery_retention_days` se souhrnem výsledků, dočasné odrazy a denní čítače potvrzení. Úložiště deklaruje platforma a moduly v registru (`retention`), dead letter nikdy (ADR-326, ADR-328, `provoz/uchovani-front.md`) |
| `crm_connector.reconcile` | úloha, `crm_reconciliation_interval_hours` | rekonciliace změn z CRM |
| `crm_connector.field_catalog` | úloha, `crm_field_catalog_refresh_hours` | načtení katalogu polí kontaktu a leadu, při chybě do 5 minut znovu |
| `sequences.steps` | smyčka workeru, každou sekundu | plánovač kroků řad nad splatnými běhy se SKIP LOCKED, dávka `SEQUENCE_STEP_BATCH` (ADR-303) |
| `sequences.segment_entry` | úloha, `sequence_segment_check_minutes` | vstup do segmentu u řad se spouštěčem segment_entry (ADR-302) |
| `scoring.decay` | úloha, hodinově | rozpad skóre starších než den po dávkách se SKIP LOCKED (ADR-311) |
| `scoring.retention` | úloha, hodinově | mazání historie bodů po `score_history_retention_days` (ADR-312) |
| `scoring.handover_retry` | úloha, hodinově | nový pokus o zablokovaná předání po `handover_blocked_retry_hours` (ADR-313) |
| `crm_connector.users` | úloha, `crm_users_refresh_minutes` | aktivní uživatelé CRM pro Reply-To (ADR-306) |
| `campaigns.dispatch` | úloha, 30 s | snímek příjemců splatných naplánovaných kampaní a jejich zařazení do brány odesílání (ADR-286) |
| `delivery.domain_status` | úloha, hodinově | ověření domény, DKIM a vlastní MAIL FROM odesílacích domén u poskytovatele (ADR-279) |
| `tracking.retention` | úloha, hodinově | shrne a odpojí zprávy po `tracking_events_retention_days` a smaže shrnuté zprávy s cíli odkazů po `tracking_link_retention_days` (ADR-296) |
| `templates.prune_versions` | úloha, denně | smaže staré nepřipnuté verze šablon a hotová testovací odeslání po `template_version_retention_days` (ADR-261) |
