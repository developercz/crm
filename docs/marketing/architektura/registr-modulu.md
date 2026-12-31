# Registr modulů Marketingu

Podle kódu v `apps/marketing-api/src/modules/index.ts` (ADR-33, ADR-38, ADR-240). Modul má vlastní schéma Postgresu se stejným jménem a do cizího schématu nepřistupuje. Cizí modul používá jen přes jeho port z `index.ts`. Obojí hlídá `apps/marketing-api/test/architecture.test.ts`.

## Procesy

Jeden image, role podle `MARKETING_PROCESS` (ADR-222, ADR-240).

| Proces | Trasy | Host | Co dělá |
|---|---|---|---|
| api | operace s `x-process: api` | marketing | přihlášení uživatelé realmu marketing a klient crm |
| public | `x-process: public` | forms | hostovaný formulář, výzva, odeslání s CORS, potvrzení double opt-in, centrum preferencí, odhlášení podle RFC 8058, skript pro vložení |
| inbound | `x-process: inbound` | inbound.marketing | webhooky CRM a poskytovatele, ověření podpisu, inbox, 202 |
| worker | žádné | žádný | inbox, outbox, úlohy po tenantech |

Sondy a metriky běží ve všech procesech na portu 9000 (`/healthz`, `/readyz`, `/metrics`).

## Moduly

| Modul | Kategorie | Závisí na | Port | Operace a práce |
|---|---|---|---|---|
| tenants | platforma | | `TenantsPort.info` | getCurrentUser, getMessageBundle |
| settings | platforma | tenants | `SettingsPort.activeOrigins`, `SettingsPort.senderIdentity` | politiky, povolené původy, identifikace odesílatele |
| audit | platforma | tenants | | listAudit |
| audience | doménový | tenants | `AudiencePort` (odběratelé, odkazy na CRM, zámky výmazu s původem, výmaz, úklid, atributy z CRM) | |
| delivery | doménový | tenants, audience | `DeliveryPort` (potlačení, denní strop potvrzení, zpráva double opt-in, blokace odesílání) | potlačovací seznam, outbox `delivery.send_doi`, inbox poskytovatele |
| consent | doménový | tenants, audience, delivery | `ConsentPort` (účely, žádost, stav, výmaz, přehrání deníku) | odběratelé a souhlasy, účely, potvrzení, preference, odhlášení, outbox `consent.complaint_received`, úloha `consent.pending_cleanup` |
| forms | doménový | tenants, settings, audience, consent, delivery | | formuláře, kód pro vložení, veřejné odeslání |
| templates | doménový | tenants, settings, audience, delivery | `TemplatesPort` (připnutí verze pro kampaň, vykreslení připnuté verze pro příjemce) | šablony a verze, jazyky šablon, náhled s ukázkovými daty a s daty odběratele, testovací odeslání, outbox `templates.send_test`, úloha `templates.prune_versions` |
| privacy | doménový | tenants, audience, consent, delivery | `PrivacyPort` (výmaz z CRM s deníkem, přehrání, počet žádostí po lhůtě) | žádosti o výmaz odběratele bez vazby na CRM se schválením druhou osobou (ADR-269) |
| segments | doménový | tenants, audience, consent, delivery | `SegmentsPort` (pole a kontrola podmínky, příjemci a počty, registrace poskytovatele polí) | segmenty, pole segmentu, náhled počtu (ADR-282, ADR-284) |
| campaigns | doménový | tenants, settings, audience, consent, delivery, templates, segments | | kampaně, plánování, zrušení, přehled, outbox `campaigns.send_batch`, úloha `campaigns.dispatch`, poskytovatel polí zapojení (ADR-285 až ADR-287) |
| crm_connector | konektor | tenants, audience, privacy | | katalog polí, mapování na atributy, náhled a přepočet (ADR-265 až ADR-268), inbox CRM, outbox `crm_connector.confirm_erasure`, `crm_connector.refresh_field_catalog`, `crm_connector.preview_mapping` a `crm_connector.recalculate`, úlohy `crm_connector.reconcile` a `crm_connector.field_catalog` |

