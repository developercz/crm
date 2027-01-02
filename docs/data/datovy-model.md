# Datový model CRM

Stav: popis existujícího modelu podle snapshotu větve test/e2e, commit 555eef2. Dokument popisuje výsledný stav po všech migracích v `apps/api/migrations/*/*.sql`. Nic nenavrhuje a nemění. Každé tvrzení vychází z migrací, z kódu v `apps/api/src` nebo z `docs/adr/adr-register.md` a `docs/api/crm-openapi-v1.21.yaml`. Cesty jsou relativní ke kořeni repozitáře.

Souhrn: 17 schémat aplikace, 49 tabulek (s tabulkami `platform.database_environment` a `activities.connector_keys` z B14, třemi tabulkami `dedupe` z B9 a z C6 tabulkou `activities.origin_keys` a pěti tabulkami schématu `import` z C6 a C7), jediná partitionovaná tabulka `activities.activities` (ADR-140), rozšíření `btree_gist` a `unaccent`.

## 1. Úvod

### 1.1 Schéma na modul (ADR-35)

ADR-35 (`docs/adr/adr-register.md:20`) a `CLAUDE.md:30` určují schéma v Postgresu pro každý modul a cizí klíče jen do jádra. Modul registruje adresář migrací v registru modulů (`apps/api/src/modules/index.ts`, pole `migrations`).

| Schéma | Modul a kategorie | Tabulky | Fáze výmazu |
|---|---|---|---|
| platform | platform (platforma), tabulky používají i moduly audit, access, i18n a org | 8 | žádná |
| i18n | i18n (platforma) | 1 | žádná |
| settings | settings (platforma) | 3 | žádná |
| org | org (doménový) | 2 | žádná |
| core | core (doménový, jádro) | 4 | 5 |
| deals | deals (doménový) | 4 | 3 |
| leads | leads (doménový) | 1 | 5 |
| processes | processes, D8 (doménový) | 6 | 3 |
| tasks | tasks (doménový) | 1 | 2 |
| access | access (platforma) | 1 | žádná |
| activities | activities (doménový) | 1 | 2 |
| dedupe | dedupe (doménový) | 5 | 1 |
| attachments | attachments (doménový) | 1 | 2 |
| views | views (doménový) | 1 | žádná |
| notifications | notifications (doménový) | 1 | žádná |
| privacy | privacy (doménový) | 3 | řídí výmaz |
| fx | fx (konektor, ADR-177) | 4 | žádná |
| reports | reports (rozšíření, ADR-183 až ADR-186) | 2 | žádná, definice nenesou osobní údaje |
| config | config (rozšíření, ADR-211, ADR-212) | 2 | žádná, balíček nenese osobní údaje |

Moduly audit a search nemají vlastní migrace (`migrations: null` v `apps/api/src/modules/audit/index.ts:31` a `apps/api/src/modules/search/index.ts:24`). Auditní tabulka leží ve schématu platform. Fáze výmazu jsou v registru (`erasurePhase`), jádro a leady mají fázi 5 přes `CORE_ERASURE_PHASE` (`apps/api/src/modules/core/index.ts`), audit fázi 4 přes `AUDIT_ERASURE_PHASE` (`apps/api/src/modules/audit/index.ts`).

Rozšíření databáze:

- `btree_gist` zakládá migrace `apps/api/migrations/org/0001_assignments.sql:3` kvůli exclusion constraint na přiřazeních.
- `unaccent` ve schématu public zakládá `apps/api/migrations/platform/0005_unaccent.sql:3` kvůli hledání bez diakritiky (ADR-112).

### 1.2 Pravidla cizích klíčů

- Cizí klíč vede jen uvnitř schématu modulu, nebo do schématu core. Jediné klíče mezi schématy jsou `deals.deals.account_id` do `core.accounts` a `deals.deals.primary_contact_id` do `core.contacts` (`apps/api/migrations/deals/0001_pipelines_deals.sql:33-34`) a `legal_entity_id` z `leads.leads` a `deals.deals` do `core.legal_entities` (migrace `0005_legal_entity.sql`, ADR-176). Vše ADR-35 dovoluje.
- Žádná tabulka nemá cizí klíč do `platform.users`. Sloupce `owner_id`, `actor_id`, `assignee_id`, `created_by`, `changed_by`, `decided_by` a podobné jsou uuid uživatele z Keycloaku bez cizího klíče. Řádek v `platform.users` vzniká až při přihlášení (`apps/api/src/platform/users.ts:28-33`).
- Polymorfní vazby (`parent_type` a `parent_id` u podprocesů a příloh, `entity_type` a `entity_id` u auditu a upozornění) cizí klíč nemají.
- Ani povolené vazby do jádra nemají vždy cizí klíč: `leads.leads.converted_account_id` a `converted_contact_id`, `tasks.tasks.account_id`, `activities.activities.account_id` a `contact_id` a `dedupe.*` drží uuid jádra bez cizího klíče. Konzistenci drží aplikace.

### 1.3 Spouštění migrací

Podle `apps/api/src/platform/migrate.ts` a `apps/api/src/migrate-cli.ts`:

- Migrace běží jako Job `crm-api-migrate` s hookem PreSync v ArgoCD (`deploy/base/migrate-job.yaml`) pod vlastníkem schémat (tajemství crm/migrate).
- Pořadí určuje `migrationOrder` (`apps/api/src/platform/modules.ts:119-132`): průchod závislostmi `dependsOn` a pak pořadí registru. Výsledné pořadí adresářů je platform, i18n, org, settings, core, deals, leads, processes, tasks, access, activities, dedupe, attachments, views, notifications, privacy. Uvnitř adresáře se soubory `NNNN_nazev.sql` řadí podle čísla (`migrate.ts:16`).
- Běh drží advisory zámek 815200001 (`migrate.ts:8`, `migrate.ts:43`), takže dvě repliky Jobu nemigrují souběžně.
- Tabulku `platform.schema_migrations` a schéma platform zakládá přímo `migrate.ts:44-47`, ne migrační soubor. Klíčem je modul a název souboru, ukládá se SHA-256 obsahu.
- Změněný už aplikovaný soubor zastaví běh (`migrate.ts:56`). Každý soubor běží ve vlastní transakci spolu se zápisem do historie (`migrate.ts:61-74`).
- Destruktivní příkazy odmítne `findDestructive`: odebrání tabulky, sloupce, schématu, indexu, typu, pohledu nebo omezení, změna typu sloupce, nastavení NOT NULL na existující sloupec, přejmenování a vyprázdnění tabulky. Migrace jsou proto jen aditivní (ADR-103).
- Jedinou výjimkou je přestavba aktivit na partition `activities/0002_partition_activities.sql` podle ADR-140. Seznam `DESTRUCTIVE_EXCEPTIONS` v `migrate.ts` ji povoluje jen pro tento soubor s pevným kontrolním součtem SHA-256. Změněný obsah nebo jiný soubor se zastaví jako destruktivní. Architektonický test hlídá, že seznam má právě tuto jednu položku. Podmínka výjimky je v souboru samém: bez značky prostředí se přestavba nespustí a se značkou prod jen nad prázdnou tabulkou aktivit. Při uplatnění výjimky zapíše job do logu prostředí a počty převedených aktivit a klíčů konektorů.
- Značka prostředí: před první migrací `migrate.ts` založí tabulku `platform.database_environment` s jediným řádkem (dev, test, staging nebo prod). Hodnotu dodá povinná proměnná `CRM_DB_ENVIRONMENT` jobu migrací, kterou nastavuje každé overlay. Chybějící značka se zapíše, existující se nikdy nepřepisuje a neshoda s proměnnou zastaví běh před první migrací (ADR-140).

### 1.4 Role databáze (ADR-131)

`grantRuntime` (`apps/api/src/platform/migrate.ts:85-115`) po každém běhu migrací nastaví práva role API `crm_app` (proměnná `APP_DB_ROLE` v `deploy/base/migrate-job.yaml`):

- Pro každé schéma, které vlastní uživatel migrací, kromě public a systémových: USAGE na schéma, SELECT, INSERT, UPDATE a DELETE na všechny tabulky, USAGE a SELECT na sekvence. TRUNCATE, REFERENCES a TRIGGER se odebírají.
- EXECUTE na funkce těchto schémat. Funkce s odebraným EXECUTE pro PUBLIC (správa partition aktivit) tak spustí jen vlastník a API.
- Výchozí práva vlastníka (ALTER DEFAULT PRIVILEGES) pro tabulky a sekvence, takže tabulka vzniklá příští migrací má práva API hned při založení, ještě před doběhnutím `grantRuntime`.
- `platform.schema_migrations` a `platform.database_environment` jsou pro API jen ke čtení.
- `platform.audit_events` je pro API jen pro přidávání. UPDATE je povolený jen na sloupec `reason`, který maže výmaz osobních údajů (ADR-59).
- Neexistující role zastaví nastavení práv (`migrate.ts:90-91`).
- API se připojuje s poolem nejvýš 10 spojení na proces (`apps/api/src/platform/db.ts:540`).

### 1.5 Konvence

- **Identifikátory.** Doménové záznamy mají primární klíč uuid, který generuje aplikace (`randomUUID`), databáze výchozí hodnotu nemá. Výjimkou jsou seed řádky (pevná uuid výchozích definic podprocesů, `gen_random_uuid` u jazyka cs-CZ). Append-only záznamy mají bigserial: `platform.audit_events`, `deals.history`, `processes.history`, `dedupe.candidates`. Kontrakt je u nich vede jako integer.
- **Verze pro If-Match.** Měnitelné agregáty mají sloupec `version integer NOT NULL DEFAULT 1`. Aplikace ho zvyšuje při každé změně, vrací ho v ETag a vyžaduje v If-Match (`apps/api/src/platform/http.ts:7-11`, kontrakt `docs/api/crm-openapi-v1.21.yaml:102`). Verze slouží i jako `aggregate_version` událostí. Bez sloupce version jsou append-only a technické tabulky (outbox, inbox, idempotence, audit, historie, schema_migrations, definition_versions, approval_steps, locked_records, module_runs, notifications).
- **Časy.** Okamžiky jsou `timestamptz` (`created_at`, `updated_at`, `occurred_at`, `due_at`). Obchodní dny jsou `date` (`expected_close_date`, `closed_at`, `on_hold_until`, `valid_from`, `valid_to`). Ovladač čte date jako řetězec RRRR-MM-DD, aby se den neposouval pásmem (`apps/api/src/platform/db.ts:536-537`). Den se počítá v pásmu politiky company_timezone (ADR-69).
- **Peníze.** Částky jsou `numeric(14,2)` se samostatným sloupcem měny `char(3)`. Měnu `deals.deals.currency` omezuje CHECK jen na formát kódu ISO 4217, povolené měny nových částek určuje politika `allowed_currencies` (ADR-181). Procenta slevy jsou `numeric(5,2)`, pravděpodobnost `numeric(5,4)` v rozsahu 0 až 1. Ovladač čte numeric jako řetězec (`db.ts:6-7`) a aplikace počítá v haléřích přes BigInt (`apps/api/src/platform/money.ts`). Prahy částek pravidel slev jsou po měnách v jsonb `min_discount_amounts` (ADR-77).
- **Archivace místo mazání.** Firmy, kontakty, týmy a pohledy mají `status` active nebo archived. Sloučený záznam nese `merged_into_id` (ADR-68).
- **Překlady.** Konfigurované názvy mají jsonb `*_translations` (ADR-96).
- **Kdo změnil.** Nastavení má `changed_by` a `changed_at` bez výchozí hodnoty, starší řádky mají null (ADR-123).
- **Anonymizace.** Kontakt a lead dostanou místo příjmení značku `anonymized`, ostatní osobní pole null a čas `anonymized_at` (`apps/api/src/modules/core/erasure.ts:13`, `apps/api/src/modules/leads/erasure.ts:12`). Příloha dostane název `anonymized` a soubor se smaže z úložiště, úkol dostane název `anonymized`. Volný text obchodů, podprocesů a auditu se vyprázdní. Příznak `erasure_pending` zamyká kontakt a lead po dobu žádosti (ADR-83). Vyplněné `anonymized_at` kontaktu nebo leadu po skončení žádosti brání zápisu navázaných dat (aktivity, přílohy, úkoly, vazby, obchody, podprocesy) a `anonymized_at` úkolu změně jeho názvu, obojí 409 `subject-anonymized` (ADR-170). Kontrola čte řádek subjektu se sdíleným zámkem (`FOR SHARE`) v transakci zápisu, migrace ani nový sloupec nejsou potřeba. Výmaz zruší aktivní podprocesy zahrnutých leadů (ADR-171).
- **Sloučení.** Vyplněné `merged_into_id` firmy, kontaktu nebo leadu brání zápisu navázaných dat, 409 `conflict` (ADR-172). Sloučení přesouvá odkazy jednou ve své transakci a zamyká oba záznamy výhradně, zápis čte stav záznamu se sdíleným zámkem, u firmy nově také (`accountForWrite`), takže nová data nezůstanou u archivovaného záznamu.
- **Vlastní pole.** Firma, kontakt, lead a obchod mají jsonb `custom` s výchozí hodnotou `{}` (leady a obchody od migrací `leads/0007_custom.sql` a `deals/0009_custom.sql`). Klíče a typy hodnot popisují metadata v `platform.custom_fields`, hodnoty ověřuje API v transakci zápisu podle metadat čtených se sdíleným zámkem (`apps/api/src/platform/custom-fields.ts`, ADR-196, ADR-197). Databáze tvar hodnot nehlídá. Výrazové indexy nad vlastními poli se podle měření nezakládají, index za běhu podle metadat zamítnut a případný index přijde aditivní migrací modulu (ADR-208, ADR-210). Import plní hodnoty jen u nově zakládaných záznamů podle mapování zdroje (ADR-204), sloučení duplicit doplní přeživšímu chybějící hodnoty nebo hodnoty podle volby (ADR-205) a každou změnu hodnot úpravou nebo sloučením zapíše platforma do `platform.custom_value_history` (ADR-207). Validační pravidla (`platform.validation_rules`) a rozložení (`settings.page_layouts`) jsou konfigurace a na data záznamů zpětně nepůsobí, pravidla se vyhodnocují při dalším uživatelském zápisu (ADR-201).

