# Katalog událostí – CRM

Verze katalogu 0.2. Řídí se ADR-36, ADR-61 a ADR-67. Schémata jsou v `schemas/` ve formátu JSON Schema 2020-12.

## Pravidla

- **Obálka.** Každá událost má společnou obálku `schemas/envelope.v1.json`. Událost se pojmenovává `<oblast>.<co_se_stalo>` v minulém čase, agregát určuje `aggregate_type`, soubor `<typ>.v<verze>.json`.
- **Bez osobních údajů.** Události nesou jen identifikátory, stavy, částky a kódy z číselníků. Jména, e-maily, telefony, předměty ani úryvky do událostí nepatří. Příjemce si detail dočte přes API modulu. Schéma `data` má `additionalProperties: false`, takže test producenta cizí pole odhalí.
- **Idempotence.** Příjemce si pamatuje zpracované `event_id` v inboxu a opakované doručení přeskočí.
- **Pořadí.** Pořadí je zaručeno jen v rámci agregátu přes `aggregate_version`. Příjemce zahodí událost se starší verzí, než už zpracoval. Napříč agregáty se na pořadí nespoléhá.
- **Verze.** Do existující verze lze přidat jen nepovinné pole. Odebrání, přejmenování, změna typu nebo povinnosti znamená novou verzi. Producent během přechodu publikuje obě verze, dokud je registr modulů eviduje jako odebírané. Příjemce ignoruje pole, která nezná.
- **Uchování.** Zpracované události v outboxu a inboxu se drží 30 dní, stejně jako PITR, a pak se mažou. Replay funguje v tomto okně. Neukončené položky dead letter fronty se nemažou a jejich stáří hlídá alert. Schémata se drží trvale.
- **Výmaz.** Každý modul, který drží osobní údaje, má v registru modulů fázi výmazu (ADR-67). Odebírá `privacy.erasure_phase_started`, ve své fázi anonymizuje a výsledek potvrdí událostí `privacy.erasure_module_finished`. Modul, který subjekt vlastní, je v poslední fázi, aby ostatní moduly mohly subjekt ještě dohledat. Registraci fáze u modulu s osobními údaji hlídá architektonický test (ADR-37).
- **Politiky.** Události nenesou hodnoty politik ani oprávnění. Příjemce `settings.policies_changed` a `settings.role_permissions_changed` si je dočte přes API (ADR-62).
- **Validace.** `check-jsonschema --check-metaschema docs/events/schemas/*.json` a příklad v `examples` každého schématu musí projít proti schématu.

Sloupec producent zatím uvádí oblast, ne identifikátor modulu. Identifikátory doplní registr modulů (ADR-33).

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
| `deal.stage_changed` | 1 | obchody | deal | Změna fáze včetně uzavření, znovuotevření a systémového návratu (ADR-39, ADR-41, ADR-45, ADR-46, ADR-65) | procesy D8, forecast (F2) |
| `deal.close_corrected` | 1 | obchody | deal | Oprava uzavíracích údajů uzavřeného obchodu (ADR-69) | forecast (F2) |
| `deal.amount_changed` | 1 | obchody | deal | Změna částky nebo částky před slevou (ADR-53, ADR-64) | procesy D8 (zneplatnění schválení, ADR-50) |
| `deal.line_items_changed` | 1 | obchody | deal | Nahrazeny položky obchodu (ADR-53) | procesy D8 (zneplatnění schválení, ADR-50) |
| `deal.hold_changed` | 1 | obchody | deal | Pozastavení nebo obnovení, ručně nebo po konci lhůty (ADR-48, ADR-69) | forecast (F2), úkoly |
| `deal.owner_changed` | 1 | obchody | deal | Změna vlastníka | procesy D8, úkoly |
| `process.started` | 1 | procesy D8 | process | Podproces spuštěn (ADR-49) | obchody (brány) |
| `process.stage_changed` | 1 | procesy D8 | process | Posun ve fázi podprocesu | úkoly |
| `process.finished` | 1 | procesy D8 | process | Podproces ukončen s výsledkem | obchody (brány) |
| `process.transferred` | 1 | procesy D8 | process | Podproces přenesen z leadu na obchod v transakci konverze (ADR-66) | úkoly, reporty (F2) |
| `discount_approval.step_assigned` | 1 | procesy D8 | process | Úroveň schválení slevy přidělena schvalovateli (ADR-50, ADR-58) | úkoly, notifikace |
| `discount_approval.step_decided` | 1 | procesy D8 | process | Rozhodnutí na úrovni schválení slevy (ADR-50) | úkoly |
| `signature.envelope_status_changed` | 1 | konektor DocuSign | signature_envelope | Změna stavu obálky (ADR-51, ADR-63). Agregátem je obálka v CRM. | procesy D8 (právní kontrola), přílohy |
| `attachment.available` | 1 | přílohy | attachment | Verze přílohy je dostupná | procesy D8 |
| `attachment.archived` | 1 | přílohy | attachment | Verze přílohy archivována | procesy D8 |
| `activity.created` | 1 | aktivity | activity | Aktivita zapsána ručně nebo z konektoru | leady (přechod do contacted, ADR-44) |
| `mailbox.sync_changed` | 1 | konektor M365 | mailbox | Změna synchronizace schránky (ADR-57) | aktivity |
| `org.assignment_changed` | 1 | organizace | org_assignment | Nové, ukončené nebo opravené organizační přiřazení (ADR-58, ADR-70) | procesy D8 (schvalovatelé), aktivity (náhled e-mailů) |
| `org.team_changed` | 1 | organizace | team | Tým vytvořen, přejmenován nebo archivován (ADR-70) | obchody (pipeline týmu), nastavení |
| `settings.mail_visibility_changed` | 1 | nastavení | mail_visibility | Změna náhledu metadat e-mailů podřízených (ADR-42) | aktivity (zneplatnění cache do 60 s) |
| `settings.policies_changed` | 1 | nastavení | policies | Změna politik (ADR-62). Hodnoty si příjemce dočte přes API. | všechny moduly (zneplatnění cache do 60 s) |
| `settings.role_permissions_changed` | 1 | nastavení | role_permissions | Změna oprávnění role (ADR-56, ADR-62) | jádro (zneplatnění cache oprávnění do 60 s) |
| `privacy.erasure_approved` | 1 | soukromí | erasure_request | Schválený výmaz (ADR-59) | audit |
| `privacy.erasure_phase_started` | 1 | soukromí | erasure_request | Začátek fáze výmazu (ADR-67) | moduly s osobními údaji zařazené do fáze |
| `privacy.erasure_module_finished` | 1 | modul s osobními údaji | erasure_module_run | Modul dokončil nebo nedokončil svou část výmazu (ADR-67). Agregátem je běh modulu. | soukromí |
| `privacy.erasure_completed` | 1 | soukromí | erasure_request | Výmaz dokončen ve všech modulech (ADR-59, ADR-67) | audit |
