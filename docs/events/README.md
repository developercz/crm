# Katalog událostí – CRM

Verze katalogu 0.7. Řídí se ADR-36, ADR-61, ADR-67, ADR-75, ADR-89, ADR-95 a ADR-107.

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
  | role_permissions admin | `6f1c2a00-0000-4000-8000-000000000010` |
  | role_permissions sales | `6f1c2a00-0000-4000-8000-000000000011` |
  | role_permissions manager | `6f1c2a00-0000-4000-8000-000000000012` |
  | role_permissions service | `6f1c2a00-0000-4000-8000-000000000013` |
  | role_permissions readonly | `6f1c2a00-0000-4000-8000-000000000014` |
  | role_permissions bi | `6f1c2a00-0000-4000-8000-000000000015` |

  Nová role nebo nový agregát nastavení dostane další pevné id v této tabulce. Schémata `settings.policies_changed`, `settings.role_permissions_changed` a `settings.mail_visibility_changed` pevná id vynucují.
- **Verze.** Do existující verze lze přidat jen nepovinné pole. Odebrání, přejmenování, změna typu nebo povinnosti znamená novou verzi. Producent během přechodu publikuje obě verze, dokud je registr modulů eviduje jako odebírané. Příjemce ignoruje pole, která nezná. Pravidlo platí pro událost od prvního nasazení jejího producenta do sdíleného prostředí (test, staging, produkce). Do té doby se v1 smí měnit a změna se zapíše do changelogu katalogu (ADR-75).
- **Uchování.** Zpracované události v outboxu a inboxu se drží 30 dní, stejně jako PITR, a pak se mažou. Replay funguje v tomto okně. Neukončené položky dead letter fronty se nemažou a jejich stáří hlídá alert. Schémata se drží trvale.
- **Výmaz.** Každý modul, který drží osobní údaje, má v registru modulů fázi výmazu (ADR-67). Odebírá `privacy.erasure_phase_started`, ve své fázi anonymizuje a výsledek potvrdí událostí `privacy.erasure_module_finished` s počty anonymizovaných záznamů v `counts` (ADR-107). Modul, který subjekt vlastní, je v poslední fázi, aby ostatní moduly mohly subjekt ještě dohledat. Registraci fáze u modulu s osobními údaji hlídá architektonický test (ADR-37). Deduplikace (kandidáti s příchozími údaji) je v první fázi (ADR-83). Audit, obchody a procesy D8 anonymizují volný text u záznamů subjektu ve fázi před modulem, který subjekt vlastní (ADR-89). `privacy.erasure_phase_started` nese v `records` všechny zahrnuté záznamy včetně sloučených, zdrojového leadu a vybraných propojených, takže je příjemce nemusí dohledávat. Zámek vzniká podáním žádosti a oznamuje ho `privacy.erasure_lock_acquired` se zahrnutými záznamy, takže konektory nemusejí zjišťovat zámek u každé příchozí položky. Uvolní ho `privacy.erasure_lock_released`. Při cause completed konektory a deduplikace odložená data k zahrnutým záznamům zahodí a evidují jen počet, při rejected a withdrawn je zpracují (ADR-98). Nerozhodnutá žádost po lhůtě publikuje `privacy.erasure_decision_overdue` (ADR-95). Fáze, která nedoběhne do lhůty z politiky erasure_phase_timeout_hours, skončí `privacy.erasure_failed`. Obsluha výmazu běží i u modulu vypnutého feature flagem nebo kill switchem.
- **Zneplatnění schválení.** Změna částky, měny nebo položek zneplatní schválení slevy synchronně v téže transakci a `discount_approval.invalidated` je jen oznámení (ADR-72). `deal.amount_changed` a `deal.line_items_changed` proto příjemci D8 ke zneplatnění nepotřebují.
- **Výčty příčin.** Pole `cause` událostí obchodu používá stejné hodnoty jako historie obchodu: user, line_items, hold_expired, approval_invalidated, account_merged. Přechod mezi won a lost publikuje dvě události `deal.stage_changed`, znovuotevření s `to_stage_id` null a `transient` true a nové uzavření s `from_stage_id` null. Forecast přeskočí události s `transient` true (ADR-100). Druhá má `causation_id` první (ADR-84, ADR-91).
- **Jazyky.** Události nenesou přeložené texty, jen kódy a identifikátory. `settings.locale_changed` jen oznámí změnu jazyka nebo jeho textů UI (ADR-96).
- **Politiky.** Události nenesou hodnoty politik ani oprávnění. Příjemce `settings.policies_changed` a `settings.role_permissions_changed` si je dočte přes API (ADR-62).
- **Validace.** `check-jsonschema --check-metaschema docs/events/schemas/*.json` a příklad v `examples` každého schématu musí projít proti schématu.

