# Reporty: provoz, limity a čtecí replika

Stav k 26. 12. 2026, kontrakt v1.44 (ADR-183 až ADR-188). Popis pro provoz a správce, ne pro uživatele.

## Co modul dělá

Modul `reports` (rozšíření, kill switch `module.reports`) ukládá definice reportů do `reports.reports` a vyhodnocuje je nad zdroji entit ostatních modulů. Každé spuštění (`POST /v1/reports/{id}/run`) i náhled (`POST /v1/reports/preview`) běží v transakci jen pro čtení s `statement_timeout`, vždy s filtrem rozsahu dat spouštějícího uživatele, a zapíše audit `report.run` bez hodnot.

## Filtr přes odkaz (ADR-187)

Filtr definice může mít vedle `field` i `ref_field`: podmínka se pak vyhodnotí nad polem odkazované entity, například obchody firem ve stavu active (`{ field: account_id, ref_field: status, operator: eq, value: active }`). Odkazy, přes které to jde, uvádí `filter_through` v `x-report-catalog` (kontakt a obchod na firmu, obchod na hlavní kontakt, aktivita na obchod, lead, kontakt a firmu, úkol na obchod, lead a firmu), jen jedna úroveň.

- Podmínka je poddotaz `IN` nad zdrojem odkazované entity, který dodává modul, jenž ji vlastní. Modul `reports` cizí schéma nezná.
- V poddotazu je vždy filtr rozsahu dat odkazované entity pro spouštějícího. Záznam, jehož odkazovaný záznam uživatel nevidí, podmínku nesplní nikdy, ani u negace. Report proto nic neprozradí o firmách, kontaktech, leadech a obchodech mimo rozsah.
- Filtr vyžaduje oprávnění ke čtení odkazované entity a jejího pole, jinak 403 s auditem. Vypnutý modul odkazované entity vrací 503 `module-disabled`.
- Osobní údaj odkazované entity jde filtrovat jen jako prázdný nebo vyplněný, i v náhledu.
- Audit `report.run` zapisuje pole přes odkaz jako `account_id.status`, bez hodnot.
- Výkon: poddotaz je hash semi join, měření v `docs/data/vykon-reportu.md`. Indexy nepřibyly.

## Obrazovky (R3, ADR-188)

Web má oblast Reporty (`/reports`) s `crm:reports:read` a zapnutým modulem `reports`. Editor (`/reports/new`, `/reports/:id/edit`) vyžaduje `crm:reports:write`, náhled se spouští tlačítkem a každý náhled i spuštění stojí 5 tokenů kvóty. Uložený report se spustí při otevření. Popis obrazovek je v `docs/ux/obrazovky.md` oddíl 2.20, ruční průchod v `docs/plan/testovaci-scenare-ui.md` oddíl 21.

## Politiky

| Politika | Výchozí | Rozsah | Význam |
|---|---|---|---|
| `report_max_rows` | 5000 | 100 až 50 000 | Nejvíc řádků výsledku. Celkový součet se počítá přes všechno, výsledek nese `truncated`. |
| `report_statement_timeout_ms` | 10 000 | 1000 až 60 000 | Nejdelší dotaz reportu. Databáze ho ukončí a API vrátí 422 `report-timeout`, audit `failed`. |
| `group_currency` | CZK | měny lístku ČNB | Cílová měna peněžních agregací, když subjekty reportu nemají společnou měnu nebo report chce režim `group` (ADR-186). |

Obě nové politiky mají `x-policy-evaluation` current, změna platí od dalšího spuštění. Spuštění i náhled stojí 5 tokenů příchozí kvóty (`x-quota-cost`, ADR-163).

## Konfigurace nasazení

| Proměnná | Výchozí | Význam |
|---|---|---|
| `REPORTS_DATABASE_URL` | prázdná | Adresa čtecí repliky. Bez ní reporty čtou z primární databáze. |
| `REPORTS_POOL_MAX` | 3 | Velikost samostatného poolu reportů (1 až 20). Platí s replikou i bez ní. |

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
| 429 `rate-limited` | vyčerpaná kvóta uživatele | počkat podle `Retry-After` |

## Audit

`report.run` nese autora, id uloženého reportu (náhled bez id), `entity:<entita>` a názvy použitých polí v `changed_fields` (pole přes odkaz jako `odkaz.pole`), výsledek `success` nebo `failed`. Hodnoty filtrů ani výsledek se nezapisují. Změny sdílených reportů zapisují `report.created`, `report.updated` a `report.archived`.