## 2. Tabulky po schématech

Partitionovaná je jen `activities.activities` (2.11). U ostatních tabulek je sloupec Part. „ne“. Indexy jsou uvedené mimo indexy primárních klíčů. Popis „částečný“ znamená index jen nad řádky splňujícími uvedenou podmínku.

### 2.1 platform

Migrace: `apps/api/migrations/platform/0001_init.sql` až `0017_user_time_zone.sql`, tabulku historie migrací zakládá `apps/api/src/platform/migrate.ts:45`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| schema_migrations | historie aplikovaných migrací | module, name, checksum, applied_at | module, name | žádné | jen PK | žádné | ne | ne |
| database_environment | značka prostředí databáze, jediný řádek, zakládá ji `migrate.ts` (ADR-140) | id (vždy 1), kind (dev, test, staging, prod), recorded_at | id | žádné | jen PK | žádné | ne | ne |
| outbox | události ke zveřejnění, zápis v transakci změny (ADR-36) | event_id, type, version, producer, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, actor, data, published_at, lease_until, attempts, redelivery_handlers (migrace 0011, odběratelé přehrané události, ADR-135), traceparent (migrace 0014, kontext stopy původce pro odkaz ze spanu doručení, docs/provoz/observabilita-slo.md) | event_id | žádné | jen PK, CHECK outbox_traceparent_format | outbox_unpublished (occurred_at), částečný: published_at prázdné<br>outbox_published (published_at), částečný: published_at vyplněné | ne | podle ADR-61 jen identifikátory, schéma `data` hlídá katalog událostí. Mazání zveřejněných po 30 dnech kromě událostí s položkou inboxu ve stavu dead (ADR-135) |
| inbox | stav zpracování události každým odběratelem, dead letter | handler, event_id, status (processed, failed, dead, closed), attempts, last_error, processed_at, closed_at a close_cause (orphaned, unknown_handler) (migrace 0012, uzavření nepřehratelné položky, ADR-158) | handler, event_id | žádné (event_id do outbox bez FK) | jen PK, kontrola close_cause | inbox_dead (handler), částečný: status dead<br>inbox_dead_event (event_id), částečný: status dead (migrace 0011, úklid a replay)<br>inbox_processed (processed_at), částečný: status processed (migrace 0025, CONCURRENTLY)<br>inbox_closed (closed_at), částečný: status closed (migrace 0026, CONCURRENTLY) | ne | `last_error` ukládá jen typ chyby, kód a id pokusu, podrobnosti jsou v logu pod stejným id pokusu (ADR-142, B6). Mazání processed po 30 dnech od zpracování a closed po 30 dnech od uzavření (ADR-327). Dead a failed zůstávají do replay (ADR-135) |
| idempotency_keys | výsledek požadavku s Idempotency-Key bez těla odpovědi (ADR-142) | user_id, operation_id, key, request_hash, status_code, response_headers, resource_id, result_ids, problem_type, problem_key, problem_args (migrace 0013), response_body, created_at | user_id, operation_id, key | žádné | jen PK, po vydání 2 B6 CHECK `response_body IS NULL` | idempotency_created (created_at) | ne | Odkaz na záznam jen ve tvaru identifikátorů, kódů a čísel, opakování čte aktuální stav záznamu. `response_body` nese jen řádky starých podů před vydáním 1 B6, maže se po 24 hodinách. Postup `docs/provoz/technicka-uloziste.md` |
| audit_events | auditní stopa bez hodnot polí | id (bigserial), occurred_at, actor_type, actor_id, action, outcome, entity_type, entity_id, changed_fields, reason, correlation_id | id | žádné | jen PK | audit_entity (entity_type, entity_id, occurred_at sestupně)<br>audit_actor (actor_id, occurred_at sestupně)<br>audit_time (occurred_at sestupně, id sestupně)<br>audit_action (action, occurred_at sestupně, id sestupně) | ne | `reason` je volný text. Výmaz ho maže u záznamů subjektu funkcí `clearAuditReasons` (`apps/api/src/platform/audit.ts`). Typy contact a lead maže modul `audit` ve fázi 4 před vlastníky subjektu, typy deal, process a task moduly `deals`, `processes` (fáze 3) a `tasks` (fáze 2). Retence není |
| role_permissions | přepsané přiřazení oprávnění rolím, chybějící řádek znamená výchozí z kontraktu | role, permissions (text[]), version, changed_by, changed_at | role | žádné | jen PK | žádné | ne | ne |
| settings_version | čítač verze nastavení pro zneplatnění cache oprávnění, politik a flagů ve všech podech (ADR-136). Zvyšuje ho jen `settingsChanged` (`apps/api/src/platform/settings-version.ts`) v transakci změny spolu s `pg_notify` na kanál `crm_settings` | id (smallint, jen 1), version (bigint), changed_at | id | žádné | jen PK, kontrola id = 1 | žádné | ne | ne |
| validation_rules | validační pravidla firem, kontaktů, leadů a obchodů (ADR-200, ADR-201, migrace 0019). Podmínka je strom JSON jazyka podmínek ověřený při uložení funkcemi `createValidationRule` a `updateValidationRule` (`apps/api/src/platform/validation-rules.ts`), vyhodnocuje ji obsluha uživatelského zápisu v transakci | id, entity, name, description, active, operations (text[]), condition (jsonb), error_field, message, message_translations, version, created_by, created_at, changed_by, changed_at | id | žádné | jen PK, kontroly entity, operací (transition jen lead a deal) a délek | validation_rules_active (entity) WHERE active | ne | ne, pravidla osobní údaje nenesou |
| lead_conversion_mapping | přenos vlastních polí leadu do nové firmy, kontaktu a obchodu při konverzi (ADR-203, migrace 0020). Jeden řádek s verzí pro If-Match, zapisuje jen `replaceMapping` (`apps/api/src/platform/conversion-mapping.ts`) po kontrole typů proti `custom_fields` | id (smallint, jen 1), items (jsonb), version, changed_by, changed_at | id | žádné | jen PK, kontrola id = 1 | žádné | ne | ne |
| custom_value_history | historie změn hodnot vlastních polí firem, kontaktů, leadů a obchodů (ADR-207, migrace 0021). Zapisuje platforma v transakci úpravy (`ctx.customFields.prepare` v režimu update s id záznamu) a sloučení (`recordCustomValueChanges` v `apps/api/src/platform/custom-value-history.ts`), čte operace listCustomFieldHistory modulu `settings` s rozsahem dat záznamu, úklid úloha `platform.custom_value_history_retention` podle politiky `custom_value_history_retention_days` | id (bigserial), entity, record_id, field_key, old_value (jsonb), new_value (jsonb), source, actor_type (user nebo client, migrace 0024, ADR-235) (user, merge), actor_id, changed_at, anonymized_at | id | žádné | jen PK, kontroly entity, vzoru klíče, zdroje a prázdných hodnot u anonymizovaného řádku | custom_value_history_record (entity, record_id, id sestupně)<br>custom_value_history_changed (changed_at) | ne | ano, staré a nové hodnoty. Výmaz ve fázi vlastníka entity: kontakt a lead všechny hodnoty záznamu, obchod hodnoty polí s příznakem osobního údaje (`anonymizeCustomValueHistory`) |
| custom_fields | metadata vlastních polí firem, kontaktů, leadů a obchodů (ADR-197). Klíč jedinečný v entitě navždy, archivace řádek nemaže. Zapisují jen `createCustomField` a `updateCustomField` (`apps/api/src/platform/custom-fields.ts`) spolu se `settingsChanged` | id, entity, key, type, label, label_translations, help_text, help_text_translations, required, default_value, personal, status, position, options, max_length, scale, ref_entity, owner_client_id (integrační klient, který jako jediný zapisuje hodnotu, ADR-235), version, created_by, created_at, changed_by, changed_at | id | žádné | custom_fields_entity_key_key (entity, key)<br>kontroly typu, entity, vzoru klíče, ref_entity jen u record, scale jen u number, max_length jen u textu, archivované není povinné, custom_fields_owner_client (pole spravované integrací není povinné ani nemá výchozí hodnotu, migrace 0024) | custom_fields_entity (entity, status, position) | ne | ne, metadata osobní údaje nenesou |
| feature_flags | feature flagy a kill switch modulů (ADR-34, ADR-137). Klíč `module.<id>` nebo `feature.<klíč>`, chybějící řádek znamená výchozí hodnotu z registru a `x-feature-catalog`. Zapisuje jen `writeFeatureFlag` (`apps/api/src/platform/features.ts`) spolu se `settingsChanged`. Důvod změny je jen v auditu | key, enabled, version, changed_by, changed_at | key | žádné | jen PK, kontrola vzoru klíče | žádné | ne | ne |
| users | poslední známý stav uživatele z přihlášení (ADR-90). `active` mění jen úloha `platform.user_status_sync` podle Keycloaku, přihlášení ho nepřepíše (ADR-138, migrace 0009). `sensitive_grants` je čítač získaných citlivých oprávnění pro metriku `crm_sensitive_access_grants_total`, jen roste (ADR-90, migrace 0016) | id, display_name, email, roles, sensitive_permissions, sensitive_grants, active, version, first_seen_at, last_seen_at, status_checked_at (poslední úspěšná kontrola), deactivated_at, deactivation_cause (disabled, deleted) | id | žádné | jen PK, kontrola deactivation_cause, sensitive_grants >= 0 | users_roles GIN (roles)<br>users_status_checked (status_checked_at NULLS FIRST, id) pro dávku úlohy | ne | ano, jméno a e-mail zaměstnance. Mimo rozsah výmazu ADR-59, anonymizace není |
| job_leases | lease úloh plánovače s vlastními transakcemi, exkluzivita mezi pody bez obalující transakce (migrace 0010, úloha platform.user_status_sync) | name, holder, lease_until, acquired_at | name | žádné | jen PK | žádné | ne | ne |
| quota_daily_usage | denní čítače kvót (ADR-163, migrace 0015): denní strop citlivé operace `in:<operace>` (plné tělo e-mailu) a denní spotřeba odchozích volání `out:<systém>` po dávkách. Den v pásmu `company_timezone`. Strop zvyšuje `DailyQuota.consume` jedním příkazem INSERT ON CONFLICT s podmínkou na strop v transakci operace (`apps/api/src/platform/quota-daily.ts`) | quota_key, subject (id uživatele, id účtu zdroje nebo `-`), day, count, limited_at (první odmítnutí stropem v daném dni, podle něj audit `quota.daily_exceeded` jen jednou za den), updated_at | quota_key, subject, day | žádné | jen PK, kontroly tvaru klíče, subjektu a nezáporného počtu | quota_daily_usage_day (day) pro úklid | ne | ne, subjekt je id uživatele CRM jako v auditu, nikdy e-mail (ADR-142). Úklid dnů starších 400 dnů po dávkách v `platform.housekeeping` (ADR-326) |
| user_preferences | nastavení uživatele: jazyk (ADR-96) a časové pásmo (ADR-178, migrace 0017, null znamená pásmo právního subjektu) | user_id, locale, time_zone, version, updated_at | user_id | user_id do platform.users | jen PK | žádné | ne | ne |

### 2.2 i18n