Sloupec producent zatím uvádí oblast, ne identifikátor modulu. Identifikátory doplní registr modulů (ADR-33).

## Changelog

- **0.7:** privacy.erasure_module_finished nese nepovinné counts s počty anonymizovaných záznamů podle typu, které modul soukromí ukazuje v průběhu žádosti (ADR-107).
- **0.6:** deal.stage_changed s polem transient a podmínkami pro mezistav, discount_approval.invalidated s cause owner_changed, process.assignee_changed s unassigned a dalšími příčinami, user.sensitive_access_changed vyžaduje aspoň jednu změnu, opravené příklady (ADR-97, ADR-100, ADR-102).
- **0.5:** nové události privacy.erasure_lock_acquired, privacy.erasure_decision_overdue (ADR-95) a settings.locale_changed (ADR-96).
- **0.4:** deal.stage_changed s nulovatelnými fázemi pro mezistav won a lost. Nové události deal.pipeline_changed, dedupe.link_updated, settings.role_change_decided, user.sensitive_access_changed a privacy.erasure_lock_released. privacy.erasure_phase_started nese records. Rozšířené výčty cause u discount_approval.invalidated, discount_approval.step_assigned a dedupe.link_removed. Pevná aggregate_id vynucená ve schématech nastavení a opravené příklady. Změny v1 podle ADR-75.
- **0.3:** opraveny dvojité tečky v popisech. deal.amount_changed bez admin_correction, cause sjednoceno s historií obchodu (deal.hold_changed user a hold_expired). signature.envelope_status_changed má envelope_id nulovatelné. discount_approval.step_assigned nese frontu role, eskalaci a unassigned. process.transferred nese typ a stav. settings.role_permissions_changed nese change_id. settings.policies_changed má pevné aggregate_id. Nové události deal.account_changed, discount_approval.invalidated, process.assignee_changed, process.sla_breached, process.subject_changed, settings.role_change_requested, dedupe.records_linked, dedupe.link_removed a privacy.erasure_failed. Změny v1 jsou podle ADR-75 povolené, protože žádný producent není nasazený.
- **0.2:** výmaz ve fázích (ADR-67), sloučení, politiky a oprávnění rolí, organizace a týmy.
- **0.1:** první katalog.

## Události

