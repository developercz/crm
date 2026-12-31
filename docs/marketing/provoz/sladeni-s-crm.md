# Sladění s větví CRM (C-M1 až C-M7)

Změny CRM pro Marketing jsou v main (kontrakt CRM v1.53, ADR-232 až ADR-238, navazující úpravy v1.54, ADR-250 až ADR-256, oddělení povinností u prominutí v1.55, ADR-257, veřejná část beze změny, příznak osobního údaje polí v1.56, ADR-281). Marketing je napsaný za portem `CrmClient` (`apps/marketing-api/src/modules/crm_connector/client.ts`) podle veřejné části kontraktu `docs/integrace/crm-public-api.yaml`. Shodu operací, parametrů, těl, čtených polí, výčtů a odebíraných událostí s veřejnou částí hlídá kontraktový test `apps/marketing-api/test/crm-contract.test.ts` (ADR-256). Náhradní CRM v testech (`apps/marketing-api/test/fake-crm.ts`) má stejné chování.

| Bod CRM | Jak ho Marketing používá | Kde |
|---|---|---|
| C-M1 události výmazu (ADR-232) | `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed` s `record_type: erasure_notice` a `record_id` id žádosti. Zahrnuté záznamy čte z `GET /v1/erasure-notices/{id}` a jedná podle stavu oznámení (locked, released, completed), ne podle typu a pořadí události. Rekonciliace dohledá oznámení přes `GET /v1/erasure-notices?updated_since=` | `crm_connector/index.ts` (applyNotice, reconcile) |
| C-M2 potvrzení (ADR-233) | `POST /v1/erasure-notices/{id}/confirmation` s `{ counts: { subscribers, consent_states, doi_requests, crm_records } }` a `Idempotency-Key` rovným id žádosti. 409 dořeší podle stavu oznámení (už potvrzeno je hotovo, nedokončeno se zopakuje). Oznámení s potvrzením `not_required` nebo `confirmed` se nepotvrzuje, prominuté `waived` (ADR-250) se potvrdí | `client.ts` confirmErasure |
| C-M3 změny od času (ADR-234) | `GET /v1/contacts` a `/v1/leads` s `updated_since`, `sort=updated_at`, `limit` a `cursor`. Další běh od začátku předchozího úspěšného běhu minus 15 minut, duplicity zahodí porovnání `version` | `client.ts` listChanged, `RECONCILE_OVERLAP_MS` |
| C-M4 pole spravovaná integrací (ADR-235) | V první části se nepoužívají. Zápis skóre a stavu předání přijde s M11 a musí respektovat `writable` ze schématu polí | |
| C-M5 `activity.created` (ADR-236) | Inbox ho přijme a vědomě nezpracuje. Zastavení řad při `direction: inbound` přijde s enginem řad (M10) | `crm_connector/index.ts` inbox |
| C-M6 konektor marketing (ADR-237) | `GET /v1/subscribers/by-crm-ref/{crm_type}/{crm_id}/consents` vrací `{ suppressed, consents[] }` podle `docs/integrace/marketing-souhlas.md`, neznámý záznam 404. Klient `crm` realmu marketing s rolí `crm_integration` | `consent/index.ts` getConsentsByCrmRef, schéma `CrmConsentStatus` |
| Katalog polí pro mapování (ADR-265) | `GET /v1/record-fields/{entity}` (klíč, zdroj, typ jazyka podmínek, archivace) a `GET /v1/custom-fields/schemas/{entity}` (popisek, překlady, `personal`, stav, `owner_client_id`, `writable`) pro kontakt a lead. Pole s `owner_client_id` a `writable` true spravuje Marketing a nejde mapovat. Hodnoty mapovaných polí čte převod ze stejných odpovědí `GET /v1/contacts` a `/v1/leads` včetně `custom` | `client.ts` getRecordFields, getCustomFieldSchema, `mapping.ts` |
| C-M7 `preferred_locale` (ADR-238) | Jazyk nového odběratele z CRM a jazyk propojeného odběratele se převezme z `preferred_locale`, bez hodnoty výchozí jazyk tenanta | `crm_connector/index.ts` apply |

Klient `marketing` v registru CRM potřebuje příznak `erasure_participant` a oprávnění `crm:privacy:participate` a odběr všech tří událostí výmazu (`provoz/identita.md`).

## Stav po sloučení

1. Kontraktový test klienta proti `docs/integrace/crm-public-api.yaml` je hotový (ADR-256). Při jeho zavedení se ukázalo, že konektor očekával `lead.updated`, kterou CRM nemá (lead nemá událost úpravy, ADR-234), změny leadu zachytí rekonciliace.
2. CRM přešlo na `packages/standard-webhooks` a `packages/i18n-runtime` a test shody formátování v balíčku je smazaný (ADR-255).
3. Pokud CRM změní tvar odpovědi souhlasu v `docs/integrace/marketing-souhlas.md`, je to změna kontraktu Marketingu s novou verzí souboru.