Doménový modul nezávisí na konektoru, Marketing běží i bez CRM (ADR-224, ADR-240). Obousměrné vazby jdou přes volitelné porty registrací (ADR-290): konektor CRM registruje do audience účely, popisky a příznak osobního údaje atributů z mapování (`registerAttributeUse`), modul kampaní registruje do segmentů poskytovatele polí zapojení (`registerProvider`). Poskytovatele polí segmentu mají audience, consent, delivery a campaigns, každý čte jen své schéma. Sdílený balíček `@crm/conditions` používají segmenty, šablony (podmínky bloků) a web. Konektor CRM zpracuje události kontaktů `contact.created`, `contact.updated`, `contact.archived`, `contact.merged` a leadů `lead.created`, `lead.status_changed`, `lead.converted`, `lead.merged` (lead nemá událost úpravy, změny zachytí rekonciliace) a události výmazu. Že je CRM všechny nabízí a že klient CRM volá jen operace, parametry a pole veřejné části kontraktu CRM, hlídá `test/crm-contract.test.ts` (ADR-256). Sdílené balíčky: `@crm/standard-webhooks`, `@crm/i18n-runtime` a `@crm/email-templates` (model, kontrola, výběr jazyka a vykreslení šablon, stejné v API i ve webu, ADR-258), `@crm/outbound-gateway` přibude s M6 (ADR-255). Modul templates posílá testovací e-mail přes port `EmailTransport`, který mu předává registr a delivery ho znovu vyváží ze svého indexu. Seznam odběratelů je v modulu consent, protože detail nese souhlasy a potlačení a consent závisí na audience i delivery.

## Fronty a úlohy

Inbox a outbox v `platform` s lease přes SKIP LOCKED, odstupem `outbox_retry_base_seconds` krát 2 na (pokus minus 1) do `outbox_retry_max_seconds` s náhodnou složkou, nejméně podle Retry-After, a dead letter po `outbox_max_attempts` (ADR-135). Položka dead zůstává a provoz ji vrátí do pending po opravě příčiny (`provoz.md`).

| Typ | Fronta | Obsluha |
|---|---|---|
| `delivery.send_doi` | outbox | potvrzovací zpráva přes port poskytovatele, odloží se při blokaci odesílání |
| `consent.complaint_received` | outbox | stížnost odvolá souhlas s obchodním sdělením (P4) |
| `crm_connector.confirm_erasure` | outbox | potvrzení výmazu do CRM |
| `crm_connector.refresh_field_catalog` | outbox | načtení katalogu polí entity z CRM, chyba jako kód v katalogu |
| `crm_connector.preview_mapping` | outbox | náhled dopadu mapování nad vzorkem, jen počty |
| `crm_connector.recalculate` | outbox | jedna stránka přepočtu atributů, další stránku naplánuje novou zprávou |
| `templates.send_test` | outbox | testovací e-mail šablony na ověřenou adresu uživatele, odloží se při blokaci odesílání, potlačená adresa nic nedostane (ADR-263) |
| `campaigns.send_batch` | outbox | dávka příjemců snímku: znovu ověří výmaz, zámek, potlačení a souhlas, vykreslí připnutou verzi a pošle přes port EmailTransport s hlavičkami odhlášení jedním kliknutím, při výpadku poskytovatele zopakuje jen neodeslané (ADR-286) |
| `crm` | inbox | události kontaktů a leadů, zámek, uvolnění a dokončení výmazu (stav potvrzení `waived` se potvrdí, ADR-250) |
| `provider` | inbox | doručení, odrazy a stížnosti |
| `consent.pending_cleanup` | úloha, hodinově | smaže nepotvrzená přihlášení po `pending_subscriber_retention_days` |
| `crm_connector.reconcile` | úloha, `crm_reconciliation_interval_hours` | rekonciliace změn z CRM |
| `crm_connector.field_catalog` | úloha, `crm_field_catalog_refresh_hours` | načtení katalogu polí kontaktu a leadu, při chybě do 5 minut znovu |
| `campaigns.dispatch` | úloha, 30 s | snímek příjemců splatných naplánovaných kampaní a dávky do outboxu (ADR-286) |
| `templates.prune_versions` | úloha, denně | smaže staré nepřipnuté verze šablon a hotová testovací odeslání po `template_version_retention_days` (ADR-261) |
