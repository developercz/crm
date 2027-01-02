# Backlog oprav po revizi z 10. 12. 2026

Zdroj: dokumenty `docs/architektura/registr-modulu.md`, `docs/data/datovy-model.md`, `docs/bezpecnost/threat-model.md`, `docs/ux/obrazovky.md` a `docs/plan/plan-do-pilotu.md`, ověřeno proti commitu 555eef2. Rozhodnutí jsou ADR-135 až ADR-142 v `docs/adr/adr-register.md`, schválená 12. 12. 2026.

Odhady jsou v člověkodnech (MD) jako rozpětí a jsou to odhady. Vlastník podle rolí v CLAUDE.md: Dev A backend a jádro, Dev B integrace a konektory, Dev C frontend.

## 1. Rozhodnutí vlastníka před začátkem prací

| Bod | Co rozhodnout | Proč teď |
|---|---|---|
| R1 | Schválit nebo upravit ADR-126 až ADR-134 | Schváleno vlastníkem 12. 12. 2026 |
| R2 | Schválit ADR-135 až ADR-142 | Schváleno vlastníkem 12. 12. 2026 |
| R3 | ADR-140 partitioning aktivit | Rozhodnuto 12. 12. 2026: partitionovat hned |
| R4 | Převádějí se data z HubSpotu do pilotu | Rozhodnuto 12. 12. 2026: ano, z HubSpotu i dalších CRM (ADR-143) |
| R5 | Pilot proti demo prostředí DocuSign, nebo produkčnímu účtu | Rozhodnuto 12. 12. 2026: demo (ADR-144) |

## 2. Opravy jádra (neblokované externími vstupy)

| Id | Úkol | ADR | Nález | Vlastník | Odhad MD |
|---|---|---|---|---|---|
| B1 | Úklid outboxu nesmí smazat událost s položkou inboxu ve stavu dead, nástroj replay-cli s auditem, metrika a alert dead letter | ADR-135 | `platform/scheduler.ts` úklid, `platform/events.ts:186-200` | Dev A | 2 až 4 |
| B2 | Zneplatnění cache oprávnění, politik a flagů přes pg_notify ve všech podech, odstranit nevolané `invalidate()` | ADR-136 | `platform/permissions.ts:67` nikdo nevolá | Dev A | 2 až 3 |
| B3 | Feature flagy a kill switch, operace nastavení v kontraktu, 503 module-disabled, pozastavení handlerů a úloh, nevypnutelné moduly, flag margin_rules | ADR-137 | ADR-34 v kódu chybí | Dev A, UI Dev C | 6 až 10 |
| B4 | Stav uživatele z Keycloaku, ověření owner_id a assignee_id proti aktivním uživatelům | ADR-138 | `platform/users.ts:34` vždy active true, O7 v threat modelu | Dev A | 3 až 5 |
| B5 | Porty místo injekce mezi moduly, test skutečného grafu importů, chybějící závislost processes na org, přístup jen do vlastního schématu | ADR-139 | `modules/index.ts:44-45`, `processes/discounts.ts:12` | Dev A | 4 až 7 |
| B6 | Technická úložiště bez osobních údajů: last_error jen kód, idempotence bez těla odpovědi, název obchodu ve výmazu | ADR-142 | `platform/events.ts:187`, `platform/idempotency.ts` | Dev A | 3 až 5 |
| B7 | Audit odmítnutých pokusů (403) aspoň u operací, kde to kontrakt požaduje, například tělo e-mailu | kontrakt v1.21 | `app.ts:148` | Dev A | 1 až 2 |
| B8 | Chybějící indexy pro filtry kontraktu a řazení podle ADR-125 | ADR-125 | datový model, sekce nesoulady | Dev A | 1 až 2 |
| B9 | Audit jako samostatná fáze výmazu před vlastníkem subjektu, deduplikace při zámku výmazu | ADR-89, ADR-95, ADR-98 | registr modulů, výmaz | Dev A | 2 až 4 |
| B10 | Opravit katalog událostí podle skutečných producentů a příjemců, doplnit id modulů | ADR-61, ADR-75 | registr modulů, sekce nesoulady | Dev A | 1 až 2 |
| B11 | Integrita pnpm v image a kontrola zranitelností v CI | ADR-60 | O16 v threat modelu | Dev A | 1 až 2 |
| B12 | Deník výmazů v odděleném umístění s jinými klíči a ověřením schématu při čtení | ADR-133 | O12 v threat modelu | Dev A | 2 až 3 |
| B13 | Opravit CLAUDE.md podle ADR-140: partition zakládá úloha plánovače aplikace, ne CronJob | ADR-140 | CLAUDE.md:19 | vlastník | 0,5 |
| B14 | Přestavba activities na měsíční partition, tabulka klíčů konektorů, úloha zakládání partition, metrika chybějící partition, jednorázová výjimka v migrate.ts s kontrolou nepřítomnosti produkčních dat, test | ADR-140 | migrace activities 0001 | Dev A | 3 až 5 |
| B15 | Kurzory stránkování ukládaly čas přes toISOString jen na milisekundy, Postgres drží mikrosekundy, takže řádky shodné na milisekundě se při stránkování přeskakovaly nebo opakovaly. Kurzor nyní nese sloupec načtený jako text v plné přesnosti (sortedPage a seznamy úkolů, auditu, procesů, notifikací, aktivit, žádostí o výmaz a změn oprávnění rolí), starý kurzor s milisekundami dál projde. Hotovo ve větvi fix/b15-kurzor-mikrosekundy | ADR-125 | apps/api/src/platform/sort.ts, platform/http.ts | Dev A | 0,5 |
| B16 | Provoz: zrcadlo image a nástrojů pro CI. Kustomize, kubeconform, Prometheus (promtool) a další nástroje i image se v CI stahují z veřejných registrů, takže výpadek nebo omezení registru shodí CI a zablokuje vydání. Zrcadlit je do vlastního registru (například ghcr.io organizace nebo registr clusteru) s připnutými otisky SHA-256 a CI přepnout na zrcadlo, aktualizace zrcadla skriptem s revizí jako u schémat Kubernetes. Schváleno vlastníkem 26. 12. 2026 | ADR-60, ADR-166 | `.github/workflows/ci.yml`, `deploy/` | Dev A, provoz | 1 až 3 |
| B17 | Uchování technických front: úklid `platform.housekeeping` po dávkách materializovanou CTE se SKIP LOCKED s rozpočtem času nad úložišti platformy a `retention` modulů (outbox, inbox včetně uzavřených položek dead letter, klíče idempotence, denní čítače kvót, `inbound.events`, `webhooks.deliveries`), indexy za provozu mechanismem ADR-210, metriky `crm_retention_*`, alert `CrmRetentionLagging`, runbook `docs/provoz/uchovani-front.md`. Hotovo ve větvi `feat/uchovani-front`, ADR-326 a ADR-327 čekají na schválení. Otevřené: okno opakování zápisů z Marketingu proti 24 hodinám klíče idempotence (ADR-329) | ADR-326, ADR-327, ADR-329 | dřívější úklid mazal jedním příkazem bez limitu, uzavřené položky dead letter a velké tabulky bez indexu úklidu | Dev A | 2 až 3 |