Migrace: `apps/api/migrations/i18n/0001_locales.sql`, `0002_locales_changed_by.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| locales | jazykové verze a přeložené texty UI z API (ADR-96, ADR-108) | id, code, name, enabled, fallback, messages (jsonb), messages_version, version, changed_by, changed_at | id | žádné | code | žádné | ne | ne |

Seed: jazyk cs-CZ zapnutý bez fallbacku.

### 2.3 settings

Migrace: `apps/api/migrations/settings/0001_reason_codes.sql` až `0005_page_layouts.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| reason_codes | číselníky důvodů diskvalifikace leadu a prohry obchodu (ADR-47). Spravuje je /v1/settings/reason-codes, čte každý přihlášený a integrační klient přes GET /v1/reason-codes bez version a changed_by (ADR-220) | list, code, label, label_translations, active, order, version, changed_by, changed_at | list, code | žádné | jen PK | žádné | ne | ne |
| policies | politiky firmy v jednom řádku (ADR-62, ADR-74) | id (vždy 1), values (jsonb), version, changed_by, changed_at | id | žádné | jen PK | žádné | ne | ne |
| mail_visibility | náhled metadat e-mailů podřízených pro firmu nebo tým (ADR-42, ADR-109) | scope_type, scope_key, scope_id, manager_metadata_visible, reason, changed_by, changed_at, version | scope_type, scope_key | žádné | jen PK | žádné | ne | ne, `reason` se týká nastavení |
| page_layouts | rozložení detailu a formulářů firem, kontaktů, leadů a obchodů (ADR-202, migrace 0005). Sekce a pole jsou jsonb ověřený proti `x-record-fields` a vlastním polím (`apps/api/src/modules/settings/layouts.ts`). Jen ovládání, data ani oprávnění nemění | id, entity, name, status, is_default, roles (text[]), priority, sections (jsonb), version, created_by, created_at, changed_by, changed_at | id | žádné | page_layouts_one_default (entity) WHERE is_default, kontrola archivované bez rolí a výchozího příznaku | jen PK | ne | ne |
| page_layout_roles | přiřazení role rozložení entity, role nejvýš jednomu aktivnímu rozložení (ADR-202). Změny se řadí transakčním advisory zámkem entity | entity, role, layout_id | entity, role | layout_id → settings.page_layouts | jen PK | žádné | ne | ne |

Seed: osm výchozích důvodů podle ADR-47 a jeden řádek politik.

### 2.4 org

Migrace: `apps/api/migrations/org/0001_assignments.sql`, `0002_teams.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| assignments | nadřízený a tým uživatele s platností od a do (ADR-58, ADR-70) | id, user_id, manager_id, team_id, valid_from, valid_to, reason, created_by, created_at, version | id | team_id do org.teams | exclusion: jeden user_id nesmí mít překrývající se interval (GiST) | assignments_team (team_id)<br>assignments_user (user_id, valid_from)<br>assignments_manager (manager_id) | ne | jen vztahy zaměstnanců a volný text `reason`, bez anonymizace |
| teams | týmy, jen archivace (ADR-70) | id, name, status, version, created_at, updated_at | id | žádné | jen PK | žádné | ne | ne |

### 2.5 core

Migrace: `apps/api/migrations/core/0001_accounts.sql` až `0008_work_calendars_validate.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| legal_entities | právní subjekty, dimenze dat (ADR-176) | id, name, country, currency, default_locale, time_zone, calendar_id (ADR-178, migrace 0007), is_default, status, version, created_at, updated_at | id | calendar_id do core.work_calendars (NOT VALID, ověřený v migraci 0008) | legal_entities_default (is_default), částečný: is_default | jen PK a unikátní | ne | ne. Migrace zakládá výchozí subjekt `e0000000-0000-4000-8000-000000000001` (CZ, CZK, cs-CZ, Europe/Prague). CHECK: výchozí subjekt nesmí být archivovaný, formáty kódů země, měny, jazyka a pásma |
| work_calendars | pracovní kalendáře (ADR-178, migrace 0007): pracovní dny v týdnu, pracovní doba a pravidla svátků jako JSON (druh fixed, easter, nth_weekday, date, náhradní den, roky platnosti). Rozšíření dědí svátky jednoho celostátního kalendáře | id, code, name, name_translations, country, region, extends_id, weekdays (smallint[]), work_start, work_end, holidays (jsonb), status, version, changed_by, created_at, updated_at | id | extends_id do core.work_calendars | code | jen PK a unikátní | ne | ne. Migrace zakládá kalendáře CZ, DE, PL, ES, IT, US, GB-ENG, GB-SCT a GB-NIR s id `c0000000-0000-4000-8000-00000000000N`. CHECK: tvar kódu, země, regionu a času, pracovní dny 1 až 7, začátek před koncem pracovní doby. Jednoúrovňové rozšíření a tvar pravidel hlídá aplikace |
| accounts | firmy (ADR-55, ADR-68) | id, name, ico, dic, erp_id, legal_entity_id, owner_id, status, merged_into_id, custom, version, created_at, updated_at | id | merged_into_id do core.accounts<br>legal_entity_id do core.legal_entities | accounts_ico_active (ico), částečný: status active a ico vyplněné<br>accounts_erp_id (erp_id), částečný: erp_id vyplněné a merged_into_id prázdné | accounts_owner (owner_id)<br>accounts_list (created_at sestupně, id sestupně)<br>accounts_name_search (lower(name) s text_pattern_ops)<br>accounts_sort_name (name s kolací cs-x-icu, id)<br>accounts_ico (ico), částečný: ico vyplněné | ne | firma se nepovažuje za subjekt výmazu (ADR-59 jmenuje kontakt a lead). Název a `custom` se neanonymizují |
| contacts | kontakty, subjekt výmazu | id, account_id, legal_entity_id, first_name, last_name, email, phone, preferred_locale (kód BCP 47, kontrola tvaru, migrace 0009, ADR-238), owner_id, master_source, status, merged_into_id, anonymized_at, erasure_pending, custom, version, created_at, updated_at | id | account_id do core.accounts<br>merged_into_id do core.contacts<br>legal_entity_id do core.legal_entities | jen PK | contacts_account (account_id)<br>contacts_owner (owner_id)<br>contacts_list (created_at sestupně, id sestupně)<br>contacts_email (lower(email))<br>contacts_phone (phone)<br>contacts_name_search (lower(last_name) s text_pattern_ops)<br>contacts_sort_last_name (last_name s kolací cs-x-icu, id)<br>contacts_merged_into (merged_into_id), částečný: vyplněné<br>contacts_sort_updated (updated_at, id) pro updated_since a řazení updated_at, migrace 0009 (ADR-234) | ne | ano. Fáze 4: first_name, email, phone null, last_name `anonymized`, custom prázdné, anonymized_at (`apps/api/src/modules/core/erasure.ts:9-23`) |

### 2.6 deals

Migrace: `apps/api/migrations/deals/0001_pipelines_deals.sql` až `0008_currency_format_validate.sql`. Migrace 0007 a 0008 nahrazují kontrolu měny na CZK a EUR kontrolou formátu kódu ISO 4217 `deals_currency_format`, povolené měny určuje politika `allowed_currencies` (ADR-181). Zrušení původní kontroly je jmenovaná výjimka z aditivních migrací podle návrhu ADR-182.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| pipelines | pipeline obchodů (ADR-54) | id, name, name_translations, team_id, version, created_at, updated_at, changed_by, changed_at | id | žádné (team_id bez FK do org) | jen PK | žádné | ne | ne |
| stages | fáze pipeline s příznaky výsledku a branami (ADR-45, ADR-49, ADR-72) | id, pipeline_id, name, name_translations, probability, forecast_category, order, is_won, is_lost, archived, gates (jsonb) | id | pipeline_id do deals.pipelines | jen PK | stages_pipeline (pipeline_id, order) | ne | ne |
| deals | obchody, stav se odvozuje z fáze (ADR-45) | id, name, account_id, primary_contact_id, pipeline_id, stage_id, legal_entity_id, currency, amount, list_amount, probability, forecast_category, expected_close_date, closed_at, owner_id, actual_amount, loss_reason_code, loss_note, reopened_count, on_hold, on_hold_until, hold_reason, has_line_items, custom, version, created_at, updated_at | id | account_id do core.accounts<br>primary_contact_id do core.contacts<br>pipeline_id do deals.pipelines<br>stage_id do deals.stages<br>legal_entity_id do core.legal_entities | jen PK | deals_owner (owner_id)<br>deals_account (account_id)<br>deals_stage (stage_id)<br>deals_list (created_at sestupně, id sestupně)<br>deals_hold_until (on_hold_until), částečný: on_hold<br>deals_sort_name (name s kolací cs-x-icu, id)<br>deals_sort_amount (amount, id)<br>deals_sort_close_asc (expected_close_date vzestupně, prázdné na konci, id)<br>deals_sort_close_desc (expected_close_date sestupně, prázdné na konci, id sestupně)<br>deals_pipeline (pipeline_id)<br>deals_primary_contact (primary_contact_id), částečný: vyplněné | ne | volný text. Fáze 3: loss_note a hold_reason null u obchodů s hlavním kontaktem z výmazu a obchodů z konverze leadu z výmazu (`apps/api/src/modules/deals/index.ts`). Ze `custom` se odeberou klíče polí s příznakem osobního údaje včetně archivovaných (ADR-198). Název obchodu se neanonymizuje |
| history | historie obchodu s hodnotami platnými při změně, vstup forecastu (ADR-32, ADR-40, ADR-100) | id (bigserial), deal_id, occurred_at, actor_id, change_type, cause, from_stage_id, to_stage_id, from_status, to_status, currency, amount, probability, forecast_category, on_hold, on_hold_until, actual_amount, closed_at, loss_reason_code, from_account_id, from_pipeline_id, to_pipeline_id, transient, reason | id | deal_id do deals.deals | jen PK | history_deal (deal_id, id) | ne | `reason` je volný text. Fáze 3 ho maže u stejných obchodů jako výše |

Položky obchodu (ADR-53, ADR-64) tabulku nemají. Obchod nese jen příznak `has_line_items`. Podrobnosti v 5.2.

### 2.7 leads

Migrace: `apps/api/migrations/leads/0001_leads.sql` až `0006_legal_entity_validate.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| leads | leady se stavovým modelem (ADR-31, ADR-44, ADR-69), subjekt výmazu | id, first_name, last_name, company_name, email, phone, preferred_locale (kód BCP 47, kontrola tvaru, migrace 0008, ADR-238), source (web, eshop, manual, import, referral, marketing, kontrola `leads_source_values` z migrace 0009 a 0010 jako výjimka ADR-317), status, legal_entity_id, owner_id, disqualification_reason_code, disqualification_note, first_response_due_at, merged_into_id, anonymized_at, erasure_pending, converted_account_id, converted_contact_id, converted_deal_id, custom, version, created_at, updated_at | id | merged_into_id do leads.leads | jen PK | leads_owner (owner_id)<br>leads_list (created_at sestupně, id sestupně)<br>leads_status (status)<br>leads_sort_last_name (last_name s kolací cs-x-icu, id)<br>leads_sort_company_asc (company_name s kolací vzestupně, prázdné na konci, id)<br>leads_sort_company_desc (company_name s kolací sestupně, prázdné na konci, id sestupně)<br>leads_sort_first_response (first_response_due_at, id)<br>leads_converted_account, leads_converted_contact, leads_merged_into (vždy částečný: vyplněné)<br>leads_sort_updated (updated_at, id) pro updated_since a řazení updated_at, migrace 0008 (ADR-234) | ne | ano. Fáze 4: first_name, company_name, email, phone, disqualification_note null, custom prázdné, last_name `anonymized`, anonymized_at (`apps/api/src/modules/leads/erasure.ts`) |

### 2.8 processes

Migrace: `apps/api/migrations/processes/0001_processes.sql` až `0007_deadline_calendar.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| definitions | aktuální definice podprocesu, jedna na typ (ADR-54, ADR-63) | id, type, name, name_translations, attachable_to, resolver_roles (text[], ADR-175), stages (jsonb), version, updated_at, changed_by, changed_at | id | žádné | type | žádné | ne | ne |
| definition_versions | neměnné verze definic pro běžící instance (ADR-54) | definition_id, version, name, attachable_to, resolver_roles, stages, created_at | definition_id, version | definition_id do processes.definitions | jen PK | žádné | ne | ne |
| instances | běžící a ukončené podprocesy na leadu nebo obchodu (ADR-49) | id, definition_id, definition_version, type, parent_type, parent_id, transferred_from_lead_id, subject_attachment_id, policy_snapshot, deadline_calendar (snapshot kalendáře a pásma subjektu pro lhůty v pracovním čase, ADR-178, migrace 0007, null pro skutečný čas), stage_id, status, assignee_id, assignee_role, unassigned, requested_by, due_at, started_at, finished_at, version, approval_snapshot, approval_rules, required_level, sla_breached_at | id | definition_id do processes.definitions<br>definition_id a definition_version do processes.definition_versions | instances_one_active (parent_type, parent_id, type), částečný: status active | instances_parent (parent_type, parent_id)<br>instances_assignee (assignee_id), částečný: active<br>instances_role (assignee_role), částečný: active<br>instances_list (started_at sestupně, id sestupně)<br>instances_due (due_at), částečný: active a sla_breached_at prázdné | ne | ne, jen identifikátory a snapshoty čísel |
| history | historie podprocesu. actor_id je null u systémových změn, například uplynutí lhůty a přeřazení kroku neaktivního uživatele s assignment_cause assignee_inactive (ADR-150) | id (bigserial), process_id, occurred_at, actor_id, change_type, from_stage_id, to_stage_id, assignee_id, assignment_cause, attachment_id, level, decision, envelope_status, from_parent, comment | id | process_id do processes.instances | jen PK | history_process (process_id, id)<br>history_from_parent (from_parent->>'parent_id'), částečný: from_parent vyplněné | ne | `comment` je volný text. Fáze 3 nejdřív zruší aktivní podprocesy leadů z výmazu se záznamem cancelled bez aktéra a s kódem erased (ADR-171) a pak maže komentáře u podprocesů leadů z výmazu, podprocesů přenesených z nich a podprocesů zasažených obchodů, kromě kódu erased (`apps/api/src/modules/processes/index.ts`, `cancelErased` v `instances.ts`) |
| discount_rules | pravidla schválení slevy po úrovních (ADR-50, ADR-77, ADR-81) | id, level, combine, min_discount_percent, min_discount_amounts, max_margin_percent, approver (jsonb), sla_hours, active, version, updated_at, changed_by, changed_at | id | žádné | jen PK | žádné | ne | ne |
| approval_steps | úrovně schválení jedné instance (ADR-76, ADR-86) | process_id, level, approver_kind, manager_level, approver_role, approver_id, assignment_cause, unassigned, triggered_by, sla_hours, assigned_at, due_at, decision, decided_by, decided_at, comment | process_id, level | process_id do processes.instances | jen PK | žádné | ne | `comment` je volný text, fáze 3 ho maže stejně jako historii |

