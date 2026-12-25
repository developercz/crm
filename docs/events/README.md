# Katalog událostí – CRM

Verze katalogu 0.17. Řídí se ADR-36, ADR-61, ADR-67, ADR-75, ADR-89, ADR-95, ADR-107, ADR-135, ADR-137, ADR-143, ADR-158, ADR-176 a ADR-181.

Stav: návrh. Žádná událost zatím nemá nasazeného producenta, proto lze v1 ještě měnit bez nové verze (ADR-75). Schémata jsou v `schemas/` ve formátu JSON Schema 2020-12.

## Pravidla

- **Obálka.** Každá událost má společnou obálku `schemas/envelope.v1.json`. Událost se pojmenovává `<oblast>.<co_se_stalo>` v minulém čase, agregát určuje `aggregate_type`, soubor `<typ>.v<verze>.json`.
- **Bez osobních údajů.** Události nesou jen identifikátory, stavy, částky a kódy z číselníků. Jména, e-maily, telefony, předměty ani úryvky do událostí nepatří. Příjemce si detail dočte přes API modulu. Schéma `data` má `additionalProperties: false`, takže test producenta cizí pole odhalí.
- **Idempotence.** Příjemce si pamatuje zpracované `event_id` v inboxu a opakované doručení přeskočí.
- **Pořadí.** Pořadí je zaručeno jen v rámci agregátu přes `aggregate_version`. Příjemce zahodí událost se starší verzí, než už zpracoval. Napříč agregáty se na pořadí nespoléhá.
- **Agregáty nastavení.** Agregáty bez vlastního záznamu mají pevné `aggregate_id` (ADR-75), aby pořadí přes `aggregate_version` fungovalo:

  | Agregát | aggregate_id |
  |---|---|
  | policies | `6f1c2a00-0000-4000-8000-000000000001` |
  | mail_visibility, scope company | `6f1c2a00-0000-4000-8000-000000000002` |
  | mail_visibility, scope team | id týmu |
  | feature_flags | `6f1c2a00-0000-4000-8000-000000000003` |
  | role_permissions admin | `6f1c2a00-0000-4000-8000-000000000010` |
  | role_permissions sales | `6f1c2a00-0000-4000-8000-000000000011` |
  | role_permissions manager | `6f1c2a00-0000-4000-8000-000000000012` |
  | role_permissions service | `6f1c2a00-0000-4000-8000-000000000013` |
  | role_permissions readonly | `6f1c2a00-0000-4000-8000-000000000014` |
  | role_permissions bi | `6f1c2a00-0000-4000-8000-000000000015` |
  | role_permissions legal | `6f1c2a00-0000-4000-8000-000000000016` |

  Nová role nebo nový agregát nastavení dostane další pevné id v této tabulce. Schémata `settings.policies_changed`, `settings.role_permissions_changed`, `settings.mail_visibility_changed` a `settings.feature_flag_changed` pevná id vynucují. U `settings.feature_flag_changed` je `aggregate_version` nová verze nastavení z čítače platformy, která roste monotónně (ADR-136).
