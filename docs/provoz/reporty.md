# Reporty: provoz, limity a čtecí replika

Stav k 26. 12. 2026, kontrakt v1.45 (ADR-183 až ADR-192). Popis pro provoz a správce, ne pro uživatele.

## Co modul dělá

Modul `reports` (rozšíření, kill switch `module.reports`) ukládá definice reportů do `reports.reports` a nástěnky do `reports.dashboards` a vyhodnocuje reporty nad zdroji entit ostatních modulů. Každé spuštění (`POST /v1/reports/{id}/run`) i náhled (`POST /v1/reports/preview`) běží v transakci jen pro čtení s `statement_timeout`, vždy s filtrem rozsahu dat spouštějícího uživatele, a zapíše audit `report.run` bez hodnot.

## Filtr přes odkaz (ADR-187)

Filtr definice může mít vedle `field` i `ref_field`: podmínka se pak vyhodnotí nad polem odkazované entity, například obchody firem ve stavu active (`{ field: account_id, ref_field: status, operator: eq, value: active }`). Odkazy, přes které to jde, uvádí `filter_through` v `x-report-catalog` (kontakt a obchod na firmu, obchod na hlavní kontakt, aktivita na obchod, lead, kontakt a firmu, úkol na obchod, lead a firmu), jen jedna úroveň.

- Podmínka je poddotaz `IN` nad zdrojem odkazované entity, který dodává modul, jenž ji vlastní. Modul `reports` cizí schéma nezná.
- V poddotazu je vždy filtr rozsahu dat odkazované entity pro spouštějícího. Záznam, jehož odkazovaný záznam uživatel nevidí, podmínku nesplní nikdy, ani u negace. Report proto nic neprozradí o firmách, kontaktech, leadech a obchodech mimo rozsah.
- Filtr vyžaduje oprávnění ke čtení odkazované entity a jejího pole, jinak 403 s auditem. Vypnutý modul odkazované entity vrací 503 `module-disabled`.
- Osobní údaj odkazované entity jde filtrovat jen jako prázdný nebo vyplněný, i v náhledu.
- Audit `report.run` zapisuje pole přes odkaz jako `account_id.status`, bez hodnot.
- Výkon: poddotaz je hash semi join, měření v `docs/data/vykon-reportu.md`. Indexy nepřibyly.

## Grafy a nástěnky (R4, ADR-189 až ADR-192)

- Zobrazení (tabulka, sloupcový, čárový, koláč, prstenec, číslo s trendem) je součást uložené definice (`display`). Report bez něj je tabulka. Číslo s trendem počítá v téže transakci stejný výpočet za předchozí období jediného filtru `in_period`, kvótu navíc nestojí.
- Nástěnka je záznam modulu `reports` se stejnou viditelností a oprávněními jako report. Komponenta se vyhodnocuje samostatně (`POST /v1/dashboards/{id}/components/{component_id}/run`, 5 tokenů) s oprávněními a rozsahem dat spouštějícího. Nedostupný report (nevidí, archivovaný, chybí oprávnění, vypnutý modul) vrací 200 se stavem `unavailable`, chybějící oprávnění se audituje jako `permission.denied`.
- Filtr nástěnky (období, tým, vlastník, subjekt, záznam) se přidá k filtrům reportu podle `dashboard_filters` entity v `x-report-catalog`, rozsah dat nerozšíří. Co se na komponentu nepoužilo, uvádí `ignored_filters`.
- Filtr na konkrétní firmu, kontakt, lead nebo obchod ukládá jen id. Popisky vrací `GET /v1/reports/ref-labels` jen pro záznamy v rozsahu dat, ostatní jako `restricted`.
- Web spouští nejvýš dva díly nástěnky naráz, jen při otevření a tlačítkem Obnovit. Odmítnutí 429 díl po `Retry-After` zopakuje nejvýš dvakrát.

## Souběh vyhodnocení (ADR-191)

Spuštění reportu, náhled i díl nástěnky prochází v podu bránou před transakcí operace. Brána pustí nejvýš `REPORTS_POOL_MAX` vyhodnocení naráz a jednomu uživateli nejvýš o jedno méně (aspoň jedno), takže report jiného uživatele dostane spojení i během cizí nástěnky. Čekající se pouštějí v pořadí příchodu. Čekání trvá nejvýš `report_statement_timeout_ms`, pak API vrátí 429 `rate-limited` s `Retry-After`. Čekání nedrží spojení hlavního poolu (10 spojení).

| Metrika | Význam |
|---|---|
| `crm_report_admissions_total{outcome="immediate"}` | vyhodnocení přijaté hned |
| `crm_report_admissions_total{outcome="queued"}` | vyhodnocení přijaté po čekání na volné místo |
| `crm_report_admissions_total{outcome="rejected"}` | odmítnuto 429 po vypršení čekání |
| `crm_report_evaluations_running` | vyhodnocení, která v podu právě běží |

Trvale rostoucí `rejected` znamená, že reporty pod nestíhá. Zvážit vyšší `REPORTS_POOL_MAX` spolu s kapacitou databáze, čtecí repliku nebo další repliku API.

## Obrazovky (R3, ADR-188)

Web má oblast Reporty (`/reports`) a Nástěnky (`/dashboards`) s `crm:reports:read` a zapnutým modulem `reports`. Editor reportu i nástěnky vyžaduje `crm:reports:write`, náhled se spouští tlačítkem a každý náhled, spuštění i díl nástěnky stojí 5 tokenů kvóty. Uložený report a nástěnka se spustí při otevření. Popis obrazovek je v `docs/ux/obrazovky.md` oddíl 2.20 a 2.21, ruční průchod v `docs/plan/testovaci-scenare-ui.md` oddíl 21 a 22. Seed lokálního prostředí zakládá vzorové firemní reporty a nástěnku Přehled obchodu.

