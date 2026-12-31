# Datový model Marketingu

Podle migrací v `apps/marketing-api/migrations/<modul>`. Vlastní Postgres Marketingu, schéma na modul (ADR-35, ADR-222). Cizí klíče jen do `tenants.tenants` a uvnitř schématu modulu.

## Izolace tenantů (ADR-229, ADR-241)

- Každá datová tabulka má `tenant_id NOT NULL`, RLS zapnutou a vynucenou i pro vlastníka (`FORCE`) a jedinou politiku `tenant_isolation` podle `platform.current_tenant()`.
- Tenant nastaví platforma v transakci přes `set_config('marketing.tenant_id', id, true)`. Bez něj dotaz nevrátí nic a zápis neprojde.
- `tenants.tenants` a `tenants.identities` mají RLS bez `FORCE`. Najdou je jen funkce `tenants.resolve_tenant(issuer, organization)` a `tenants.active_tenant_ids()` se `SECURITY DEFINER`.
- Migrace po každém běhu ověří izolaci (`checkTenantIsolation`) a práva aplikační role. Role nesmí být superuživatel, mít BYPASSRLS ani vlastnit tabulky.
- Aplikační role smí do `audit.log` a `consent.evidence` jen přidávat. Verze šablon `templates.template_versions` smí číst, přidávat a mazat (uchování), nikdy měnit (ADR-261).
- Pozor: migrace pod vlastníkem, která mění data v datové tabulce, musí tenanta nastavit sama, jinak kvůli `FORCE` nic nezmění.

Jediný tenant první verze `7e000000-0000-4000-8000-000000000001` (klíč `default`) zakládá migrace `tenants/0001`. Vydavatele tokenu (realm) přiřazuje tenantovi řádek v `tenants.identities`, který se zapisuje podle prostředí (`provoz/identita.md`).

## Tabulky

| Schéma.tabulka | Obsah | Osobní údaje |
|---|---|---|
| platform.outbox | zprávy pro worker, stav, pokusy, kód chyby | ne, jen id |
| platform.inbox | tenká doručení CRM a normalizované události poskytovatele, `sender_event_id` jedinečné | ne, jen id |
| platform.job_runs | plán úloh po tenantech s lease | ne |
| platform.schema_migrations, platform.environment | historie migrací a značka prostředí | ne |
| tenants.tenants, tenants.identities | registr tenantů a vydavatelů tokenů | ne |
| settings.policies, settings.policy_state | hodnoty politik a verze pro If-Match | ne |
| settings.allowed_origins | povolené původy formulářů | ne |
| settings.sender_identity | identifikace odesílatele pro patičku obchodního sdělení: obchodní firma, sídlo, registrační údaje (ADR-260) | ne, údaje firmy |
| templates.templates | šablony: název, stav, jazyky, výchozí jazyk, platná verze | ne |
| templates.template_versions | neměnné verze obsahu jako strom bloků v JSON (ADR-258, ADR-261) | ne, obsah kampaně |
| templates.version_pins | připnutí verze kampaní nebo čekajícím testovacím odesláním, cizí klíč bez kaskády | ne |
| templates.test_sends | testovací odeslání: verze, jazyk, uživatel, stav, adresa příjemce jen do odeslání (ADR-263) | adresa uživatele do odeslání |
| audit.log | audit bez těla požadavků a bez důvodů zadaných uživatelem | id uživatele |
| audience.subscribers | adresa, otisk HMAC, jméno u odběratele bez vazby na CRM, jazyk, zdroj, odkazy na CRM, potvrzení, stav | ano, výmaz je vynuluje |
| audience.erasure_locks | zámky výmazu podle žádosti CRM | ne |
| consent.purposes, consent.purpose_versions | účely a verzované texty po jazycích | ne |
| consent.states | stav odběratele vůči účelu | pseudonymní id |
| consent.evidence | neměnný důkaz: akce, stav po akci, verze textu, jazyk, kanál, formulář, potvrzení, id položky deníku | pseudonymní id, bez IP a user agenta (P5) |
| consent.doi_requests | žádosti double opt-in s lhůtou a potvrzením, id zprávy | pseudonymní id |
| consent.journal_replays | položky deníku přehrané po obnově | ne |
| forms.forms | formuláře: účely, pole, původy, bez skriptu | ne |
| delivery.suppressions | potlačovací seznam jen s otiskem HMAC | otisk |
| delivery.messages | zprávy bez obsahu a adresy, stav a id u poskytovatele | pseudonymní id |
| delivery.doi_daily, delivery.soft_bounces | denní strop potvrzení a dočasné odrazy podle otisku | otisk |
| delivery.sending_gate | blokace odesílání po obnově | ne |
| privacy.erasures | provedené výmazy s počty a id položky deníku | pseudonymní id |
| crm_connector.records | kopie kmenových údajů kontaktů a leadů jen pro čtení s `record_version` | ano, výmaz kopii smaže |
| crm_connector.sync_state | `updated_since` a výsledek rekonciliace kontaktů, leadů a oznámení výmazu | ne |
| crm_connector.erasure_requests | oznámení výmazu z CRM (id žádosti, zahrnuté záznamy jen jako id), stav a počty | pseudonymní id |

## Stav souhlasu

`none` bez řádku, `pending` po žádosti z formuláře, `granted` po potvrzení nebo v centru preferencí, `withdrawn` po odvolání nebo odhlášení u účelu se souhlasem, `objected` po odhlášení u účelu s výjimkou pro vlastní zákazníky. Přechody jsou v `consent/states.ts` (`nextState`).