Součet sekce 2: 32,5 až 57,5 MD.

## 3. Integrace F1 (část blokovaná externími vstupy)

| Id | Úkol | ADR | Blokuje | Vlastník | Odhad MD |
|---|---|---|---|---|---|
| C1 | Host inbound, ověřovače podpisů, inbox příchozích událostí | ADR-141 | Nic, lze hned | Dev B | 4 až 6 |
| C2 | Konektor M365 (schránky, odběry, delta, tělo na vyžádání) | ADR-27, ADR-57 | Admin consent v Entra ID a omezení na skupinu schránek | Dev B | 15 až 25 |
| C3 | Konektor DocuSign, obálky, Connect, podepsaná verze jako příloha, `changeProcessSubject` | ADR-51, ADR-63, ADR-80, ADR-144 | Vývojový účet DocuSign v demo prostředí | Dev B | 10 až 15 |
| C4 | Adaptér ERP, produkty a ceny po měnách, položky obchodu, marže | ADR-24, ADR-53, ADR-64, ADR-77 | Specifikace a sandbox ERP | Dev B, Dev A | 12 až 20 |
| C6 | Modul import, zkušební a ostrý běh, mapování fází, deduplikace, adaptér HubSpot | ADR-143 | Token privátní aplikace HubSpot jen pro čtení, seznam objektů k převodu | Dev B | 10 až 18 |
| C7 | Adaptér importu Salesforce přes Bulk API 2.0, mapování objektů a fází, spárování produktů položek s ERP | ADR-143 | Propojená aplikace a účet jen pro čtení ve zdrojové organizaci Salesforce, C4 pro položky | Dev B | 6 až 10 |
| C9 | Adaptér importu CSV pro každé další CRM | ADR-143 | Seznam dalších CRM a vzorové exporty | Dev B | 3 až 5 na zdroj |
| C8 | Konfigurace prostředí DocuSign v nasazení, definice právní kontroly pro pilot bez fáze podpisu | ADR-144 | Nic | Dev B, admin | 1 až 2 |
| C10 | Obrazovky importu: běhy, zkušební výsledek, mapování fází, chyby | ADR-143 | C6 | Dev C | 4 až 6 |
| C5 | UI: karta Položky, podpis v právní kontrole, plné tělo e-mailu, opakování při 503 | ADR-53, ADR-63, ADR-27 | C2 až C4 | Dev C | 8 až 12 |

Odhady C1 až C5 se překrývají s plánem do pilotu. C6 až C9 jsou nový rozsah a k plánu do pilotu se přičítají, tedy 17 až 30 MD s HubSpotem a Salesforce a 3 až 5 MD za každé další CRM.

## 4. Pořadí

1. Týden 1: rozhodnutí R1 až R5. Souběžně C1, B7, B8 a B14, který musí být hotový před prvním nasazením do produkce,, které nové ADR nepotřebují. B1 a B2 hned po schválení ADR-135 a ADR-136.
2. Týdny 2 až 4: B3, B4, B5, B6, B9 (Dev A), C2 nebo C3 podle toho, který externí vstup přijde dřív (Dev B), UI pro B3 a zbývající rozdíly proti ux-ui.md (Dev C).
3. Dál podle plánu do pilotu, kritická cesta je admin consent pro M365.

## 5. Kritéria hotovo pro tento backlog

- Každý úkol má test, který by nález před opravou odhalil.
- Architektonický test selže na cyklu importů a na odkazu do cizího schématu.
- Replay dead letter je ověřený testem včetně události starší než 30 dní.
- Odebrané oprávnění přestane platit ve všech podech do 5 sekund, ověřeno testem se dvěma instancemi.
- V inboxu ani v idempotenci nezůstane po výmazu nic, co identifikuje subjekt.

## 6. Upřesnění po zadáních

Podrobná zadání jsou v `docs/plan/zadani/` (přehled v `README.md`). Odhady ze zadání jsou vyšší než výše a platí místo nich: opravy jádra B1 až B14 dohromady 44 až 67 MD, integrace C1 5 až 8 MD, C6 15 až 25 MD, C7 7 až 12 MD, C8 1 až 2 MD, C10 4 až 6 MD.