## Politiky

| Politika | Výchozí | Rozsah | Význam |
|---|---|---|---|
| `report_max_rows` | 5000 | 100 až 50 000 | Nejvíc řádků výsledku. Celkový součet se počítá přes všechno, výsledek nese `truncated`. |
| `report_statement_timeout_ms` | 10 000 | 1000 až 60 000 | Nejdelší dotaz reportu. Databáze ho ukončí a API vrátí 422 `report-timeout`, audit `failed`. |
| `dashboard_max_components` | 12 | 1 až 20 | Nejvíc dílů nástěnky. Čte se při uložení, snížení nepůsobí zpětně, úprava nástěnky nad stropem projde, když počet dílů nezvyšuje. |
| `group_currency` | CZK | měny lístku ČNB | Cílová měna peněžních agregací, když subjekty reportu nemají společnou měnu nebo report chce režim `group` (ADR-186). |

Politiky reportů mají `x-policy-evaluation` current, změna platí od dalšího spuštění nebo uložení. Spuštění i náhled stojí 5 tokenů příchozí kvóty (`x-quota-cost`, ADR-163).

## Konfigurace nasazení

| Proměnná | Výchozí | Význam |
|---|---|---|
| `REPORTS_DATABASE_URL` | prázdná | Adresa čtecí repliky. Bez ní reporty čtou z primární databáze. |
| `REPORTS_POOL_MAX` | 3 | Velikost samostatného poolu reportů (1 až 20). Platí s replikou i bez ní a podle ní brána omezuje souběh vyhodnocení v podu (ADR-191). |

Pilot repliku nepotřebuje (měření v `docs/data/vykon-reportu.md`). Samostatný pool omezí počet souběžně běžících reportů na pod, takže těžké reporty nevyčerpají pool běžných operací (10 spojení).

## Zapnutí čtecí repliky

1. CloudNativePG: cluster s aspoň jednou replikou má službu `<cluster>-ro`. Spravovaný Postgres: read replica poskytovatele.
2. Role API (`crm_app`) se na repliku replikuje sama, na replice nic nezakládat. Spojení musí jít přes TLS jako na primární databázi.
3. Do správce klíčů uložit adresu repliky pod `crm/api` jako vlastnost `reports_database_url` (stejný uživatel a heslo jako `database_url`, host repliky).
4. Do overlay prostředí přidat komponentu `deploy/components/reports-replica`. Ta načte adresu do proměnné `REPORTS_DATABASE_URL`. Replika v namespace `crm-database` je dostupná podle stávající NetworkPolicy, jinde je potřeba doplnit egress na port 5432.
5. Na replice nastavit `hot_standby_feedback = on` a `max_standby_streaming_delay` aspoň na hodnotu politiky `report_statement_timeout_ms`, jinak replika může dotaz reportu zrušit kvůli konfliktu s replikací a uživatel dostane chybu.
6. Po nasazení ověřit, že výsledek reportu nese `"source": "replica"`.

Replika může být několik sekund za primární databází. Report pak neukáže úplně čerstvé změny a výmaz osobních údajů se v něm projeví až se zpožděním repliky (ADR-185, ADR-186). Ukládání definic a audit jdou vždy do primární databáze.

## Chyby a co s nimi

| Odpověď | Příčina | Co udělat |
|---|---|---|
| 422 `report-timeout` | dotaz překročil `report_statement_timeout_ms` | uživatel zúží filtry nebo období, při opakování zvážit repliku nebo vyšší limit politiky |
| 409 `exchange-rate-missing` | chybí kurz ČNB k datu přepočtu | správce doplní historii kurzů (`docs/provoz/kurzy.md`) |
| 409 `conflict` s modulem fx | report potřebuje přepočet a konektor `fx` je vypnutý | zapnout `module.fx`, report bez přepočtu běží dál |
| 503 `module-disabled` | vypnutý `module.reports`, modul zdroje (`activities`, `tasks`) nebo modul odkazované entity filtru přes odkaz | zapnout modul, vypnutí zdroje reporty neblokují |
| 422 u `ref_field` nebo `operator` filtru | odkaz bez `filter_through`, neznámé pole odkazované entity nebo osobní údaj přes odkaz s hodnotou | opravit definici, osobní údaj přes odkaz jen jako prázdný nebo vyplněný |
| 429 `rate-limited` | vyčerpaná kvóta uživatele, nebo vyhodnocení čekalo na pool reportů déle než `report_statement_timeout_ms` | počkat podle `Retry-After`, při častém odmítnutí bránou viz Souběh vyhodnocení |
| 422 u `definition.display` | graf neodpovídá tvaru souhrnu (například koláč se dvěma úrovněmi) | opravit zobrazení nebo seskupení |
| 422 u `components` | díly se překrývají, přesahují mřížku, je jich víc než `dashboard_max_components` nebo report neuvidí každý čtenář nástěnky | upravit rozložení nebo použít report s odpovídající viditelností |

## Audit

`report.run` nese autora, id uloženého reportu (náhled bez id), `entity:<entita>` a názvy použitých polí v `changed_fields` (pole přes odkaz jako `odkaz.pole`), výsledek `success` nebo `failed`. Hodnoty filtrů ani výsledek se nezapisují. Změny sdílených reportů zapisují `report.created`, `report.updated` a `report.archived`, změny sdílených nástěnek `dashboard.created`, `dashboard.updated` a `dashboard.archived`. Díl nástěnky zapisuje `report.run` s id reportu, nedostupný díl kvůli oprávnění `permission.denied` s chybějícími oprávněními.