- **Verze.** Do existující verze lze přidat jen nepovinné pole. Odebrání, přejmenování, změna typu nebo povinnosti znamená novou verzi. Producent během přechodu publikuje obě verze, dokud je registr modulů eviduje jako odebírané. Příjemce ignoruje pole, která nezná. Pravidlo platí pro událost od prvního nasazení jejího producenta do sdíleného prostředí (test, staging, produkce). Do té doby se v1 smí měnit a změna se zapíše do changelogu katalogu (ADR-75).
- **Uchování.** Zpracované události v outboxu a inboxu se drží 30 dní, stejně jako PITR, a pak se mažou. Položka inboxu ve stavu dead se nemaže a událost, na kterou odkazuje, zůstane v outboxu, dokud ji replay nevyřeší, i po 30 dnech. Replay je nástroj replay-cli pro admina, ne operace API. Vrátí zvolené položky do failed a u doručené události ji relay doručí jen zvoleným odběratelům, ostatní se znovu nespustí. Každé přehrání se audituje. Položku, kterou přehrát nejde (událost už neexistuje nebo odběratel není v registru), operátor uzavře do stavu closed s auditem a ta se do alertu nepočítá (ADR-158). Počet položek dead podle odběratele je metrika `crm_inbox_dead` s alertem při hodnotě vyšší než nula. Postup je v `docs/provoz/dead-letter-replay.md` (ADR-135). Schémata se drží trvale.
- **Výmaz.** Každý modul, který drží osobní údaje, má v registru modulů fázi výmazu (ADR-67). Odebírá `privacy.erasure_phase_started`, ve své fázi anonymizuje a výsledek potvrdí událostí `privacy.erasure_module_finished` s počty anonymizovaných záznamů v `counts` (ADR-107). Modul, který subjekt vlastní, je v poslední fázi, aby ostatní moduly mohly subjekt ještě dohledat. Registraci fáze u modulu s osobními údaji hlídá architektonický test (ADR-37). Deduplikace (kandidáti s příchozími údaji) je v první fázi (ADR-83). Audit, obchody a procesy D8 anonymizují volný text u záznamů subjektu ve fázi před modulem, který subjekt vlastní (ADR-89). `privacy.erasure_phase_started` nese v `records` všechny zahrnuté záznamy včetně sloučených, zdrojového leadu a vybraných propojených, takže je příjemce nemusí dohledávat. Zámek vzniká podáním žádosti a oznamuje ho `privacy.erasure_lock_acquired` se zahrnutými záznamy, takže konektory nemusejí zjišťovat zámek u každé příchozí položky. Uvolní ho `privacy.erasure_lock_released`. Při cause completed konektory a deduplikace odložená data k zahrnutým záznamům zahodí a evidují jen počet, při rejected a withdrawn je zpracují (ADR-98). Nerozhodnutá žádost po lhůtě publikuje `privacy.erasure_decision_overdue` (ADR-95). Fáze, která nedoběhne do lhůty z politiky erasure_phase_timeout_hours, skončí `privacy.erasure_failed`. Obsluha výmazu běží i u modulu vypnutého feature flagem nebo kill switchem (ADR-83, ADR-137).
- **Vypnutý modul.** Handler modulu vypnutého kill switchem relay nevolá. Položka inboxu čeká ve stavu failed s kódem `module_disabled` bez započítání pokusů a outbox zkusí doručení znovu s pevným odstupem bez zvýšení pokusů. Do dead letter se kvůli vypnutí nedostane a po zapnutí se zpracuje v pořadí outboxu (ADR-137). Handler proto dál zahazuje starší `aggregate_version`, než už zpracoval. Účastníci výmazu `erasure:<id>` běží vždy. Příchozí webhook se uloží a `inbound.event_received` se publikuje i při vypnutém konektoru, jeho odběratel počká v inboxu (ADR-155).
- **Zneplatnění schválení.** Změna částky, měny nebo položek zneplatní schválení slevy synchronně v téže transakci a `discount_approval.invalidated` je jen oznámení (ADR-72). `deal.amount_changed` a `deal.line_items_changed` proto příjemci D8 ke zneplatnění nepotřebují.
- **Výčty příčin.** Pole `cause` událostí obchodu používá stejné hodnoty jako historie obchodu: user, line_items, hold_expired, approval_invalidated, account_merged. Hodnota import je jen v historii, obchod z importu události nepublikuje (ADR-147). Přechod mezi won a lost publikuje dvě události `deal.stage_changed`, znovuotevření s `to_stage_id` null a `transient` true a nové uzavření s `from_stage_id` null. Forecast přeskočí události s `transient` true (ADR-100). Druhá má `causation_id` první (ADR-84, ADR-91).
- **Jazyky.** Události nenesou přeložené texty, jen kódy a identifikátory. `settings.locale_changed` jen oznámí změnu jazyka nebo jeho textů UI (ADR-96).
- **Politiky.** Události nenesou hodnoty politik ani oprávnění. Příjemce `settings.policies_changed` a `settings.role_permissions_changed` si je dočte přes API (ADR-62).
- **Validace.** `check-jsonschema --check-metaschema docs/events/schemas/*.json` a příklad v `examples` každého schématu musí projít proti schématu.

