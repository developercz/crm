# Sladění s větví CRM (C-M1 až C-M7)

Změny CRM pro Marketing jsou ve větvi `feat/mk1-crm` (kontrakt CRM v1.53, ADR-232 až ADR-238). Marketing je napsaný za portem `CrmClient` (`apps/marketing-api/src/modules/crm_connector/client.ts`) podle veřejné části kontraktu v1.53 z této větve (stav 29. 12. 2026, commit 1c5d26c). Náhradní CRM v testech (`apps/marketing-api/test/fake-crm.ts`) má stejné chování.

| Bod CRM | Jak ho Marketing používá | Kde |
|---|---|---|
| C-M1 události výmazu (ADR-232) | `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed` s `record_type: erasure_notice` a `record_id` id žádosti. Zahrnuté záznamy čte z `GET /v1/erasure-notices/{id}` a jedná podle stavu oznámení (locked, released, completed), ne podle typu a pořadí události. Rekonciliace dohledá oznámení přes `GET /v1/erasure-notices?updated_since=` | `crm_connector/index.ts` (applyNotice, reconcile) |
| C-M2 potvrzení (ADR-233) | `POST /v1/erasure-notices/{id}/confirmation` s `{ counts: { subscribers, consent_states, doi_requests, crm_records } }` a `Idempotency-Key` rovným id žádosti. 409 dořeší podle stavu oznámení (už potvrzeno je hotovo, nedokončeno se zopakuje). Oznámení s potvrzením `not_required` nebo `confirmed` se nepotvrzuje | `client.ts` confirmErasure |
| C-M3 změny od času (ADR-234) | `GET /v1/contacts` a `/v1/leads` s `updated_since`, `sort=updated_at`, `limit` a `cursor`. Další běh od začátku předchozího úspěšného běhu minus 15 minut, duplicity zahodí porovnání `version` | `client.ts` listChanged, `RECONCILE_OVERLAP_MS` |
| C-M4 pole spravovaná integrací (ADR-235) | V první části se nepoužívají. Zápis skóre a stavu předání přijde s M11 a musí respektovat `writable` ze schématu polí | |
| C-M5 `activity.created` (ADR-236) | Inbox ho přijme a vědomě nezpracuje. Zastavení řad při `direction: inbound` přijde s enginem řad (M10) | `crm_connector/index.ts` inbox |
| C-M6 konektor marketing (ADR-237) | `GET /v1/subscribers/by-crm-ref/{crm_type}/{crm_id}/consents` vrací `{ suppressed, consents[] }` podle `docs/integrace/marketing-souhlas.md`, neznámý záznam 404. Klient `crm` realmu marketing s rolí `crm_integration` | `consent/index.ts` getConsentsByCrmRef, schéma `CrmConsentStatus` |
| C-M7 `preferred_locale` (ADR-238) | Jazyk nového odběratele z CRM a jazyk propojeného odběratele se převezme z `preferred_locale`, bez hodnoty výchozí jazyk tenanta | `crm_connector/index.ts` apply |

Klient `marketing` v registru CRM potřebuje příznak `erasure_participant` a oprávnění `crm:privacy:participate` a odběr všech tří událostí výmazu (`provoz/identita.md`).

## Po sloučení obou větví

1. Doplnit kontraktový test klienta proti `docs/integrace/crm-public-api.yaml` v main (cesty, parametry, výčty řazení a tvar `ErasureNotice`), aby rozjetí zachytilo CI (ADR-222 bod 3). Dnes ho nejde napsat bez podmíněného přeskočení, protože soubor v main ještě nové operace nemá.
2. CRM přejde na `packages/standard-webhooks` a `packages/i18n-runtime` (ADR-246) a odstraní svou kopii. Pak se odstraní test shody formátování v `packages/i18n-runtime/test/i18n-runtime.test.ts`.
3. Pokud CRM ve sloučené verzi změní tvar odpovědi souhlasu v `docs/integrace/marketing-souhlas.md`, je to změna kontraktu Marketingu s novou verzí souboru.