| Typ | Verze | Producent | Agregát | Popis | Hlavní příjemci |
|---|---|---|---|---|---|
| `account.created` | 1 | jádro | account | Firma vytvořena | deduplikace |
| `account.updated` | 1 | jádro | account | Firma upravena | deduplikace |
| `account.archived` | 1 | jádro | account | Firma archivována | obchody, aktivity |
| `account.erp_linked` | 1 | konektor ERP | account | Firma spárována s ERP (ADR-55) | jádro, deduplikace |
| `account.merged` | 1 | jádro | account | Firma sloučena do přeživší firmy (ADR-68). Agregátem je přeživší firma. | obchody, aktivity, přílohy, procesy D8 |
| `contact.created` | 1 | jádro | contact | Kontakt vytvořen | deduplikace |
| `contact.updated` | 1 | jádro | contact | Kontakt upraven | deduplikace, konektor M365 |
| `contact.archived` | 1 | jádro | contact | Kontakt archivován | aktivity |
| `contact.merged` | 1 | jádro | contact | Kontakt sloučen do přeživšího kontaktu (ADR-68). Agregátem je přeživší kontakt. | obchody, aktivity, přílohy, úkoly |
| `lead.created` | 1 | leady | lead | Lead vytvořen | deduplikace |
| `lead.status_changed` | 1 | leady | lead | Změna stavu leadu (ADR-31, ADR-44, ADR-69) | reporty (F2) |
| `lead.converted` | 1 | leady | lead | Lead konvertován. Přenos podprocesů proběhl v téže transakci (ADR-66). | reporty (F2) |
| `lead.merged` | 1 | leady | lead | Lead sloučen do přeživšího leadu (ADR-68). Agregátem je přeživší lead. | aktivity, přílohy, úkoly, procesy D8 |
| `deal.created` | 1 | obchody | deal | Obchod vytvořen | forecast (F2) |
| `deal.stage_changed` | 1 | obchody | deal | Změna fáze včetně uzavření, znovuotevření a systémového návratu. U přechodu mezi won a lost má první událost to_stage_id null a transient true, druhá from_stage_id null (ADR-39, ADR-41, ADR-45, ADR-46, ADR-65, ADR-84, ADR-91, ADR-100) | procesy D8, forecast (F2) |
| `deal.close_corrected` | 1 | obchody | deal | Oprava uzavíracích údajů uzavřeného obchodu (ADR-69) | forecast (F2) |
| `deal.amount_changed` | 1 | obchody | deal | Změna částky nebo částky před slevou (ADR-53, ADR-64). Schválení slevy už bylo zneplatněno v téže transakci (ADR-72). | forecast (F2), reporty (F2) |
| `deal.line_items_changed` | 1 | obchody | deal | Nahrazeny položky obchodu (ADR-53). Schválení slevy už bylo zneplatněno v téže transakci (ADR-72). | reporty (F2) |
| `deal.hold_changed` | 1 | obchody | deal | Pozastavení nebo obnovení, ručně nebo po konci lhůty (ADR-48, ADR-69) | forecast (F2), úkoly |
| `deal.owner_changed` | 1 | obchody | deal | Změna vlastníka | procesy D8, úkoly |
| `deal.pipeline_changed` | 1 | obchody | deal | Obchod přesunut do jiné pipeline (ADR-87) | forecast (F2), reporty (F2) |
| `deal.account_changed` | 1 | obchody | deal | Obchod přesunut na přeživší firmu při sloučení (ADR-82) | forecast (F2), reporty (F2) |
| `process.started` | 1 | procesy D8 | process | Podproces spuštěn (ADR-49) | obchody (brány) |
| `process.stage_changed` | 1 | procesy D8 | process | Posun ve fázi podprocesu | úkoly |
| `process.finished` | 1 | procesy D8 | process | Podproces ukončen s výsledkem | obchody (brány) |
| `process.transferred` | 1 | procesy D8 | process | Podproces přenesen z leadu na obchod v transakci konverze, aktivní i ukončený (ADR-66, ADR-73) | úkoly, reporty (F2) |
| `process.assignee_changed` | 1 | procesy D8 | process | Přeřazení řešitele fáze předprodeje nebo právní kontroly, nebo přechod fáze do unassigned (ADR-76, ADR-97) | úkoly, notifikace |
| `process.sla_breached` | 1 | procesy D8 | process | Uplynula lhůta fáze nebo úrovně schválení u kteréhokoli podprocesu (ADR-65, ADR-93) | notifikace |
| `process.subject_changed` | 1 | procesy D8 | process | Nová verze smlouvy v právní kontrole, proces se vrátil do posouzení (ADR-80) | přílohy, konektor DocuSign, úkoly |
| `discount_approval.step_assigned` | 1 | procesy D8 | process | Úroveň schválení slevy přidělena schvalovateli nebo frontě role, i eskalací a přeřazením (ADR-50, ADR-58, ADR-76) | úkoly, notifikace |
| `discount_approval.step_decided` | 1 | procesy D8 | process | Rozhodnutí na úrovni schválení slevy (ADR-50) | úkoly |
| `discount_approval.invalidated` | 1 | procesy D8 | process | Schválení slevy zneplatněno změnou obchodu v téže transakci (ADR-65, ADR-72) | obchody, notifikace |
| `signature.envelope_status_changed` | 1 | konektor DocuSign | signature_envelope | Změna stavu obálky (ADR-51, ADR-63). Agregátem je obálka v CRM. | procesy D8 (právní kontrola), přílohy |
| `attachment.available` | 1 | přílohy | attachment | Verze přílohy je dostupná | procesy D8 |
| `attachment.archived` | 1 | přílohy | attachment | Verze přílohy archivována | procesy D8 |
| `activity.created` | 1 | aktivity | activity | Aktivita zapsána ručně nebo z konektoru | leady (přechod do contacted, ADR-44) |
| `mailbox.sync_changed` | 1 | konektor M365 | mailbox | Změna synchronizace schránky (ADR-57) | aktivity |
| `org.assignment_changed` | 1 | organizace | org_assignment | Nové, ukončené nebo opravené organizační přiřazení (ADR-58, ADR-70) | procesy D8 (schvalovatelé), aktivity (náhled e-mailů) |
| `org.team_changed` | 1 | organizace | team | Tým vytvořen, přejmenován nebo archivován (ADR-70) | obchody (pipeline týmu), nastavení |
| `settings.mail_visibility_changed` | 1 | nastavení | mail_visibility | Změna náhledu metadat e-mailů podřízených (ADR-42) | aktivity (zneplatnění cache do 60 s) |
| `settings.locale_changed` | 1 | nastavení | locale | Jazyková verze vytvořena, upravena nebo změněny její texty UI (ADR-96). Agregátem je jazyk. | UI (zneplatnění cache textů do 60 s) |
| `settings.policies_changed` | 1 | nastavení | policies | Změna politik (ADR-62). Hodnoty si příjemce dočte přes API. | všechny moduly (zneplatnění cache do 60 s) |
| `settings.role_permissions_changed` | 1 | nastavení | role_permissions | Změna oprávnění role použita, u citlivých oprávnění po schválení druhou osobou (ADR-56, ADR-62, ADR-78) | jádro (zneplatnění cache oprávnění do 60 s) |
| `settings.role_change_requested` | 1 | nastavení | role_permission_change | Žádost o změnu citlivých oprávnění čeká na schválení (ADR-78). Agregátem je žádost. | notifikace |
| `settings.role_change_decided` | 1 | nastavení | role_permission_change | Žádost o změnu citlivých oprávnění ukončena (ADR-78, ADR-90). Agregátem je žádost. | notifikace |
| `user.sensitive_access_changed` | 1 | jádro | user | Uživatel získal nebo ztratil citlivé oprávnění změnou rolí v Keycloaku (ADR-90) | audit, alerting, notifikace |
| `dedupe.records_linked` | 1 | deduplikace | record_link | Dva záznamy propojeny vazbou (ADR-79) | jádro, leady |
| `dedupe.link_updated` | 1 | deduplikace | record_link | Vazba přesunuta na přeživší záznam při sloučení (ADR-89) | jádro, leady |
| `dedupe.link_removed` | 1 | deduplikace | record_link | Vazba záznamů zrušena (ADR-79) | jádro, leady |
| `privacy.erasure_approved` | 1 | soukromí | erasure_request | Schválený výmaz (ADR-59) | audit |
| `privacy.erasure_phase_started` | 1 | soukromí | erasure_request | Začátek fáze výmazu. records jsou všechny zahrnuté záznamy včetně sloučených, zdrojového leadu a vybraných propojených (ADR-67, ADR-89) | moduly s osobními údaji zařazené do fáze |
| `privacy.erasure_module_finished` | 1 | modul s osobními údaji | erasure_module_run | Modul dokončil nebo nedokončil svou část výmazu (ADR-67). Agregátem je běh modulu. Nese počty anonymizovaných záznamů (ADR-107). | soukromí |
| `privacy.erasure_completed` | 1 | soukromí | erasure_request | Výmaz dokončen ve všech modulech (ADR-59, ADR-67) | audit |
| `privacy.erasure_failed` | 1 | soukromí | erasure_request | Výmaz selhal nebo fáze nedoběhla ve lhůtě, žádost je failed (ADR-67, ADR-83) | alerting, notifikace |
| `privacy.erasure_lock_acquired` | 1 | soukromí | erasure_request | Zahrnuté záznamy zamčeny podáním žádosti o výmaz (ADR-89, ADR-95) | konektory, deduplikace (odložení příchozích dat) |
| `privacy.erasure_decision_overdue` | 1 | soukromí | erasure_request | O žádosti o výmaz nikdo nerozhodl do lhůty z politiky erasure_decision_due_days (ADR-95) | notifikace |
| `privacy.erasure_lock_released` | 1 | soukromí | erasure_request | Zámek zahrnutých záznamů uvolněn po dokončení, zamítnutí nebo stažení žádosti (ADR-89) | konektory, deduplikace (zpracování odložených dat) |