Seed: tři výchozí definice (předprodej, právní kontrola, schválení slevy) a jejich první verze.

### 2.9 tasks

Migrace: `apps/api/migrations/tasks/0001_tasks.sql` až `0006_contact_validate.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| tasks | úkoly navázané nejvýš na jeden obchod, firmu, lead nebo kontakt (kontrola `tasks_one_related`, migrace 0005 a 0006, ADR-316) | id, title, due_at, status, assignee_id, deal_id, account_id, lead_id, contact_id, created_by, source_ref, anonymized_at, version, created_at, updated_at | id | žádné | source_ref | tasks_assignee (assignee_id, status, due_at)<br>tasks_list (due_at, id)<br>tasks_deal, tasks_account, tasks_lead, tasks_contact (odkaz, due_at, id), částečné: odkaz vyplněný<br>tasks_created_by (created_by), částečný: vyplněné | ne | ano, název. Fáze 2: title `anonymized` a anonymized_at u úkolů leadů a kontaktů z výmazu a zasažených obchodů (`apps/api/src/modules/tasks/index.ts:115-127`) |

### 2.10 access

Migrace: `apps/api/migrations/access/0001_role_changes.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| role_permission_changes | žádosti o změnu citlivých oprávnění se schválením druhou osobou (ADR-78, ADR-90) | id, role, added, removed, reason, status, requested_by, requested_at, expires_at, decided_by, decided_at, decision_comment, version | id | žádné | role_changes_one_pending (role), částečný: status pending | žádné | ne | ne, volný text se týká rolí |

### 2.11 activities

Migrace: `apps/api/migrations/activities/0001_activities.sql` a přestavba na partition `0002_partition_activities.sql` (ADR-140, ADR-145).

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| activities | hovory, e-maily (metadata a úryvek, ADR-27), schůzky, poznámky, stavy objednávek | id, kind, direction (inbound, outbound nebo null, migrace 0004, ADR-236), occurred_at, subject, body_snippet, account_id, contact_id, deal_id, lead_id, actor_id, source_system, external_id, duration_seconds, created_at | id, occurred_at | žádné | jen PK. Unikátnost zdroje drží connector_keys | activities_account (account_id, occurred_at sestupně, id sestupně)<br>activities_contact (contact_id, occurred_at sestupně, id sestupně)<br>activities_deal (deal_id, occurred_at sestupně, id sestupně)<br>activities_lead (lead_id, occurred_at sestupně, id sestupně)<br>activities_actor (actor_id, occurred_at sestupně, id sestupně) | ano, rozsahem podle occurred_at po kalendářních měsících v UTC. Partition `activities_RRRR_MM` a výchozí `activities_default` | ano. Fáze 2: subject a body_snippet null u aktivit kontaktů a leadů z výmazu, změna přímo podle contact_id a lead_id (`erase` v `apps/api/src/modules/activities/index.ts`) |
| connector_keys | klíč aktivity ze zdroje, drží unikátnost source_system a external_id, kterou partitionovaná tabulka držet nemůže | source_system, external_id, activity_id, occurred_at, created_at | source_system, external_id | žádné (activity_id do aktivit bez FK) | jen PK | žádné | ne | ne. Nese jen zdroj, externí id, id a čas. Výmaz ho ponechává, aby konektor zprávu po výmazu znovu nezaložil (ADR-98) |

Partition a jejich správa:

- Indexy jsou partitionované, každá partition má vlastní kopii s generovaným názvem, například `activities_2026_12_contact_id_occurred_at_id_idx`. Konec `id` sestupně odpovídá řazení `listActivities`, stránka se načte sloučením indexových průchodů partition bez řazení celé množiny.
- Unikátnost `id` napříč partition databáze nehlídá, protože unikátní index musí obsahovat `occurred_at`. Id generuje aplikace jako náhodné UUID. Aktivita je neměnná, řádek mezi partition nepřechází.
- Funkce `activities.ensure_partitions(první měsíc, poslední měsíc)` se SECURITY DEFINER, pevným search_path, `lock_timeout` 5 s a advisory zámkem 815200140 založí chybějící měsíční partition, přesune do nich řádky z výchozí partition a připojí je. EXECUTE má jen vlastník a role API. Rozsah je nejvýš 120 měsíců, obrácený rozsah odmítne.
- Funkce `activities.partition_status()` vrací počet chybějících partition v okně aktuálního a tří následujících měsíců a počet řádků ve výchozí partition omezený na 10 000.
- Úloha plánovače `activities.partitions` běží po startu a každou hodinu v jedné replice. Zakládá partition okna a měsíců, které mají řádky ve výchozí partition. Ukazatele `crm_activities_partitions_missing` a `crm_activities_default_partition_rows` hlídají alerty v `deploy/base/prometheusrule.yaml`, postup je v `docs/provoz/partition-aktivit.md`.
- Aktivitu s external_id zapisuje jen `recordSourceActivity` v modulu activities: v jedné transakci klíč s pravidlem „při konfliktu nic“ a jen když vznikl, aktivita a událost.

### 2.12 dedupe

Migrace: `apps/api/migrations/dedupe/0001_dedupe.sql`, `0002_candidate_index.sql`, `0003_erasure_lock.sql`, `0004_link_removal_reason.sql` (ADR-171).

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| candidates | kandidáti na duplicitu s příchozími údaji (ADR-68, ADR-82) | id (bigserial), entity_type, incoming (jsonb), record_id, candidate_id, score, status, resolution, decided_by, decided_at, version, created_at | id | žádné | entity_type, record_id, candidate_id | candidates_open (status, id)<br>candidates_candidate (entity_type, candidate_id) | ne | ano, `incoming`. Fáze 1: incoming prázdné a otevřený kandidát rejected u kontaktů a leadů z výmazu (`apps/api/src/modules/dedupe/index.ts`, `erase`). Během zámku výmazu kandidát k zahrnutému záznamu nevzniká, shoda se odloží do `deferred_pairs` (ADR-89, ADR-98) |
| record_links | vazby dvou záznamů bez sloučení (ADR-79, ADR-102). removal_reason_code je kód důvodu ručního zrušení z pevného číselníku RecordLinkRemovalReason (not_related, created_by_mistake, relationship_ended), volný text důvodu je jen v auditu (ADR-171) | id, entity_type, record_a, record_b, source, dedupe_candidate_id, status, removal_cause, removal_reason_code, created_by, created_at, removed_at, version | id | dedupe_candidate_id do dedupe.candidates | record_links_active (entity_type, record_a, record_b), částečný: status active | record_links_a (record_a)<br>record_links_b (record_b) | ne | ne, jen identifikátory |
| erasure_locks | zahrnuté záznamy neukončených žádostí o výmaz podle `privacy.erasure_lock_acquired` a fáze 1 výmazu (ADR-95) | record_type, record_id, request_id, created_at | record_type, record_id, request_id | žádné | jen PK | erasure_locks_request (request_id) | ne | ne, jen identifikátory. Mažou se s uvolněním zámku žádosti |
| deferred_pairs | shody odložené kvůli zámku výmazu, bez snímku příchozích údajů (ADR-98) | entity_type, record_id, candidate_id, request_id, created_at | entity_type, record_id, candidate_id | žádné | jen PK | deferred_pairs_request (request_id) | ne | ne, jen identifikátory. Při uvolnění s cause completed se zahodí, při rejected a withdrawn se vyhodnotí znovu podle aktuálního stavu |
| erasure_results | výsledek uvolnění zámku žádosti: příčina, počet zahozených a zpracovaných odložených shod (ADR-98) | request_id, cause, discarded, processed, released_at | request_id | žádné | jen PK | žádné | ne | ne. Řádek zároveň brání zápisu pozdě doručeného zámku |

Klíč `erasure_locks` obsahuje žádost, aby pozdě doručené uvolnění jedné žádosti nesmazalo zámek jiné. Detekce shod drží sdílený advisory zámek transakce od čtení `erasure_locks` po uložení kandidáta, zápis a uvolnění zámků výmazu výhradní, takže souběžná detekce nenechá po fázi 1 kandidáta s příchozími údaji.

### 2.13 attachments

Migrace: `apps/api/migrations/attachments/0001_attachments.sql` až `0003_upload_key.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| attachments | metadata verzí příloh, soubor je v úložišti S3 (ADR-51, ADR-106, ADR-129) | id, document_id, version, parent_type, parent_id, filename, mime, size_bytes, sha256, status, source, storage_key, upload_key, uploaded_by, upload_expires_at, revision, created_at, anonymized_at | id | žádné | storage_key<br>document_id, version | attachments_parent (parent_type, parent_id)<br>attachments_pending (upload_expires_at), částečný: status pending | ne | ano, název a obsah souboru. Fáze 2: soubor i dočasný klíč smazané z úložiště, filename `anonymized`, status archived nebo rejected, anonymized_at, u příloh kontaktu, leadu a jejich aktivit (`apps/api/src/modules/attachments/index.ts:132-150`) |

### 2.14 views

Migrace: `apps/api/migrations/views/0001_views.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| views | uložené pohledy seznamů (ADR-121) | id, entity_type, name, name_translations, visibility, team_id, filters, columns, created_by, status, version, created_at, updated_at | id | žádné | jen PK | views_private (created_by, entity_type), částečný: private a active<br>views_team (team_id, entity_type), částečný: team a active | ne | ne, filtry neukládají volný text q (ADR-121) |

### 2.15 notifications