Sloupec producent uvádí id modulu z registru `apps/api/src/modules/index.ts`, kód platformy má id `platform`. Událost bez producenta v kódu nese id plánovaného modulu a poznámku „bez producenta“. Sloupec „Odběratelé v kódu“ uvádí názvy handlerů, které událost skutečně odebírají, a sloupec „Plánovaní příjemci“ fázi nebo modul, který odběr teprve přibude. Shodu katalogu s kódem hlídá `apps/api/test/architecture.test.ts`. Odebírané verze dál eviduje katalog, dokud vlastník nerozhodne o evidenci v registru modulů.

## Changelog

- **0.17:** `Money.currency` ve `common.v1.json` je kód ISO 4217 (vzor `^[A-Z]{3}$`) místo výčtu CZK a EUR, protože povolené měny obchodu určuje politika `allowed_currencies` (ADR-181). Událost může nést i měnu, kterou admin z politiky později odebral. Žádný producent není nasazený, proto se v1 mění bez nové verze (ADR-75). Příjemci se nemění.
- **0.16:** `account.created`, `contact.created`, `lead.created` a `deal.created` nesou povinné `legal_entity_id`, právní subjekt záznamu (ADR-176). Subjekt není osobní údaj. Ostatní události subjekt nenesou, protože se subjekt záznamu zatím nemění. Převod mezi subjekty přinese s G1 nová událost. Žádný producent není nasazený, proto se v1 mění bez nové verze (ADR-75). Odběratel `dedupe.detect` pole ignoruje.
- **0.15:** výchozí role `legal` jako fronta právní kontroly (ADR-174). Výčty rolí v `settings.role_permissions_changed`, `settings.role_change_requested`, `settings.role_change_decided` a `discount_approval.step_assigned` mají hodnotu `legal` a agregát role_permissions legal má pevné id `6f1c2a00-0000-4000-8000-000000000016`. Změna jen přidává hodnotu výčtu, producenti ani příjemci se nemění (ADR-75).
- **0.14:** `user.sensitive_access_changed` publikuje platforma i při schválené změně oprávnění role, a to za každého známého uživatele s touto rolí, kterému se změnila citlivá oprávnění, s aktérem schvalovatelem a id korelace schválení (A6, ADR-90). Dosud jen při změně rolí v tokenu s aktérem system. Struktura schématu se nemění. Odebírá ji `notifications.notify` a při získání oprávnění upozorní ostatní držitele `crm:settings:admin` upozorněním `sensitive_access_granted` jen s id uživatele (ADR-165, doplňuje ADR-122). Alerting místo odběru čte metriku `crm_sensitive_access_grants_total` (`docs/provoz/citliva-opravneni.md`).
- **0.13:** nová událost `import.run_completed` od modulu `import`, jediná za ostrý běh importu s výsledkem a počty po druzích záznamů (C6, ADR-143). Import nepublikuje události jednotlivých záznamů (`account.created`, `contact.created`, `lead.created`, `deal.created`, `deal.stage_changed`, `activity.created`), deduplikaci volá přímo v transakci zápisu. Výčet `cause` historie obchodu má hodnotu `import`, události obchodu ji nenesou, protože je import nepublikuje (ADR-147). Modul `import` je účastníkem výmazu `erasure:import` ve fázi 2. Ostatní schémata se nemění.
- **0.12:** pravidlo uchování podle ADR-135. Událost s položkou dead letter se neuklízí ani po 30 dnech, replay funguje kdykoli a přehraná událost jde jen zvoleným odběratelům. Nepřehratelnou položku lze uzavřít (ADR-158). Schémata událostí se nemění (B1).
- **0.11:** modul `audit` je účastníkem výmazu ve vlastní fázi před vlastníky subjektu a odebírá `privacy.erasure_phase_started` jako `erasure:audit` (B9, ADR-89, ADR-107). Deduplikace odebírá `privacy.erasure_lock_acquired` a `privacy.erasure_lock_released` a během zámku odkládá shody se zahrnutými záznamy (B9, ADR-95, ADR-98). Schémata se nemění.
- **0.10:** nová událost `user.status_changed` od platformy, publikuje ji úloha platform.user_status_sync při změně stavu uživatele v Keycloaku (ADR-138). Odebírá ji handler `processes.inactive_user`, který přeřadí přidělené kroky neaktivního uživatele (ADR-150). `discount_approval.step_assigned` a `process.assignee_changed` mají v `cause` novou hodnotu `assignee_inactive`. Při deaktivaci se `user.sensitive_access_changed` nepublikuje, protože role se nezměnily, ztrátu přístupu nese `user.status_changed` a audit (B4, OB-8).
- **0.9:** nová událost `settings.feature_flag_changed` od modulu `settings` s pevným agregátem `feature_flags` (B3, ADR-137). Pravidlo pro handlery vypnutého modulu. Ostatní schémata se nemění (ADR-75).
- **0.8:** nová událost `inbound.event_received` od modulu `inbound` (C1, ADR-141). Sloupec producent uvádí id modulů z registru a `platform`, příjemci rozdělení na odběratele v kódu a plánované, opravené podle ADR-109, ADR-122, ADR-133 a ADR-136. Doplněný odběratel `privacy.erasure_journal` a účastníci výmazu `erasure:<id>`. Ostatní schémata se nemění, nová verze událostí nevzniká (ADR-75).
- **0.7:** privacy.erasure_module_finished nese nepovinné counts s počty anonymizovaných záznamů podle typu, které modul soukromí ukazuje v průběhu žádosti (ADR-107).
- **0.6:** deal.stage_changed s polem transient a podmínkami pro mezistav, discount_approval.invalidated s cause owner_changed, process.assignee_changed s unassigned a dalšími příčinami, user.sensitive_access_changed vyžaduje aspoň jednu změnu, opravené příklady (ADR-97, ADR-100, ADR-102).
- **0.5:** nové události privacy.erasure_lock_acquired, privacy.erasure_decision_overdue (ADR-95) a settings.locale_changed (ADR-96).
- **0.4:** deal.stage_changed s nulovatelnými fázemi pro mezistav won a lost. Nové události deal.pipeline_changed, dedupe.link_updated, settings.role_change_decided, user.sensitive_access_changed a privacy.erasure_lock_released. privacy.erasure_phase_started nese records. Rozšířené výčty cause u discount_approval.invalidated, discount_approval.step_assigned a dedupe.link_removed. Pevná aggregate_id vynucená ve schématech nastavení a opravené příklady. Změny v1 podle ADR-75.
- **0.3:** opraveny dvojité tečky v popisech. deal.amount_changed bez admin_correction, cause sjednoceno s historií obchodu (deal.hold_changed user a hold_expired). signature.envelope_status_changed má envelope_id nulovatelné. discount_approval.step_assigned nese frontu role, eskalaci a unassigned. process.transferred nese typ a stav. settings.role_permissions_changed nese change_id. settings.policies_changed má pevné aggregate_id. Nové události deal.account_changed, discount_approval.invalidated, process.assignee_changed, process.sla_breached, process.subject_changed, settings.role_change_requested, dedupe.records_linked, dedupe.link_removed a privacy.erasure_failed. Změny v1 jsou podle ADR-75 povolené, protože žádný producent není nasazený.
- **0.2:** výmaz ve fázích (ADR-67), sloučení, politiky a oprávnění rolí, organizace a týmy.
- **0.1:** první katalog.

