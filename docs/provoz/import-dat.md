# Import dat z HubSpotu

Provozní postup převodu dat z HubSpotu do CRM modulem import. Řídí se ADR-143, ADR-146, ADR-147, ADR-30, ADR-137 a ADR-138. Admin pracuje v Nastavení, sekce Import dat (C10, `docs/ux/obrazovky.md` 2.16), nebo přes API `/v1/import`, obojí s oprávněním `crm:settings:admin`.

## Jak to funguje

- **Zdroj a token.** Adaptér HubSpot čte API jen pro čtení tokenem aplikace účtu HubSpot v hlavičce `Authorization: Bearer`. Token přichází ze správce klíčů přes ExternalSecret, v databázi, logu ani odpovědi API není.
- **Mapování.** Admin si přečte katalog zdroje (`GET /v1/import/sources/hubspot/catalog`, pipeline, fáze a vlastníci načtení živě, nic se neukládá) a uloží mapování (`PUT /v1/import/sources/hubspot/mapping`): otevřené fáze obchodů na otevřené fáze CRM, fáze leadů na stavy leadu, vlastníky na uživatele CRM a vlastnost firmy s IČO. Fáze s branou je povolená, obchod v ní vznikne s auditem a brány platí od dalšího přechodu (ADR-147).
- **Zkušební běh** (`POST /v1/import/runs` s `mode: dry_run`) dělá stejné zápisy jako ostrý, ale každou stránku vrátí zpět. Zůstanou počty po druzích záznamů a problémy jen s klíčem textu, polem a id ve zdroji. Výchozí rozsah je ADR-146: firmy, kontakty, leady, otevřené obchody, aktivity za posledních 24 měsíců a otevřené úkoly, bez příloh. Rozsah lze zúžit v `scope`.
- **Ostrý běh** (`mode: live`, `dry_run_id`) se spouští jen z dokončeného zkušebního běhu, převezme jeho rozsah, výchozího vlastníka a předvolbu a vyžaduje stejnou verzi mapování. Najednou čeká nebo běží jen jeden běh. Na konci publikuje jedinou událost `import.run_completed`, události jednotlivých záznamů ne.
- **Pracovník.** Úloha `import.runner` běží v procesu API pod lease v `platform.job_leases`, takže běh zpracovává jen jeden pod. Každá stránka zdroje (100 záznamů) je krátká transakce s kurzorem. Průchod trvá nejvýš `IMPORT_TIME_BUDGET_SECONDS` (20 s) a při ukončení podu se přeruší. Po pádu podu převezme běh jiný pod po vypršení lease od uloženého kurzoru.
- **Bez zdvojení.** Každý převedený záznam nese původ `origin` (systém `hubspot:<id portálu>`, objekt a id). Opakovaný běh existující záznam nemění ani znovu neověřuje, jen ho započte jako `existing`. Původ zůstává i po sloučení a výmazu, takže import vymazanou osobu znovu nezaloží.
- **Deduplikace.** Nová firma, kontakt a lead jdou hned do detekce shod jako záznamy z API (ADR-68). Firma s IČO, které už má aktivní firma v CRM, vznikne bez IČO a shoda s držitelem IČO jde do fronty deduplikace.
- **Zastavení.** Nemapovaná otevřená fáze v katalogu zastaví ostrý běh před prvním zápisem (`stop_reason: unmapped_stage`). Fáze nebo vlastník, který se objeví až u záznamu, ostrý běh zastaví a zapsané stránky zůstanou (`unmapped_stage`, `unmapped_owner`). Zkušební běh je jen hlásí jako problémy.

## Převod záznamů

| HubSpot | CRM | Pravidla |
|---|---|---|
| companies | firma | název povinný do 200 znaků, IČO z vlastnosti `ico_property` jen ve tvaru osmi číslic |
| contacts | kontakt | příjmení povinné do 100 znaků, e-mail malými písmeny, telefon (`phone`, jinak `mobilephone`) na E.164 s předvolbou `default_phone_prefix` (výchozí +420). Neplatný e-mail nebo telefon se vynechá s varováním. Firma podle první převedené vazby, primární vazba má přednost. |
| leads | lead | stav podle mapování fáze leadu, diskvalifikace s kódem důvodu z mapování. Jméno, e-mail a telefon z převedeného kontaktu leadu, název firmy z převedené firmy. Zdroj leadu `import`, lhůta první reakce od okamžiku převodu (ADR-105). |
| deals | obchod | jen otevřené (fáze zdroje není uzavřená). Fáze podle mapování, pravděpodobnost a kategorie forecastu z fáze CRM a záznam historie s příčinou `import`. Měna z `deal_currency_code`, jinak hlavní měna účtu, jen CZK nebo EUR. Částka zaokrouhlená na haléře, prázdná je nula. Obchod bez převedené firmy se nepřevede. |
| calls, emails, meetings, notes | aktivita | druh call, email, meeting, note. Předmět do 300 znaků, úryvek těla bez HTML do 1000 znaků, plné tělo se neukládá (ADR-27). Délka hovoru z `hs_call_duration`, schůzky z času začátku a konce. Jen od `activities_since`. |
| tasks | úkol | jen otevřené (stav jiný než COMPLETED), termín z `hs_timestamp`, navázaný obchod, jinak firma, jinak lead |