Migrace: `apps/api/migrations/notifications/0001_notifications.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| notifications | upozornění v aplikaci z událostí (ADR-122) | id, recipient_id, kind, entity_type, entity_id, details, source_event_id, created_at, read_at | id | žádné | source_event_id, recipient_id | notifications_recipient (recipient_id, created_at sestupně, id sestupně)<br>notifications_unread (recipient_id), částečný: read_at prázdné<br>notifications_created (created_at) | ne | ne, jen identifikátory a kódy. Mazání podle politiky notification_retention_days (`apps/api/src/modules/notifications/index.ts:85-92`) |

### 2.16 privacy

Migrace: `apps/api/migrations/privacy/0001_erasure.sql` a `0002_journal_check.sql`.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| erasure_requests | žádosti o výmaz a jejich průběh (ADR-59, ADR-83, ADR-89, ADR-98) | id, subject_type, subject_id, requested_subject_id, status, included_records, reason_code, ticket_ref, due_at, overdue_notified_at, requested_by, requested_at, decided_by, decided_at, decision_comment, completed_at, withdrawn_by, withdrawn_at, withdrawal, current_phase, version | id | žádné | jen PK | erasure_requests_list (requested_at sestupně, id sestupně)<br>erasure_requests_due (due_at), částečný: status requested | ne | jen identifikátory a kódy. `decision_comment` se při dokončení maže (`apps/api/src/modules/privacy/index.ts:163`, ADR-128) |
| locked_records | zámek zahrnutých kontaktů a leadů, záznam jen v jedné neukončené žádosti (ADR-98) | record_type, record_id, request_id | record_type, record_id | request_id do privacy.erasure_requests | jen PK | locked_records_request (request_id) | ne | ne. Řádky se po ukončení žádosti mažou (`privacy/index.ts:145`) |
| module_runs | průběh výmazu po modulech a fázích (ADR-67, ADR-107) | request_id, module_id, phase, status, counts, error_code, deadline_at, finished_at, run_id | request_id, module_id | request_id do privacy.erasure_requests | jen PK | module_runs_deadline (deadline_at), částečný: status processing | ne | ne |
| journal_checks | výsledek poslední kontroly deníku výmazů pro metriky a alerty (ADR-159), zapisuje úloha `privacy.erasure_journal_check` a nástroj `erasure-journal verify` | check_name, checked_at, completed, missing, legacy_only, invalid, conflict, problems | check_name | žádné | jen PK | žádné | ne | ne. `problems` nese jen klíče objektů deníku a důvody |

Deník výmazů není tabulka. Dokončená žádost se zapíše jako objekt `erasure-journal/<id žádosti>.json` do samostatného bucketu S3 (ADR-133, ADR-148), protože obnova databáze ze zálohy ho nesmí vrátit ani smazat. Objekt nese jen `request_id`, `subject_type`, `subject_id`, `records` (typ `contact` nebo `lead` a id) a `completed_at` podle schématu `docs/provoz/schemas/erasure-journal-entry.v1.json`, žádné osobní údaje. Odpovídá řádku `erasure_requests` ve stavu `completed` a jeho `included_records` bez sloupce `inclusion`. Shodu deníku s tabulkou kontroluje denně úloha `privacy.erasure_journal_check` přes SHA-256 a úplně nástroj `erasure-journal verify` (`docs/provoz/obnova-ze-zalohy.md`, ADR-159).

### 2.17 import

Migrace: `apps/api/migrations/import/0001_import.sql` (C6, ADR-143), `0002_lead_conversions.sql` a `0003_one_live_per_dry.sql` (C7, ADR-160). Hodnoty polí ze zdroje se v modulu neukládají.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| mappings | mapování zdroje (fáze obchodů, stavy leadů, vlastníci, vlastnost IČO) jako dokument s verzí | source, version, document, changed_by, changed_at | source | žádné | jen PK | žádné | ne | ne. Nese id fází a vlastníků zdroje a id uživatelů CRM |
| runs | běhy importu, zachycený rozsah a mapování včetně mapování vlastních polí (ADR-204), stav, kurzor zdroje, počty a u zkušebního běhu přehled porušení validačních pravidel jen s id pravidla, entitou a počtem (rule_violations, migrace 0004) | id, source, mode, status, stop_reason, error_code, scope, mapping, mapping_version, dry_run_id, source_account_id, default_owner_id, default_phone_prefix, current_object, cursor, counts, issue_count, failures, rule_violations (jsonb, výchozí []), created_by, created_at, started_at, finished_at, version | id | dry_run_id do import.runs | runs_one_active, částečný: status queued nebo running, nejvýš jeden aktivní běh<br>runs_one_live_per_dry (dry_run_id), částečný: ostrý běh mimo zrušený před zahájením, nejvýš jeden ostrý běh ze zkušebního (ADR-160) | runs_list (created_at sestupně, id sestupně) | ne | ne. Kurzor je token zdroje |
| run_issues | problémy běhu jen s klíčem textu, polem a id ve zdroji | id, run_id, severity, object, source_object, source_id, field, code, created_at | id | run_id do import.runs | jen PK | run_issues_run (run_id, id)<br>run_issues_source (source_object, source_id), částečný | ne | ano, id osoby ve zdroji. Fáze 2: řádky s původem zahrnutých kontaktů a leadů se smažou (`erase` v `apps/api/src/modules/import/index.ts`) |
| run_planned | záznamy, které by zkušební běh založil, pro vazby dalších stránek | run_id, source_object, source_id | run_id, source_object, source_id | run_id do import.runs | jen PK | žádné | ne | ano, id ve zdroji. Po skončení běhu se smažou, výmaz je smaže hned |
| lead_conversions | odkazy převedených leadů zdroje (Salesforce) na kontakt, firmu a obchod ve zdroji, přes které se aktivity s vazbou na převedený lead navážou na kontakt. Zrcadlo zdroje, zapisuje ho zkušební i ostrý běh | system, lead_id, contact_id, account_id, deal_id, created_at | system, lead_id | žádné | jen PK | lead_conversions_contact (system, contact_id), částečný | ne | ano, id osoby ve zdroji. Fáze 2: řádky s id zahrnutého kontaktu nebo leadu ve zdroji se smažou (`erase` v `apps/api/src/modules/import/index.ts`) |

Právní subjekt (ADR-176) mají sloupcem `legal_entity_id` všechny tabulky s vlastníkem: `core.accounts`, `core.contacts`, `leads.leads` a `deals.deals` (migrace `0005_legal_entit*.sql`). Sloupec je NOT NULL s konstantní výchozí hodnotou výchozího subjektu, kterou Postgres drží v katalogu bez přepisu tabulky, a s cizím klíčem do `core.legal_entities` založeným NOT VALID a ověřeným v migraci `0006_*`. Výchozí hodnotu potřebují jen pody staré verze během rolling deploy, aplikace subjekt zapisuje výslovně (kontakt a obchod převezmou subjekt firmy, konverze subjekt leadu, import výchozí subjekt). G1 výchozí hodnotu odebere. Indexy podle subjektu zatím nejsou. Ostatní záznamy (aktivity, úkoly, přílohy, podprocesy, položky a historie obchodu) patří k subjektu nadřízeného záznamu.

Původ záznamu převedeného importem (C6, ADR-143) mají sloupce `origin_system`, `origin_object` a `origin_id` v `core.accounts`, `core.contacts`, `leads.leads`, `deals.deals`, `tasks.tasks` a `activities.activities` (migrace `0004_origin.sql`, u aktivit `0003_origin.sql`). Omezení `*_origin` vyžaduje všechny tři hodnoty nebo žádnou a tvar systému `zdroj:id účtu`. Jedinečnost drží částečné indexy `*_origin_key`, u aktivit primární klíč `activities.origin_keys`. Původ zůstává i po sloučení a anonymizaci, aby import vymazanou osobu znovu nezaložil, rozhodnutí o uchování patří do stanoviska právníka k ADR-59 (R3 v zadání C6). Historie obchodu nese u obchodu z importu `cause` import.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| activities.origin_keys | klíč aktivity z importu, drží jedinečnost systému, objektu a id zdroje | origin_system, origin_object, origin_id, activity_id, occurred_at, created_at | origin_system, origin_object, origin_id | žádné (activity_id do aktivit bez FK) | jen PK | žádné | ne | ne. Výmaz ho ponechává stejně jako connector_keys |

### 2.18 fx

Migrace: `apps/api/migrations/fx/0001_rates.sql` (G2, ADR-177) a `0002_daily_runs.sql` (ADR-179). Konektor kurzů ČNB, vypínatelný kill switchem `module.fx`. Kurzy nejsou osobní údaje.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| lists | kurzovní lístky ČNB podle data vyhlášení | list_date, number (pořadové číslo z denního výstupu), source (jen cnb), fetched_at | list_date | žádné | jen PK | žádné | ne | ne |
| rates | kurz za množství jednotek měny v CZK, všechny měny lístku | list_date, currency, amount, rate (numeric(14,4)) | list_date, currency | list_date do fx.lists | jen PK | rates_currency (currency, list_date) | ne | ne. CHECK: měna ISO 4217 mimo CZK, kladné množství a kurz |
| days | potvrzený kalendářní den a lístek, který k němu platí. Den bez záznamu uvnitř historie je díra a přepočet k němu vrací 404. Dnešek bez vyhlášení se potvrdí od 15:30 podle kalendáře CZ (ADR-179) | day, list_date, confirmed_at, calendar_version (verze kalendáře CZ u dne potvrzeného bez vyhlášení, jinak null) | day | list_date do fx.lists | jen PK | žádné | ne | ne. CHECK: list_date nejpozději day |
| fetches | ruční stažení nebo doplnění kurzů za období, zpracuje ho úloha fx.fetches | id, date_from, date_to, status (queued, running, completed, failed), lists_stored, rates_inserted, rates_updated, days_confirmed, error_code, requested_by, created_at, finished_at, version | id | žádné | jen PK | fetches_pending (created_at), částečný: queued nebo running | ne | ne, requested_by je id uživatele jako v auditu |
| daily_runs | běhy denní úlohy fx.cnb_daily pro obrazovku Kurzy měn, uchování 30 dní, starší maže úloha (ADR-179) | id, started_at, finished_at, result (completed, up_to_date, deferred, failed), rate_date, currencies, lists_stored, days_confirmed, error_code (unavailable, timeout, http_status, invalid_response, internal) | id | žádné | jen PK | daily_runs_started (started_at) | ne | ne, kód chyby bez textu odpovědi. CHECK: error_code právě u failed |

### 2.19 reports

Migrace: `apps/api/migrations/reports/0001_reports.sql` (R1, ADR-184), `0002_dashboards.sql` (R4, ADR-190) a `0003_owner.sql` (R5, vlastník `owned_by`, ADR-194). Uložené definice reportů a nástěnky, vypínatelné kill switchem `module.reports`. Data reportů modul neukládá, vyhodnocení čte zdroje entit ostatních modulů přes registr (ADR-183) a výsledek nikam nezapisuje. Export do CSV a XLSX (ADR-193) se vrací přímo v odpovědi a nikde se neukládá. Filtr s hodnotou nad polem s osobním údajem se do definice neuloží (ADR-186), proto modul nemá fázi výmazu. Vlastník záznamu je `owned_by` (v API `owner_id`), nulovatelný kvůli aditivní migraci, čte se jako `coalesce(owned_by, created_by)`. Název není `owner_id`, protože tak se v databázi jmenuje jen vlastník obchodních dat se subjektem (ADR-176). Pevné období (ADR-195) je jen tvar hodnoty filtru v jsonb, sloupec nepřibyl.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| reports | uložený report: definice nad sémantickou vrstvou s viditelností private, team nebo company. Definice nese od R4 nepovinné zobrazení display (tabulka, graf, číslo s trendem, ADR-189), definice bez něj je tabulka | id, entity, name, name_translations, description, visibility, team_id, definition (jsonb podle ReportDefinition), created_by (autor), owned_by (vlastník, ADR-194), status (active, archived), version, created_at, updated_at | id | žádné (team_id do org.teams a created_by na uživatele bez FK, ADR-35) | jen PK | reports_private (created_by), reports_owner_private (coalesce(owned_by, created_by)), reports_team (team_id), reports_company (name), všechny částečné jen pro aktivní | ne | ne. CHECK: team_id právě u visibility team, název 1 až 100 znaků, popis nejvýš 500 znaků. Filtr na konkrétní záznam nese jen jeho id (ADR-192) |
| dashboards | nástěnka (dashboard): rozložení komponent nad uloženými reporty a výchozí filtr, viditelnost jako u reportů (ADR-190) | id, name, name_translations, description, visibility, team_id, filter (jsonb podle DashboardFilter: období, tým, vlastník, subjekt, záznam), components (jsonb pole DashboardComponent: id, report_id, x, y, w, h, period_field), created_by (autor), owned_by (vlastník, ADR-194), status (active, archived), version, created_at, updated_at | id | žádné (report_id na reports.reports hlídá API při uložení, report se nemaže, jen archivuje) | jen PK | dashboards_private (created_by), dashboards_owner_private (coalesce(owned_by, created_by)), dashboards_team (team_id), dashboards_company (name), všechny částečné jen pro aktivní | ne | ne, filtr nese jen id týmu, uživatele, subjektu a záznamu. CHECK: team_id právě u visibility team, components je pole nejvýš 20 položek |

Reporty indexy v jiných schématech nepřidaly. Filtr rozsahu dat používá `deals_owner`, `activities_actor` a vlastnické sloupce ostatních tabulek, relativní období ořezává partition aktivit. Měření a plány dotazů jsou v `docs/data/vykon-reportu.md`.

### 2.20 config

Migrace: `apps/api/migrations/config/0001_config.sql` (K1, ADR-211, ADR-212). Import balíčků konfigurace mezi prostředími, vypínatelný kill switchem `module.config`. Balíček nenese data záznamů, osobní údaje, tajemství ani uživatele, proto modul nemá fázi výmazu. Položky konfigurace zapisují moduly, které je vlastní, přes své operace. Modul config čte a zapisuje jen svoje dvě tabulky.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| imports | nahraný balíček s náhledem rozdílů, výběrem přepsání a stavem (previewed, pending_approval, applied, rejected, withdrawn, expired). Úklid podle politiky `config_import_retention_days` úlohou `config.import_retention`, vypršení čekajícího po 7 dnech úlohou `config.import_approval_expiry` | id, status, file_name, package (jsonb), package_fingerprint, format_version, contract_version, source_environment, target_fingerprint (otisk stavu cíle při náhledu), items (jsonb náhled po položkách), skipped, summary, requires_approval, approval_reasons, overwrite (text[] druh/klíč), reason, created_by, created_at, requested_by, requested_at, expires_at, decided_by, decided_at, decision_comment, applied_by, applied_at, version | id | žádné | jen PK, kontroly stavu, otisků a délek | config_imports_created (created_at sestupně, id sestupně)<br>config_imports_pending (expires_at) WHERE status pending_approval | ne | ne. reason a decision_comment jsou důvody změny konfigurace bez osobních údajů jako u žádostí o změnu rolí, sandbox je anonymizuje jako bezpečné kódy podle klasifikace |
| item_state | otisk položky po posledním importu. Rozdíl proti aktuálnímu otisku znamená změnu v cíli od posledního importu, tedy konflikt changed_in_target | kind, key, fingerprint, import_id (bez FK, úklid historie stav nemaže), applied_at | kind, key | žádné | jen PK, kontrola otisku | žádné | ne | ne |

Stabilní klíče položek konfigurace (ADR-211) přidaly aditivně nulovatelný sloupec `config_key` s jedinečným výrazovým indexem nad `coalesce(config_key, id::text)` do tabulek `platform.validation_rules` (migrace platform 0022), `settings.page_layouts` (settings 0006), `deals.pipelines` a `deals.stages` (deals 0010, u fází jedinečný v pipeline), `processes.discount_rules` (processes 0008), `reports.reports` a `reports.dashboards` (reports 0004). Fáze definice podprocesu nese klíč ve vlastnosti `key` uvnitř JSON `processes.definitions.stages`. Sloupec plní jen import, položka založená v prostředí má klíč podle svého id.

Anonymizace kopie databáze pro sandbox (ADR-213) zapisuje úspěšný ověřený běh do `platform.anonymization_runs` (migrace platform 0023): id, finished_at, status (jen verified), tables, columns, rows, violations (prázdné pole). API s `CRM_REQUIRE_ANONYMIZED=true` bez řádku nenastartuje. Klasifikaci textových a JSON sloupců každého schématu (osobní se strategií nebo bezpečný) nese registr modulů v `anonymization` a schéma platform `PLATFORM_ANONYMIZATION` (`apps/api/src/platform/anonymize.ts`). Test `apps/api/test/anonymize.test.ts` selže na sloupci bez klasifikace.

### 2.21 integrations

Migrace: `apps/api/migrations/integrations/0001_clients.sql` (I1, ADR-214) a `0002_erasure_participants.sql` (ADR-232, ADR-233). Registr integračních klientů, vypínatelný kill switchem `module.integrations` (vypnutý modul odmítne každý požadavek klienta 503). Identitu a tajemství drží Keycloak, CRM tajemství neukládá.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| clients | integrační klient z registru s oprávněními, rozsahem dat a kvótami | id, name, description, keycloak_client_id, status (active, suspended), permissions (text[]), data_scope (own, team, all), legal_entity_id, owner_id, quota_per_minute, quota_burst, daily_limit, erasure_participant (účastník výmazu, migrace 0002, ADR-232), service_account_sub (sub účtu služby z prvního tokenu), last_used_at, created_by, created_at, changed_by, changed_at, version | id | legal_entity_id do core.legal_entities (výchozí subjekt jako u záznamů jádra) | keycloak_client_id | clients_owner (owner_id) | ne | ne, název a popis jsou obchodní označení integrace, klasifikované jako bezpečné. Denní spotřeba je v platform.quota_daily_usage pod klíčem in:integration_requests a subjektem id klienta |
| erasure_notices | oznámení výmazu pro externí účastníky, zapisuje odběratel `integrations.erasure_notices` z událostí zámku (ADR-232) | request_id (id žádosti o výmaz), status (locked, released, completed), release_cause (rejected, withdrawn), records (jsonb, typy a id zahrnutých kontaktů a leadů), locked_at, released_at, completed_at | request_id | žádné do schématu privacy (ADR-35) | – | – | ne | ne, jen id a kódy (bezpečné v klasifikaci anonymizace) |
| erasure_confirmations | účast integračního klienta na žádosti a jeho potvrzení výmazu (ADR-233) | request_id, client_id, status (pending, due, confirmed, not_required), due_at (dokončení plus erasure_participant_due_hours), confirmed_at, counts (jsonb počty podle druhu), updated_at, waived_at, waived_by, waiver_reason (client_retired_data_destroyed, confirmed_outside_crm, no_copy_held, prominutí jen u due, navenek stav waived, ADR-250), overdue_notified_at (upozornění adminů jednou, ADR-251) | (request_id, client_id) | request_id do erasure_notices, client_id do clients (v rámci schématu) | – | erasure_confirmations_client (client_id, updated_at, request_id) pro seznam s updated_since, erasure_confirmations_overdue (due_at) WHERE status = 'due' pro metriku alertu, erasure_confirmations_overdue_open (due_at) WHERE status = 'due' AND waived_at IS NULL pro metriku a úlohu upozornění (ADR-250, ADR-251) | ne | ne, jen id, kódy a počty |
| client_suspensions | období pozastavení integračního klienta, kdo ho zahájil a ukončil, pro oddělení povinností u prominutí potvrzení výmazu (ADR-257) | id, client_id, suspended_at, suspended_by (null jen u původu unknown), activated_at, activated_by, origin (api, audit, unknown) | id (bigserial) | client_id → integrations.clients | client_id kde activated_at IS NULL (nejvýš jedno trvající pozastavení) | client_id, activated_at | ne | bez osobních údajů, id uživatelů jako v auditu, origin bezpečný. Migrace převzala starší pozastavení z auditu, pozastavený klient bez záznamu má původ unknown |

### 2.22 webhooks

Migrace: `apps/api/migrations/webhooks/0001_webhooks.sql` (I2, ADR-217 až ADR-219). Odběry a doručení odchozích webhooků, vypínatelné kill switchem `module.webhooks`. Doručení nesou jen identifikátory a kódy, tělo odpovědi příjemce se neukládá.

| Tabulka | Účel | Klíčové sloupce | PK | FK | Unikátní | Indexy | Part. | Osobní údaje a anonymizace |
|---|---|---|---|---|---|---|---|---|
| subscriptions | odběr klienta s cílovou adresou a typy událostí | id, client_id, url, event_types (text[]), status (active, paused, suspended, archived), suspended_reason (failing, gone), description, secret_key_id, secret_ciphertext, previous_secret_key_id, previous_secret_ciphertext, previous_secret_expires_at, secret_rotated_at, failing_since, last_success_at, last_failure_at, created_by, created_at, changed_at, version | id | žádné (client_id do integrations.clients bez FK podle ADR-35) | jen PK | subscriptions_client (client_id) částečný bez archivovaných, subscriptions_types (gin event_types) částečný aktivní | ne | ne. Adresa může nést tajný token příjemce a tajemství je šifrované AES-256-GCM klíčem ze správce klíčů, v kopii pro sandbox se obojí nahradí neprůhlednou hodnotou (ADR-213). CHECK: url začíná https:// |
| deliveries | doručení jedné události jednomu odběru a jeho stav | id, subscription_id, event_id, event_type, event_version, aggregate_type, aggregate_id, aggregate_version, occurred_at, ping, status (pending, retrying, succeeded, dead, skipped, closed), skip_reason, attempts, next_attempt_at, lease_until, last_status_code, last_error_code, last_duration_ms, delivered_at, created_at | id | subscription_id do webhooks.subscriptions | subscription_id, event_id | deliveries_due (next_attempt_at) částečný pending a retrying, deliveries_subscription (subscription_id, created_at desc, id desc), deliveries_dead (subscription_id) částečný dead, webhooks_deliveries_finished (created_at) částečný succeeded, skipped a closed (migrace 0002, CONCURRENTLY, úklid) | ne | ne, jen id záznamu. Úklid podle webhook_delivery_retention_days jen ve stavu succeeded, skipped a closed po dávkách v `platform.housekeeping` (ADR-326). V kopii pro sandbox se vyprázdní |
| attempts | pokusy o doručení bez těla odpovědi | delivery_id, attempt, started_at, duration_ms, status_code, error_code, outcome | delivery_id, attempt | delivery_id do webhooks.deliveries s ON DELETE CASCADE | jen PK | žádné | ne | ne. CHECK: error_code jen kód [a-z0-9_]. V kopii pro sandbox se vyprázdní |

## 3. ER diagramy

Plná čára je cizí klíč v databázi. Přerušovaná čára je logická vazba přes uuid bez cizího klíče.

### 3.1 Jádro obchodu

```mermaid
erDiagram
  CORE_ACCOUNTS |o--o{ CORE_ACCOUNTS : "merged_into_id"
  CORE_ACCOUNTS |o--o{ CORE_CONTACTS : "account_id"
  CORE_CONTACTS |o--o{ CORE_CONTACTS : "merged_into_id"
  CORE_ACCOUNTS ||--o{ DEALS_DEALS : "account_id"
  CORE_LEGAL_ENTITIES ||--o{ CORE_ACCOUNTS : "legal_entity_id"
  CORE_LEGAL_ENTITIES ||--o{ CORE_CONTACTS : "legal_entity_id"
  CORE_LEGAL_ENTITIES ||--o{ LEADS_LEADS : "legal_entity_id"
  CORE_LEGAL_ENTITIES ||--o{ DEALS_DEALS : "legal_entity_id"
  CORE_CONTACTS |o--o{ DEALS_DEALS : "primary_contact_id"
  DEALS_PIPELINES ||--|{ DEALS_STAGES : "pipeline_id"
  DEALS_PIPELINES ||--o{ DEALS_DEALS : "pipeline_id"
  DEALS_STAGES ||--o{ DEALS_DEALS : "stage_id"
  DEALS_DEALS ||--o{ DEALS_HISTORY : "deal_id"
  DEALS_STAGES |o..o{ DEALS_HISTORY : "from_stage_id a to_stage_id bez FK"
  LEADS_LEADS |o--o{ LEADS_LEADS : "merged_into_id"
  CORE_ACCOUNTS |o..o{ LEADS_LEADS : "converted_account_id bez FK"
  CORE_CONTACTS |o..o{ LEADS_LEADS : "converted_contact_id bez FK"
  DEALS_DEALS |o..o| LEADS_LEADS : "converted_deal_id bez FK"
  PROC_DEFINITIONS ||--|{ PROC_DEFINITION_VERSIONS : "definition_id"
  PROC_DEFINITION_VERSIONS ||--o{ PROC_INSTANCES : "definition_id a definition_version"
  PROC_INSTANCES ||--o{ PROC_HISTORY : "process_id"
  PROC_INSTANCES ||--o{ PROC_APPROVAL_STEPS : "process_id"
  DEALS_DEALS |o..o{ PROC_INSTANCES : "parent_id pro parent_type deal bez FK"
  LEADS_LEADS |o..o{ PROC_INSTANCES : "parent_id pro parent_type lead bez FK"

  CORE_LEGAL_ENTITIES {
    uuid id PK
    text name
    char country
    char currency
    text default_locale
    text time_zone
    bool is_default "nejvýš jeden"
    text status
  }
  CORE_ACCOUNTS {
    uuid id PK
    text name
    char ico "unikátní mezi aktivními"
    text erp_id "unikátní mezi nesloučenými"
    uuid legal_entity_id FK
    uuid owner_id
    text status
    uuid merged_into_id FK
    int version
  }
  CORE_CONTACTS {
    uuid id PK
    uuid account_id FK
    uuid legal_entity_id FK
    text first_name
    text last_name
    text email
    text phone
    uuid owner_id
    uuid merged_into_id FK
    timestamptz anonymized_at
    bool erasure_pending
    int version
  }
  LEADS_LEADS {
    uuid id PK
    text last_name
    text company_name
    text status
    uuid owner_id
    timestamptz first_response_due_at
    uuid merged_into_id FK
    uuid converted_account_id
    uuid converted_contact_id
    uuid converted_deal_id
    timestamptz anonymized_at
    int version
  }
  DEALS_PIPELINES {
    uuid id PK
    text name
    uuid team_id
    int version
  }
  DEALS_STAGES {
    uuid id PK
    uuid pipeline_id FK
    numeric probability
    text forecast_category
    int order
    bool is_won
    bool is_lost
    bool archived
    jsonb gates
  }
  DEALS_DEALS {
    uuid id PK
    uuid account_id FK
    uuid primary_contact_id FK
    uuid pipeline_id FK
    uuid stage_id FK
    char currency
    numeric amount
    numeric list_amount
    numeric actual_amount
    date closed_at
    bool on_hold
    bool has_line_items "tabulka položek neexistuje"
    int version
  }
  DEALS_HISTORY {
    bigint id PK
    uuid deal_id FK
    text change_type
    text cause
    uuid from_stage_id
    uuid to_stage_id
    numeric amount
    numeric probability
    bool transient
    text reason
  }
  PROC_DEFINITIONS {
    uuid id PK
    text type "unikátní"
    jsonb stages
    int version
  }
  PROC_DEFINITION_VERSIONS {
    uuid definition_id PK
    int version PK
    jsonb stages
  }
  PROC_INSTANCES {
    uuid id PK
    uuid definition_id FK
    int definition_version FK
    text type
    text parent_type
    uuid parent_id
    uuid transferred_from_lead_id
    uuid subject_attachment_id
    text status "jeden aktivní typ na rodiče"
    jsonb approval_snapshot
    int version
  }
  PROC_HISTORY {
    bigint id PK
    uuid process_id FK
    text change_type
    text comment
  }
  PROC_APPROVAL_STEPS {
    uuid process_id PK
    int level PK
    text approver_kind
    uuid approver_id
    text decision
    text comment
  }
  PROC_DISCOUNT_RULES {
    uuid id PK
    int level
    text combine
    numeric min_discount_percent
    jsonb min_discount_amounts
    jsonb approver
  }
```

`PROC_DISCOUNT_RULES` nemá vazbu na instance. Platná pravidla se při spuštění schválení kopírují do `processes.instances.approval_rules`. Položky obchodu v diagramu chybí, protože pro ně neexistuje tabulka (5.2).

### 3.2 Platforma

```mermaid
erDiagram
  PLATFORM_OUTBOX ||..o{ PLATFORM_INBOX : "event_id bez FK"
  PLATFORM_USERS ||--o| PLATFORM_USER_PREFERENCES : "user_id"
  PLATFORM_USERS |o..o{ PLATFORM_IDEMPOTENCY_KEYS : "user_id bez FK"
  PLATFORM_USERS |o..o{ PLATFORM_AUDIT_EVENTS : "actor_id bez FK"
  PLATFORM_ROLE_PERMISSIONS }o..o{ PLATFORM_USERS : "role v poli roles"

  PLATFORM_OUTBOX {
    uuid event_id PK
    text type
    int version
    text aggregate_type
    uuid aggregate_id
    int aggregate_version
    timestamptz occurred_at
    jsonb data
    timestamptz published_at
    timestamptz lease_until
    int attempts
  }
  PLATFORM_INBOX {
    text handler PK
    uuid event_id PK
    text status "processed failed dead"
    int attempts
    text last_error "typ:kód:id pokusu"
    timestamptz processed_at
  }
  PLATFORM_IDEMPOTENCY_KEYS {
    uuid user_id PK
    text operation_id PK
    text key PK
    text request_hash
    int status_code
    jsonb response_headers
    text resource_id
    jsonb result_ids
    text problem_type
    text problem_key
    jsonb problem_args
    jsonb response_body "jen řádky starých podů"
    timestamptz created_at
  }
  PLATFORM_AUDIT_EVENTS {
    bigint id PK
    timestamptz occurred_at
    text actor_type
    uuid actor_id
    text action
    text entity_type
    text entity_id
    text_array changed_fields
    text reason "jediný měnitelný sloupec"
  }
  PLATFORM_USERS {
    uuid id PK
    text display_name
    text email
    text_array roles
    text_array sensitive_permissions
    bool active
    int version
  }
  PLATFORM_USER_PREFERENCES {
    uuid user_id PK
    text locale
    int version
  }
  PLATFORM_ROLE_PERMISSIONS {
    text role PK
    text_array permissions
    int version
  }
  PLATFORM_SCHEMA_MIGRATIONS {
    text module PK
    text name PK
    text checksum
    timestamptz applied_at
  }
```

## 4. Pravidla konzistence

### 4.1 Drží databáze

CHECK omezení:

- Délky a formáty textů: názvy firem, pipeline, týmů 1 až 200 znaků, fáze a pohledy 1 až 100, jméno kontaktu do 100, příjmení kontaktu 1 až 100, IČO osm číslic, telefon kontaktu E.164 (`+` a 6 až 15 číslic), kód jazyka ze dvou až tří malých písmen s volitelným regionem ze dvou velkých, kód číselníku malými písmeny do 50 znaků, název souboru 1 až 255.
- Lead: jméno do 100, příjmení do 100 a telefon E.164 jako NOT VALID, tedy jen pro nové a měněné řádky (`apps/api/migrations/leads/0002_lead_contact_fields.sql:3-5`, ADR-128). Původní CHECK příjmení 1 až 200 zůstává.
- Výčty: stav leadu, zdroj leadu, stav firmy a kontaktu, master_source kontaktu, kategorie forecastu fáze, formát kódu měny obchodu, stav a typ podprocesu, rozhodnutí úrovně, druh schvalovatele, druh a zdroj aktivity, stav a zdroj přílohy, typ rodiče přílohy, stav kandidáta a vazby, stav úkolu, stav žádosti o výmaz a běhu modulu, stav žádosti o změnu oprávnění, viditelnost pohledu.
- Rozsahy: pravděpodobnost fáze 0 až 1, procento slevy pravidla 0 až 100, úroveň pravidla 1 až 5, sla_hours aspoň 1, skóre kandidáta 0 až 1, velikost přílohy 1 B až 100 MiB, verze přílohy aspoň 1, fáze běhu výmazu aspoň 1.
- Vztahy sloupců: fáze nesmí být is_won i is_lost zároveň, pozastavený obchod musí mít on_hold_until, diskvalifikovaný lead musí mít kód důvodu, kvalifikovaný lead musí mít vlastníka, úkol má nejvýš jeden z deal_id, account_id, lead_id, pohled týmu má team_id a soukromý ne, nastavení firmy v mail_visibility nemá scope_id a týmové ho má, vazba záznamů má record_a menší než record_b, valid_to není před valid_from, politiky mají jediný řádek s id 1.
- Délky volného textu: loss_note a disqualification_note do 500, komentáře podprocesů a úrovní do 2000, decision_comment žádosti o výmaz do 2000, subject aktivity do 300, body_snippet do 1000, reason v mail_visibility do 500.

Unikátní indexy a omezení:

- IČO mezi aktivními firmami, erp_id mezi nesloučenými firmami.
- Nejvýš jeden výchozí právní subjekt (`core.legal_entities_default`, ADR-176).
- Typ definice podprocesu, kód jazyka, storage_key a dvojice document_id a version u příloh, source_ref úkolu.
- Nejvýš jeden aktivní podproces daného typu na rodiči (`instances_one_active`).
- Nejvýš jedna čekající žádost o změnu oprávnění na roli.
- Nejvýš jedna aktivní vazba stejné dvojice záznamů.
- Jedno upozornění na událost a příjemce (ADR-122).
- Aktivita ze zdroje jen jednou podle source_system a external_id přes primární klíč `activities.connector_keys` (ADR-140). Ruční aktivity klíč nemají.
- Záznam z importu jen jednou podle systému, objektu a id zdroje přes `*_origin_key` a u aktivit přes primární klíč `activities.origin_keys` (ADR-143).
- Nejvýš jeden čekající nebo běžící běh importu (`import.runs_one_active`).
- Nejvýš jeden ostrý běh ze zkušebního běhu, mimo ostrý běh zrušený před zahájením (`import.runs_one_live_per_dry`, ADR-160).
- Kandidát duplicity jednou na entity_type, record_id a candidate_id. U kandidátů s prázdným record_id unikátnost neplatí ze stejného důvodu.
- Záznam nejvýš v jedné neukončené žádosti o výmaz přes primární klíč `privacy.locked_records`.

Exclusion constraint:

- Intervaly přiřazení jednoho uživatele se nepřekrývají (`apps/api/migrations/org/0001_assignments.sql:18`, ADR-58). Interval je uzavřený na obou koncích a prázdný valid_to znamená bez konce.

Cizí klíče: brání smazání fáze s obchody (ADR-54) a pipeline s fázemi nebo obchody, drží sloučení na existující záznam a vazbu instance na existující verzi definice.

Práva rolí (ADR-131): audit je pro API jen pro přidávání a jen `reason` lze změnit, historie migrací jen ke čtení.

### 4.2 Drží jen aplikace

- Optimistické zamykání přes `version` a If-Match. Databáze verzi nehlídá.
- Stav obchodu open, won a lost z příznaků fáze (ADR-45). Obchod stav neukládá.
- Povinný důvod a datum u prohry, skutečná částka rovná částce při výhře (ADR-46, ADR-91), vynulování uzavíracích údajů při znovuotevření (ADR-84). CHECK na vztah closed_at, actual_amount a loss_reason_code k fázi není.
- Rozsah a výčet u `deals.deals.probability` a `forecast_category` a u stejných sloupců historie. CHECK mají jen fáze. Kladnost `amount` a `list_amount` databáze nehlídá.
- Platnost kódů důvodů (`deals.deals.loss_reason_code`, `leads.leads.disqualification_reason_code`, `privacy.erasure_requests.reason_code`) proti číselníku nebo výčtu kontraktu.
- Neměnnost IČO po vytvoření (ADR-55), neměnnost kódu číselníku (ADR-47), zákaz změny is_won a is_lost u fáze s obchody (ADR-54).
- Brány fází a pravidla první otevřené fáze bez bran a prohry bez bran (ADR-72, ADR-87). Brány jsou jsonb `deals.stages.gates`.
- Konečnost konverze leadu a přechody stavů leadu (ADR-31, ADR-44, ADR-69).
- Hierarchie bez cyklu k žádnému datu (ADR-58), archivace týmu jen bez platných přiřazení (ADR-70).
- Různý schvalovatel na každé úrovni, schvalovatel není vlastník ani žadatel (ADR-76, ADR-86, ADR-97).
- Existence a rozsah dat cílového záznamu u všech vazeb bez cizího klíče (ADR-127), včetně polymorfních rodičů podprocesů a příloh.
- Zámek výmazu (`erasure_pending`) a zákaz nových navázaných záznamů na zamčený záznam (ADR-83, ADR-89).
- Měna položky a měna obchodu, převod měny jen u obchodu bez položek (ADR-77).
- Struktura jsonb sloupců (`gates`, `stages` definic, `approver`, `min_discount_amounts`, `policy_snapshot`, `filters`, `custom`) proti schématům kontraktu.

## 5. Nesoulady

### 5.1 ADR-35: hranice schémat

Cizí klíč mezi moduly mimo jádro v migracích není. Všechny cizí klíče vedou uvnitř schématu nebo do core. Přístup k datům cizího schématu řeší ADR-139 a architektonický test `apps/api/test/architecture.test.ts` ho hlídá:

- Moduly smějí odkazovat jen na tabulky svého schématu. Modul bez migrací (`audit`, `search`) schéma nemá.
- Tabulky schématu `platform` (`role_permissions`, `user_preferences`, `users`, `audit_events`) zůstávají v migracích modulu `platform`. Moduly `access`, `i18n`, `org` a `audit` je čtou a zapisují jen přes funkce platformy v `apps/api/src/platform/permissions.ts`, `users.ts` a `audit.ts`.
- Platforma čte `settings.policies` přes port `platform.policy_store` (implementuje `settings`) a `org.assignments` přes port `platform.team_membership` (implementuje `org`).
- Výjimka z pravidla je jen `apps/api/src/platform/db.ts`, který tabulky deklaruje.

### 5.2 Chybějící tabulky a sloupce oproti kontraktu a ADR

| Co chybí | Kontrakt nebo ADR | Stav v migracích a kódu |
|---|---|---|
| Položky obchodu | ADR-53 a ADR-64 (`docs/adr/adr-register.md:38`, `:49`), schéma `DealLineItem` (`docs/api/crm-openapi-v1.21.yaml:923`), operace `/v1/deals/{id}/line-items` (`:2994`) | žádná tabulka. Obchod má jen `has_line_items` (`apps/api/migrations/deals/0001_pipelines_deals.sql:52`), který kód vždy zakládá jako false (`apps/api/src/modules/deals/deals.ts:243`). Operace getDealLineItems a replaceDealLineItems nejsou implementované. Snapshot schválení nese `line_items_hash` null (`apps/api/src/modules/processes/discounts.ts:132`) |
| Obálky e-podpisu | ADR-51, ADR-63, ADR-80, schéma `SignatureEnvelope` (`crm-openapi-v1.21.yaml:1288`), `ProcessInstance.signature`, operace `/v1/processes/{id}/signature` (`:3465`) | žádná tabulka ani sloupec pro envelope_id a stav obálky. Historie podprocesu má jen `envelope_status` (`apps/api/migrations/processes/0001_processes.sql:68`). requestSignature a receiveDocusignConnect nejsou implementované |
| Schránky M365 | ADR-57 (`adr-register.md:42`), schéma `Mailbox` (`crm-openapi-v1.21.yaml:1563`), `/v1/settings/mailboxes` (`:5027`) s filtrem status | žádná tabulka pro schránku, stav synchronizace, odběr a jeho vypršení. listMailboxes a setMailbox nejsou implementované |
| Úložiště příchozích webhooků | ADR-25 (`adr-register.md:10`): uložit do inboxu a vrátit 202 | `platform.inbox` eviduje jen stav odběratele interní události (`apps/api/migrations/platform/0001_init.sql:23-33`). Tabulka pro příchozí webhook není a operace `/v1/inbound/*` nejsou implementované |
| Odložená příchozí data během výmazu | ADR-89 a ADR-98 (`adr-register.md:74`, `:83`) | žádná tabulka pro odložená data konektorů a deduplikace ani pro jejich počet po zahození |
| Denní čítače kvót | `CLAUDE.md:34` | žádná tabulka |
| Nákupní ceny a produkty z ERP | ADR-24, ADR-53, schéma `Product` (`crm-openapi-v1.21.yaml:900`) | žádná tabulka, ADR-24 počítá s cache adaptéru. listProducts není implementovaný. Nejde o chybu modelu, ale marže a ceníkové ceny položek nemají kde vzniknout |

Sloupce tabulek ostatních schémat kontraktu odpovídají. Pole jen pro čtení jako `account_name`, `discount_percent`, `margin_percent`, `parent_name` nebo `Deal.status` se odvozují v kódu.

### 5.3 Indexy pro filtry a řazení z kontraktu

Vyřešeno úlohou B8 (ADR-125). Každý filtr operací seznamu, dohledání ve výmazu a sloučení a řazení podle parametru sort má index z migrací `core/0003`, `leads/0003`, `deals/0003`, `tasks/0003`, `platform/0006`, `processes/0005` a `dedupe/0002`. Jejich seznam je v sekci 2 u jednotlivých tabulek.

- `sortedPage` (`apps/api/src/platform/sort.ts`) u sloupce NOT NULL řadí hodnotou a id a kurzor je porovnání dvojice, takže jeden index slouží oběma směrům. U sloupce s prázdnými hodnotami (`leads.leads.company_name`, `deals.deals.expected_close_date`) řadí s NULLS LAST v obou směrech a každý směr má vlastní index.
- Indexy textových sloupců mají kolaci `cs-x-icu`, kterou `sortedPage` volí pro výchozí `default_locale` cs-CZ. Migrace bez této kolace skončí chybou. Pro jiný jazyk firmy řazení zůstane správné, jen bez indexu.
- Plány ověřuje `apps/api/test/indexes.test.ts` přes EXPLAIN na tabulkách s 20000 řádky: žádný uzel Sort nad tabulkou a použitý zamýšlený index.
- Indexy vznikají bez CONCURRENTLY, protože migrace běží v transakci. Index nad velkou tabulkou za provozu jde souborem se značkou `-- crm:no-transaction` s jediným příkazem `CREATE INDEX CONCURRENTLY IF NOT EXISTS` mimo transakci, migrace ověří platnost indexu a neplatný po přerušení nahradí `REINDEX INDEX CONCURRENTLY` (ADR-210, první použití indexy úklidu podle ADR-326).

Hledání podle ADR-112 skládá sloupec funkcemi lower a unaccent (`apps/api/src/platform/search.ts:40`), takže indexy `accounts_name_search`, `contacts_name_search` a `contacts_email` nepoužije. ADR-112 to pro desítky tisíc záznamů přijímá.

### 5.4 Retence outboxu a inboxu (ADR-61, ADR-135, ADR-326, ADR-327)

ADR-61 (`docs/adr/adr-register.md:46`) drží zpracované události v outboxu a inboxu 30 dní a neukončené položky dead letter fronty nechává. ADR-135 upřesňuje, že úklid nesmaže ani událost, na kterou položka dead odkazuje.

- Implementováno v úloze `platform.housekeeping` každých 10 minut s vlastními transakcemi pod lease (`apps/api/src/platform/retention.ts`, ADR-326). Úložiště deklaruje platforma (`platformRetention`) a moduly v registru (`retention`: `inbound.events`, `webhooks.deliveries`). Maže po dávkách 1 000 řádků materializovanou CTE se SKIP LOCKED s rozpočtem 60 s: outbox se `published_at` starším 30 dní, pokud na událost neodkazuje řádek inboxu ve stavu dead (index `inbox_dead_event`), inbox se stavem processed a `processed_at` starším 30 dní a se stavem closed a `closed_at` starším 30 dní (ADR-327), klíče idempotence po 24 hodinách (lhůta z kontraktu, ADR-142) a denní čítače kvót po 400 dnech (ADR-163). Metriky `crm_retention_deleted_total`, `crm_retention_oldest_age_seconds` a `crm_retention_period_seconds`, alert `CrmRetentionLagging`, runbook `docs/provoz/uchovani-front.md`.
- Relay po vyčerpání pokusů zapíše inbox dead a událost označí jako zveřejněnou, protože ostatní odběratelé ji zpracovali. Data pro replay zůstávají v outboxu i po 30 dnech (B1).
- Replay je nástroj replay-cli (`apps/api/src/replay-cli.ts`, `apps/api/src/platform/dead-letter.ts`). Vrátí položku do failed s nulovými pokusy a u zveřejněné události vyplní `redelivery_handlers`, relay pak doručí jen těmto odběratelům a sloupec vynuluje. Záznamy processed ostatních odběratelů už úklid mohl smazat, proto se jim událost znovu neposílá. Postup `docs/provoz/dead-letter-replay.md`.
- Položka dead, jejíž řádek outboxu smazal úklid před B1, je osiřelá. Replay ji nahlásí a nezmění. Osiřelou položku a položku odběratele mimo registr operátor uzavře příkazem `close`: status closed, `closed_at`, `close_cause` a `last_error` null. Uzavřená položka se nepočítá do `crm_inbox_dead`, nedrží událost před úklidem (ADR-158) a úklid ji smaže 30 dní po uzavření, záznam o uzavření zůstává v auditu (ADR-327).
- Inbox ve stavu failed se nemaže. Řádek tohoto stavu zůstane trvale jen tehdy, když odběratel z kódu zmizí dřív, než událost zpracuje. Proto replay-cli odmítne odběratele mimo aktuální registr.
- Ostatní tabulky retenci nemají a ADR ji pro ně nepožaduje, kromě upozornění (politika notification_retention_days, implementováno). Bez retence rostou hlavně `platform.audit_events`, `activities.activities`, `deals.history` a `processes.history`.

### 5.5 Osobní údaje bez anonymizace

| Místo | Údaj | Stav |
|---|---|---|
| `platform.inbox.last_error` | text výjimky odběratele | vyřešeno v B6 (ADR-142). Relay ukládá jen typ, kód a id pokusu (`apps/api/src/platform/errors.ts`, `inboxError`) a chybu loguje přes `logError` se stejným id pokusu. Řádky zapsané starým podem před vydáním 1 vyprázdní vydání 2 a omezení CHECK pak jiný tvar nepustí |
| `platform.idempotency_keys.response_body` | kopie odpovědi, například vytvořeného kontaktu | vyřešeno v B6 (ADR-142). Nový kód tělo neukládá, opakování vrátí aktuální, tedy i anonymizovaný stav záznamu. Řádky starých podů zmizí úklidem do 24 hodin, vydání 2 sloupec vyprázdní a omezení CHECK zápis zakáže |
| `platform.idempotency_keys.request_hash` | SHA-256 kanonického požadavku | otisk zůstává 24 hodin, aby šel odhalit jiný požadavek pod stejným klíčem. U požadavku s málo možnými hodnotami jde otisk zkoušením zvrátit. Otevřený bod B6-O2 čeká na potvrzení vlastníka |
| `apps/api/migrations/deals/0001_pipelines_deals.sql:32` | `deals.deals.name` je volný text, který obchodník může pojmenovat po osobě | výmaz maže jen loss_note, hold_reason a reason historie (`apps/api/src/modules/deals/index.ts`). ADR-128 řeší jen název obchodu z konverze. Anonymizaci názvu podle ADR-142 B6 neimplementuje, rozsah čeká na stanovisko právníka (B6-O4 až B6-O6, D12) |
| `apps/api/migrations/core/0001_accounts.sql:6`, `:13` | `core.accounts.name` a `custom` u firmy fyzické osoby podnikatele | firma není subjekt výmazu podle ADR-59. Rozhodnutí patří právníkovi (otevřený bod výjimek ADR-59) |
| `apps/api/migrations/platform/0002_users.sql:5-6` | jméno a e-mail zaměstnance v `platform.users` | mimo rozsah ADR-59, retence ani anonymizace není |
| `apps/api/migrations/org/0001_assignments.sql:12`, `apps/api/migrations/access/0001_role_changes.sql:9`, `:16` | volný text `reason` a `decision_comment` u zaměstnanců a rolí | mimo rozsah ADR-59 |

Moduly se subjekty výmazu (core, leads, activities, attachments, dedupe, tasks, deals, processes) mají v registru fázi a obsluhu `erase`, jak vyžaduje ADR-107.

### 5.6 Ostatní

- `apps/api/src/migrate-cli.ts:12-14`: bez proměnné `APP_DB_ROLE` se práva role API přeskočí jen se zprávou do logu. ADR-131 (`docs/adr/adr-register.md:116`) říká, že neexistující role migraci zastaví. Kontrola v `grantRuntime` platí jen tehdy, když je proměnná nastavená. Manifest ji nastavuje (`deploy/base/migrate-job.yaml`).
- Tabulka a schéma platform vznikají v `migrate.ts:44-47`, ne v migračním souboru, a `apps/api/migrations/platform/0001_init.sql` schéma nezakládá. Spuštění souborů mimo `migrate.ts` by selhalo.

## 6. Odhad objemů pro 100 uživatelů

### 6.1 Co dokumenty uvádějí

- Až 100 uživatelů (`CLAUDE.md:3`), rozšíření na 100 uživatelů ve F3 (`CLAUDE.md:69`).
- Pilot pro 10 uživatelů ve F1 (`CLAUDE.md:67`).
- ADR-112 (`docs/adr/adr-register.md:97`): hledání bez indexu nad složeným textem stačí pro pilot a desítky tisíc záznamů.

Jiná čísla CLAUDE.md ani ADR nemají. Chybí počty firem, kontaktů, leadů a obchodů, počet aktivit a e-mailů na uživatele a den, počet změn obchodu, počet auditních záznamů a délka uchování auditu a historie. Objemy proto nelze odhadnout bez vymýšlení čísel.

### 6.2 Co z modelu plyne

- Tabulky, které rostou s každou akcí a nemají retenci: `activities.activities` (e-maily M365 všech zapnutých schránek, ADR-57), `platform.audit_events` (každá změna, každé čtení auditu a každé vydání URL ke stažení přílohy, ADR-106, ADR-108), `deals.history` a `processes.history`. Aktivity jsou už partitionované po měsících (ADR-140), ostatní jsou prvními kandidáty na partitioning podle času, pokud to potvrdí měření.
- `platform.outbox` a `platform.inbox` drží 30 dní provozu. Jejich velikost určuje počet událostí za 30 dní, ne celkový počet záznamů.
- Aktivity jsou od B14 partitionované po měsících (ADR-140). Pro ostatní tabulky platí, že partitioning nelze doplnit aditivní migrací. Převod existující tabulky na partitionovanou vyžaduje novou tabulku, přesun dat a přejmenování nebo odebrání staré, což `findDestructive` zakazuje (`apps/api/src/platform/migrate.ts:25-30`). U partitionované tabulky musí primární klíč obsahovat klíč partition, takže například `platform.audit_events` s primárním klíčem jen `id` by se musela změnit. Rozhodnutí o partitioningu dalších tabulek proto patří před jejich první produkční data a do nového ADR.
- Pro desítky tisíc záznamů z ADR-112 byly chybějící indexy z 5.3 (nyní doplněné) hlavně otázkou latence seznamů a výmazu, ne kapacity.
- Pro rozhodnutí chybí metrika. Doporučený vstup do nového ADR je měření počtu řádků a velikosti tabulek během pilotu s 10 uživateli a přepočet na 100 uživatelů.