## Události

| Typ | Verze | Producent | Agregát | Popis | Odběratelé v kódu | Plánovaní příjemci |
|---|---|---|---|---|---|---|
| `account.created` | 1 | `core` | account | Firma vytvořena | `dedupe.detect` | — |
| `account.updated` | 1 | `core` | account | Firma upravena | — | — |
| `account.archived` | 1 | `core` | account | Firma archivována | — | — |
| `account.erp_linked` | 1 | `erp` (bez producenta) | account | Firma spárována s ERP (ADR-55) | — | jádro, deduplikace |
| `account.merged` | 1 | `core` | account | Firma sloučena do přeživší firmy (ADR-68). Agregátem je přeživší firma. Sloučení uplatní synchronně účastníci sloučení v téže transakci (ADR-68, ADR-82), událost je oznámení. | — | — |
| `contact.created` | 1 | `core` | contact | Kontakt vytvořen | `dedupe.detect` | — |
| `contact.updated` | 1 | `core` | contact | Kontakt upraven | — | konektor M365 |
| `contact.archived` | 1 | `core` | contact | Kontakt archivován | — | — |
| `contact.merged` | 1 | `core` | contact | Kontakt sloučen do přeživšího kontaktu (ADR-68). Agregátem je přeživší kontakt. Sloučení uplatní synchronně účastníci sloučení v téže transakci (ADR-68, ADR-82), událost je oznámení. | — | — |
| `lead.created` | 1 | `leads` | lead | Lead vytvořen | `dedupe.detect` | — |
| `lead.status_changed` | 1 | `leads` | lead | Změna stavu leadu (ADR-31, ADR-44, ADR-69) | — | reporty (F2) |
| `lead.converted` | 1 | `leads` | lead | Lead konvertován. Přenos podprocesů proběhl v téže transakci (ADR-66). | — | reporty (F2) |
| `lead.merged` | 1 | `leads` | lead | Lead sloučen do přeživšího leadu (ADR-68). Agregátem je přeživší lead. Sloučení uplatní synchronně účastníci sloučení v téže transakci (ADR-68, ADR-82), událost je oznámení. | — | — |
| `deal.created` | 1 | `deals` | deal | Obchod vytvořen | — | forecast (F2) |
| `deal.stage_changed` | 1 | `deals` | deal | Změna fáze včetně uzavření, znovuotevření a systémového návratu. U přechodu mezi won a lost má první událost to_stage_id null a transient true, druhá from_stage_id null (ADR-39, ADR-41, ADR-45, ADR-46, ADR-65, ADR-84, ADR-91, ADR-100) Brány a zneplatnění běží synchronně (ADR-72). | — | forecast (F2) |
| `deal.close_corrected` | 1 | `deals` | deal | Oprava uzavíracích údajů uzavřeného obchodu (ADR-69) | — | forecast (F2) |
| `deal.amount_changed` | 1 | `deals` | deal | Změna částky nebo částky před slevou (ADR-53, ADR-64). Schválení slevy už bylo zneplatněno v téže transakci (ADR-72). | — | forecast (F2), reporty (F2) |
| `deal.line_items_changed` | 1 | `deals` (bez producenta) | deal | Nahrazeny položky obchodu (ADR-53). Schválení slevy už bylo zneplatněno v téže transakci (ADR-72). | — | reporty (F2) |
| `deal.hold_changed` | 1 | `deals` | deal | Pozastavení nebo obnovení, ručně nebo po konci lhůty (ADR-48, ADR-69) | — | forecast (F2) |
| `deal.owner_changed` | 1 | `deals` | deal | Změna vlastníka | — | — |
| `deal.pipeline_changed` | 1 | `deals` | deal | Obchod přesunut do jiné pipeline (ADR-87) | — | forecast (F2), reporty (F2) |
| `deal.account_changed` | 1 | `deals` | deal | Obchod přesunut na přeživší firmu při sloučení (ADR-82) | — | forecast (F2), reporty (F2) |
| `process.started` | 1 | `processes` | process | Podproces spuštěn (ADR-49) Brány obchodu se vyhodnocují synchronně (ADR-72). | — | — |
| `process.stage_changed` | 1 | `processes` | process | Posun ve fázi podprocesu | — | — |
| `process.finished` | 1 | `processes` | process | Podproces ukončen s výsledkem Brány obchodu se vyhodnocují synchronně (ADR-72). Zrušení podprocesu leadu výmazem událost nepublikuje, výmaz oznamují události soukromí (ADR-171). | — | — |
| `process.transferred` | 1 | `processes` | process | Podproces přenesen z leadu na obchod v transakci konverze, aktivní i ukončený (ADR-66, ADR-73) | — | reporty (F2) |
| `process.assignee_changed` | 1 | `processes` | process | Přeřazení řešitele fáze předprodeje nebo právní kontroly, nebo přechod fáze do unassigned, i po deaktivaci řešitele s cause assignee_inactive (ADR-76, ADR-97, ADR-150) | `notifications.notify` | — |
| `process.sla_breached` | 1 | `processes` | process | Uplynula lhůta fáze nebo úrovně schválení u kteréhokoli podprocesu (ADR-65, ADR-93) | `notifications.notify` | — |
| `process.subject_changed` | 1 | `processes` (bez producenta) | process | Nová verze smlouvy v právní kontrole, proces se vrátil do posouzení (ADR-80) | — | přílohy, konektor DocuSign |
| `discount_approval.step_assigned` | 1 | `processes` | process | Úroveň schválení slevy přidělena schvalovateli nebo frontě role, i eskalací, přeřazením a po deaktivaci schvalovatele s cause assignee_inactive (ADR-50, ADR-58, ADR-76, ADR-150) | `notifications.notify` | — |
| `discount_approval.step_decided` | 1 | `processes` | process | Rozhodnutí na úrovni schválení slevy (ADR-50) | — | — |
| `discount_approval.invalidated` | 1 | `processes` | process | Schválení slevy zneplatněno změnou obchodu v téže transakci (ADR-65, ADR-72) | `notifications.notify` | — |
| `signature.envelope_status_changed` | 1 | `docusign` (bez producenta) | signature_envelope | Změna stavu obálky (ADR-51, ADR-63). Agregátem je obálka v CRM. | — | procesy D8 (právní kontrola), přílohy |
| `attachment.available` | 1 | `attachments` | attachment | Verze přílohy je dostupná | — | procesy D8 |
| `attachment.archived` | 1 | `attachments` | attachment | Verze přílohy archivována | — | procesy D8 |
| `activity.created` | 1 | `activities` | activity | Aktivita zapsána ručně nebo z konektoru | `leads.first_contact` | — |
| `inbound.event_received` | 1 | `inbound` | inbound_event | Ověřená příchozí událost z webhooku uložena v inboxu příchozích událostí (ADR-25, ADR-141). Nese jen id řádku, zdroj a id operace, data se dočtou přes API zdroje. | — | konektor DocuSign (C3), konektor M365 (C2) |
| `import.run_completed` | 1 | `import` | import_run | Ostrý běh importu skončil s výsledkem completed, stopped, failed nebo cancelled (ADR-143). Nese id běhu, zdroj, důvod zastavení a počty po druzích záznamů, žádné osobní údaje. Zkušební běh událost nepublikuje. | — | — |
| `mailbox.sync_changed` | 1 | `m365` (bez producenta) | mailbox | Změna synchronizace schránky (ADR-57) | — | aktivity |
| `org.assignment_changed` | 1 | `org` | org_assignment | Nové, ukončené nebo opravené organizační přiřazení (ADR-58, ADR-70) | — | procesy D8 (schvalovatelé), aktivity (náhled e-mailů) |
| `org.team_changed` | 1 | `org` | team | Tým vytvořen, přejmenován nebo archivován (ADR-70) | — | obchody (pipeline týmu), nastavení |
| `settings.mail_visibility_changed` | 1 | `settings` | mail_visibility | Změna náhledu metadat e-mailů podřízených (ADR-42) Zneplatnění cache v aktivitách odběr nepotřebuje, nastavení se čte přímo z databáze (ADR-109). | — | — |
| `settings.locale_changed` | 1 | `i18n` | locale | Jazyková verze vytvořena, upravena nebo změněny její texty UI (ADR-96). Agregátem je jazyk. | — | UI (zneplatnění cache textů do 60 s) |
| `settings.feature_flag_changed` | 1 | `settings` | feature_flags | Zapnutí nebo vypnutí modulu nebo funkce (ADR-137). Nese klíč, druh, novou hodnotu a verzi nastavení, důvod jen v auditu. Cache flagů se zneplatňuje přes pg_notify na kanálu crm_settings, ne odběrem události (ADR-136). | — | alerting na vypnutí modulu |
| `settings.policies_changed` | 1 | `settings` | policies | Změna politik (ADR-62). Hodnoty si příjemce dočte přes API. Cache politik se zneplatňuje přes pg_notify na kanálu crm_settings, ne odběrem události (ADR-136). | — | — |
| `settings.role_permissions_changed` | 1 | `access` | role_permissions | Změna oprávnění role použita, u citlivých oprávnění po schválení druhou osobou (ADR-56, ADR-62, ADR-78) Cache oprávnění se zneplatňuje přes pg_notify na kanálu crm_settings, ne odběrem události (ADR-136). | — | — |
| `settings.role_change_requested` | 1 | `access` | role_permission_change | Žádost o změnu citlivých oprávnění čeká na schválení (ADR-78). Agregátem je žádost. | `notifications.notify` | — |
| `settings.role_change_decided` | 1 | `access` | role_permission_change | Žádost o změnu citlivých oprávnění ukončena (ADR-78, ADR-90). Agregátem je žádost. Notifikace se neposílá, ADR-122 ji mezi upozornění nezahrnuje. | — | — |
| `user.sensitive_access_changed` | 1 | `platform` | user | Uživatel získal nebo ztratil citlivé oprávnění změnou rolí v Keycloaku nebo schválenou změnou oprávnění role (ADR-90). Získání upozorní ostatní držitele crm:settings:admin (ADR-165). | `notifications.notify` | alerting přes metriku `crm_sensitive_access_grants_total` |
| `user.status_changed` | 1 | `platform` | user | Uživatel zakázaný nebo smazaný v Keycloaku se stal neaktivním, nebo znovu povolený aktivním (ADR-138). Publikuje úloha platform.user_status_sync. Nese jen id, příznak active a příčinu. | `processes.inactive_user` | alerting |
| `dedupe.records_linked` | 1 | `dedupe` | record_link | Dva záznamy propojeny vazbou (ADR-79) | — | — |
| `dedupe.link_updated` | 1 | `dedupe` | record_link | Vazba přesunuta na přeživší záznam při sloučení (ADR-89) | — | — |
| `dedupe.link_removed` | 1 | `dedupe` | record_link | Vazba záznamů zrušena (ADR-79) | — | — |
| `privacy.erasure_approved` | 1 | `privacy` | erasure_request | Schválený výmaz (ADR-59) Audit zapisuje modul privacy synchronně. | — | — |
| `privacy.erasure_phase_started` | 1 | `privacy` | erasure_request | Začátek fáze výmazu. records jsou všechny zahrnuté záznamy včetně sloučených, zdrojového leadu a vybraných propojených (ADR-67, ADR-89) | `erasure:core`, `erasure:deals`, `erasure:leads`, `erasure:processes`, `erasure:tasks`, `erasure:activities`, `erasure:dedupe`, `erasure:attachments`, `erasure:audit`, `erasure:import` | — |
| `privacy.erasure_module_finished` | 1 | `platform` | erasure_module_run | Modul dokončil nebo nedokončil svou část výmazu (ADR-67). Agregátem je běh modulu. Nese počty anonymizovaných záznamů (ADR-107). Publikuje ji společný účastník výmazu z platformy za každý modul s obsluhou výmazu (ADR-107). | `privacy.module_finished` | — |
| `privacy.erasure_completed` | 1 | `privacy` | erasure_request | Výmaz dokončen ve všech modulech (ADR-59, ADR-67) Deník výmazů zapisuje odběratel privacy.erasure_journal (ADR-133), audit zapisuje modul privacy synchronně. | `privacy.erasure_journal` | — |
| `privacy.erasure_failed` | 1 | `privacy` | erasure_request | Výmaz selhal nebo fáze nedoběhla ve lhůtě, žádost je failed (ADR-67, ADR-83) Notifikace se neposílá, ADR-122 ji mezi upozornění nezahrnuje. | — | alerting |
| `privacy.erasure_lock_acquired` | 1 | `privacy` | erasure_request | Zahrnuté záznamy zamčeny podáním žádosti o výmaz (ADR-89, ADR-95). Deduplikace podle něj zapíše zámky a shody se zamčenými záznamy odkládá jen s identifikátory (ADR-98). | `dedupe.erasure_lock_acquired` | konektory (odložení příchozích dat) |
| `privacy.erasure_decision_overdue` | 1 | `privacy` | erasure_request | O žádosti o výmaz nikdo nerozhodl do lhůty z politiky erasure_decision_due_days (ADR-95) | `notifications.notify` | — |
| `privacy.erasure_lock_released` | 1 | `privacy` | erasure_request | Zámek zahrnutých záznamů uvolněn po dokončení, zamítnutí nebo stažení žádosti (ADR-89). Deduplikace odložené shody při completed zahodí a eviduje počet, při rejected a withdrawn je vyhodnotí znovu (ADR-98). | `dedupe.erasure_lock_released` | konektory (zpracování odložených dat) |