Vlastník záznamu je mapovaný uživatel CRM, jinak `default_owner_id` běhu. Cílový uživatel musí být známý a aktivní (ADR-138), proto se pilotní uživatelé musí před ostrým během aspoň jednou přihlásit. Záznam navázaný na kontakt nebo lead zamčený žádostí o výmaz nebo anonymizovaný se nepřevede a započte se jako `locked`.

## Zapnutí zdroje v prostředí

1. **Aplikace v HubSpotu** (správce účtu zákazníka). Od 26. 10. 2026 nejde založit starší soukromou aplikaci (legacy private app), existující dál fungují. Novou aplikaci založit na vývojářské platformě HubSpotu s distribucí `private` a autentizací `static` (token aplikace pro jeden účet). Scope jen pro čtení: firmy, kontakty, obchody, vlastníci, leady a aktivity (hovory, e-maily, schůzky, poznámky, úkoly). Přesné názvy scope pro leady a aktivity je potřeba ověřit při zakládání aplikace, viz neověřené údaje níže.
2. **Token do správce klíčů** pod klíčem `crm/import-hubspot`, vlastnost `token` (ADR-30). Nikdy do gitu ani do tiketu.
3. **Komponenta v overlay.** Do `kustomization.yaml` prostředí přidat `components: [../../components/import-hubspot]`. Komponenta přidá ExternalSecret `crm-api-import-hubspot`, nastaví `IMPORT_SOURCES=hubspot` a předá token podu jako `IMPORT_HUBSPOT_TOKEN`. Zapnutý zdroj bez tokenu zastaví start API, chyba je tedy vidět hned při nasazení.
4. **Egress.** Pod potřebuje odchozí HTTPS na `api.hubapi.com`. NetworkPolicy cíl podle jména povolit neumí. Egress allowlist podle FQDN je otevřený bod provozu (zadání 0.6, D4), do jeho vyřešení musí provoz propustit cíl ručně.
5. Pro účet s daty v EU lze nastavit `IMPORT_HUBSPOT_BASE_URL`, výchozí je `https://api.hubapi.com`.

## Postup převodu

1. Ověřit, že se pilotní uživatelé přihlásili a mají role (seznam `GET /v1/users`).
2. Přečíst katalog a uložit mapování. Každé otevřené fázi obchodu a každé fázi leadu přiřadit cíl, vlastníkům uživatele. Uzavřené fáze obchodů se nemapují, uzavřené obchody se nepřevádějí.
3. Spustit zkušební běh a počkat na stav `completed` (`GET /v1/import/runs/{id}`). Projít problémy (`GET /v1/import/runs/{id}/issues`) a počty. Problémy jsou klíče textů, UI je přeloží. Opravit data ve zdroji nebo mapování a zkušební běh zopakovat.
4. Spustit ostrý běh s `dry_run_id` dokončeného zkušebního běhu. Po dokončení zkontrolovat počty proti zkušebnímu běhu a frontu deduplikace.
5. Běh zastavený kvůli limitu zdroje nebo nemapované položce spustit znovu přes nový zkušební a ostrý běh. Zapsané záznamy se jen započtou.

Zrušení běhu: `POST /v1/import/runs/{id}/cancel` s If-Match. Okamžité zastavení všech běhů bez nasazení: vypnout modul `import` přes `/v1/settings/features/module.import` (ADR-137). Pracovník pak neběží a běh čeká ve stavu `running`, po zapnutí pokračuje. Modul `import` závisí na modulech aktivit a úkolů, ty proto nejde vypnout, dokud je import zapnutý (ADR-155).

## Chyby běhu

| Stav a kód | Význam | Co dělat |
|---|---|---|
| `stopped`, `unmapped_stage` | otevřená fáze zdroje bez mapování | doplnit mapování, nový zkušební a ostrý běh |
| `stopped`, `unmapped_owner` | vlastník zdroje bez mapování a běh bez výchozího vlastníka | doplnit mapování vlastníků nebo `default_owner_id` |
| `stopped`, `source_daily_limit` | vyčerpaný denní limit API účtu HubSpot, obnoví se o půlnoci v pásmu účtu | spustit znovu další den |
| `failed`, `source_unauthorized` | token odmítnut | zkontrolovat token ve správci klíčů a jeho rotaci |
| `failed`, `source_forbidden` | aplikaci chybí scope | doplnit scope aplikace v HubSpotu |
| `failed`, `source_unavailable` nebo `source_timeout` | zdroj pětkrát po sobě nedostupný | zkontrolovat egress a stav HubSpotu, spustit znovu |
| `failed`, `source_account_changed` | token ostrého běhu patří jinému portálu než zkušební běh | spustit zkušební běh s aktuálním tokenem |
| `failed`, `internal` | neočekávaná chyba pětkrát po sobě, detail v logu podu bez osobních údajů | předat vývoji |

Adaptér nechává v každém okně limitu `IMPORT_RATE_RESERVE` volání (výchozí 10) jiným integracím zákazníka podle hlaviček `X-HubSpot-RateLimit-Remaining` a `X-HubSpot-RateLimit-Interval-Milliseconds`. Při odpovědi 429 s krátkodobým limitem počká interval a zopakuje, chyby 5xx opakuje s odstupem 1, 2 a 4 s.

## Rotace tokenu

HubSpot doporučuje rotaci zhruba po šesti měsících. V nastavení aplikace zvolit rotaci s pozdějším zneplatněním (starý token platí ještě 7 dní), nový token uložit do `crm/import-hubspot`. External Secrets ho načte do hodiny, pod ho převezme při dalším startu, proto po načtení tajemství restartovat nasazení `crm-api`. Kompromitovaný token rotovat s okamžitým zneplatněním.

## Ověřené a neověřené údaje o API HubSpotu

Ověřeno v dokumentaci developers.hubspot.com k 20. 12. 2026:

- token aplikace v hlavičce `Authorization: Bearer`, starší soukromé aplikace nejde od 26. 10. 2026 zakládat, náhradou je aplikace se statickým tokenem a distribucí private na nové vývojářské platformě,
- verze API podle data, cesty `/crm/objects/2026-09/{objekt}`, `/crm/pipelines/2026-09/{objekt}`, `/crm/owners/2026-09`, `/account-info/2026-09/details`, starší cesty `/crm/v3` přestanou být podporované v září 2027,
- seznam objektů s parametry `limit`, `after`, `properties`, `associations` a `archived`, odpověď `results` a `paging.next.after`, výchozí vlastnosti firem, kontaktů a obchodů (`name`, `firstname`, `lastname`, `email`, `dealname`, `amount`, `closedate`, `pipeline`, `dealstage`),
- pipeline bez stránkování s fázemi a `metadata`, u fází obchodů `probability` a `isClosed` jako řetězce,
- vlastníci se stránkováním a parametrem `archived`, scope `crm.objects.owners.read`,
- údaje účtu s `portalId` a `companyCurrency`,
- vlastnosti aktivit: `hs_timestamp` v ms nebo ISO 8601, `hs_call_title`, `hs_call_body`, `hs_call_duration` v ms, `hs_email_subject`, `hs_email_text`, `hs_meeting_title`, `hs_meeting_body`, `hs_meeting_start_time`, `hs_meeting_end_time`, `hs_note_body`, `hs_task_subject`, `hs_task_status` (COMPLETED, NOT_STARTED), `hs_timestamp` úkolu jako termín, `hubspot_owner_id`,
- limity soukromých aplikací 100 volání za 10 s a 250 000 denně (Free a Starter), 190 za 10 s a 625 000 nebo 1 000 000 denně (Professional a Enterprise), hlavičky `X-HubSpot-RateLimit-*`, odpověď 429 s `policyName` (DAILY), chybovost do 5 % denních volání, 5xx se má řešit jako 429,
- chybová odpověď s `category`, `correlationId` a `message`,
- lead musí být navázaný na kontakt, vlastnosti `hs_lead_name`, `hs_lead_type`, `hs_lead_label`.

Neověřeno, adaptér počítá s obvyklým chováním a ověří se s testovacím účtem:

- maximální `limit` seznamu objektů, dokumentace ho neuvádí, adaptér používá 100,
- názvy scope pro leady a aktivity,
- vlastnosti leadu `hs_pipeline`, `hs_pipeline_stage` a `hubspot_owner_id`, dokumentace leadů je neuvádí,
- vlastnosti `deal_currency_code` obchodu, `phone` a `mobilephone` kontaktu a `hubspot_owner_id` u firem, kontaktů a obchodů,
- typ vazby pro primární firmu kontaktu (adaptér dává přednost vazbě bez přípony `unlabeled`) a stránkování vazeb uvnitř záznamu s velkým počtem vazeb,
- hlavička `Retry-After` u 429, dokumentace ji neuvádí a adaptér čeká podle `X-HubSpot-RateLimit-Interval-Milliseconds`,
- limity a hlavičky aplikací se statickým tokenem na nové vývojářské platformě,
- samostatný hostitel API pro účty s daty v EU,
- dostupnost objektu leadů bez placené edice Sales Hub a odpověď katalogu, když ho účet nemá. Dnes selhání čtení pipeline leadů ukončí čtení katalogu chybou.
