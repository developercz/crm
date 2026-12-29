# Import dat z HubSpotu a Salesforce

Provozní postup převodu dat z HubSpotu a Salesforce do CRM modulem import. Řídí se ADR-143, ADR-146, ADR-147, ADR-160, ADR-30, ADR-137 a ADR-138. Admin pracuje v Nastavení, sekce Import dat (C10, `docs/ux/obrazovky.md` 2.16), nebo přes API `/v1/import`, obojí s oprávněním `crm:settings:admin`. Dokument je pro provoz a vývoj, ne pro uživatele.

## Jak to funguje

- **Zdroj a přihlašovací údaje.** Adaptér HubSpot čte API jen pro čtení tokenem aplikace účtu HubSpot v hlavičce `Authorization: Bearer`. Adaptér Salesforce se přihlašuje tokem OAuth 2.0 JWT bearer: podepíše tvrzení soukromým klíčem k certifikátu nahranému v aplikaci pro externí klienty a dostane přístupový token za integračního uživatele jen pro čtení. Údaje přichází ze správce klíčů přes ExternalSecret, v databázi, logu ani odpovědi API nejsou.
- **Mapování.** Admin si přečte katalog zdroje (`GET /v1/import/sources/{source}/catalog`, pipeline, fáze, stavy leadů a vlastníci načtení živě, nic se neukládá) a uloží mapování (`PUT /v1/import/sources/{source}/mapping`): otevřené fáze obchodů na otevřené fáze CRM, stavy leadů ve zdroji na stavy leadu, vlastníky na uživatele CRM a pole firmy s IČO. Fáze s branou je povolená, obchod v ní vznikne s auditem a brány platí od dalšího přechodu (ADR-147).
- **Zkušební běh** (`POST /v1/import/runs` s `mode: dry_run`) dělá stejné zápisy jako ostrý, ale každou stránku vrátí zpět. Zůstanou počty po druzích záznamů a problémy jen s klíčem textu, polem a id ve zdroji. Výchozí rozsah je ADR-146: firmy, kontakty, leady, otevřené obchody, aktivity za posledních 24 měsíců a otevřené úkoly, bez příloh. Rozsah lze zúžit v `scope`. U Salesforce má rozsah rezervu `min_remaining_api_requests` (výchozí 5000), u HubSpotu ji API odmítne s 422.
- **Ostrý běh** (`mode: live`, `dry_run_id`) se spouští jen z dokončeného zkušebního běhu, převezme jeho rozsah, výchozího vlastníka, předvolbu a rezervu a vyžaduje stejnou verzi mapování. Ze zkušebního běhu jde spustit jen jeden ostrý běh (ADR-160). Další vrátí 409, souběh dvou požadavků odmítne jedinečný index `import.runs_one_live_per_dry`. Nepočítá se jen ostrý běh zrušený dřív, než ho pracovník převzal (`cancelled` bez `started_at`), protože nic nezapsal. Zastavený, selhaný nebo za běhu zrušený ostrý běh mohl zapsat data, proto se pokračuje novým zkušebním během, který ukáže aktuální stav. Zkušební běh nese `live_run_id` a UI místo tlačítka odkáže na ostrý běh. Najednou čeká nebo běží jen jeden běh. Na konci ostrý běh publikuje jedinou událost `import.run_completed`, události jednotlivých záznamů ne.
- **Pracovník.** Úloha `import.runner` běží v procesu API pod lease v `platform.job_leases`, takže běh zpracovává jen jeden pod. Každá stránka zdroje (HubSpot 100 záznamů, Salesforce část výsledků po 500 záznamech) je krátká transakce s kurzorem. Průchod trvá nejvýš `IMPORT_TIME_BUDGET_SECONDS` (20 s) a při ukončení podu se přeruší. Po pádu podu převezme běh jiný pod po vypršení lease od uloženého kurzoru.
- **Bez zdvojení.** Každý převedený záznam nese původ `origin` (systém `hubspot:<id portálu>` nebo `salesforce:<18znakové id organizace>`, objekt a id). Opakovaný běh existující záznam nemění ani znovu neověřuje, jen ho započte jako `existing`. Původ zůstává i po sloučení a výmazu, takže import vymazanou osobu znovu nezaloží.
- **Deduplikace.** Nová firma, kontakt a lead jdou hned do detekce shod jako záznamy z API (ADR-68). Firma s IČO, které už má aktivní firma v CRM, vznikne bez IČO a shoda s držitelem IČO jde do fronty deduplikace.
- **Zastavení.** Nemapovaná otevřená fáze v katalogu zastaví ostrý běh před prvním zápisem (`stop_reason: unmapped_stage`). Fáze nebo vlastník, který se objeví až u záznamu, ostrý běh zastaví a zapsané stránky zůstanou (`unmapped_stage`, `unmapped_owner`). Otevřený obchod Salesforce ve fázi, kterou katalog uvádí jako uzavřenou nebo vyhranou, ostrý běh zastaví (`stage_inconsistent`), protože cílová fáze CRM je vždy otevřená. Zkušební běh to vše jen hlásí jako problémy.
- **Položky obchodů** se z žádného zdroje nepřevádějí. Čekají na adaptér ERP (C4) a tabulku mapování produktů zdroje na produkty ERP (zadání C7.5). Obchod si ponechá částku ze zdroje.

## Převod záznamů z HubSpotu

| HubSpot | CRM | Pravidla |
|---|---|---|
| companies | firma | název povinný do 200 znaků, IČO z vlastnosti `ico_property` jen ve tvaru osmi číslic |
| contacts mimo fázi lead | kontakt | příjmení povinné do 100 znaků, e-mail malými písmeny, telefon (`phone`, jinak `mobilephone`) na E.164 s předvolbou `default_phone_prefix` (výchozí +420). Neplatný e-mail nebo telefon se vynechá s varováním. Firma podle první převedené vazby, primární vazba má přednost. |
| contacts ve fázi životního cyklu `lead` | lead | ADR-160: kontakt s `lifecyclestage` = `lead` se převede jako lead, kontakt CRM z něj nevznikne. Stav podle mapování stavu `hs_lead_status` (kontakt bez stavu má v katalogu stav `_none` s prázdným popiskem, UI ho ukáže jako Bez stavu), diskvalifikace s kódem důvodu z mapování. Jméno, e-mail a telefon z kontaktu, název firmy z vlastnosti `company`, jinak z převedené firmy. Původ v objektu `contacts`. Zdroj leadu `import`, lhůta první reakce od okamžiku převodu (ADR-105). Objekt Leads HubSpotu se nepoužívá. |
| deals | obchod | jen otevřené (fáze zdroje není uzavřená). Fáze podle mapování, pravděpodobnost a kategorie forecastu z fáze CRM a záznam historie s příčinou `import`. Měna z `deal_currency_code`, jinak hlavní měna účtu, jen CZK nebo EUR. Částka zaokrouhlená na haléře, prázdná je nula. Obchod bez převedené firmy se nepřevede. |
| calls, emails, meetings, notes | aktivita | druh call, email, meeting, note. Předmět do 300 znaků, úryvek těla bez HTML do 1000 znaků, plné tělo se neukládá (ADR-27). Délka hovoru z `hs_call_duration`, schůzky z času začátku a konce. Jen od `activities_since`. Vazba na kontakt ve fázi lead vede na lead. |
| tasks | úkol | jen otevřené (stav jiný než COMPLETED), termín z `hs_timestamp`, navázaný obchod, jinak firma, jinak lead |

Jazyk komunikace kontaktu a leadu (`preferred_locale`, ADR-253) se čte ze standardní vlastnosti `hs_language` (Preferred language) s interními hodnotami jako `cs`, `en-us` nebo `pt-br`, pokud mapování neurčí jinou vlastnost nebo null. Hodnota se převede na kód BCP 47 (`en-us` na `en-US`), jiný tvar (například `zh-hant`) se vynechá s varováním `jazyk_nejde_prevest`, mapa hodnot v mapování převede i popisky.

Kontakty i leady čtou stejný seznam kontaktů a dělí ho podle fáze životního cyklu v okamžiku čtení. Seznam kontaktů filtrovat neumí a vyhledávání má nižší limity a strop počtu výsledků, proto se seznam čte dvakrát. Kontakt, který mezi dvěma ostrými běhy přejde z fáze lead do jiné fáze (nebo obráceně), založí další běh i jako kontakt (nebo lead) a osoba bude v CRM dvakrát. Pokud k tomu dojde, řeší se to v CRM konverzí nebo vazbou záznamů, ne importem.

## Převod záznamů ze Salesforce

| Salesforce | CRM | Pravidla |
|---|---|---|
| Account | firma | jako u HubSpotu, IČO z vlastního pole firmy v `ico_property` (například `ICO__c`). Pole musí existovat a být integračnímu uživateli viditelné, jinak běh skončí `source_query_rejected`. Osobní firmy (Person Accounts) se bez rozhodnutí vlastníka nepřevádějí (`IsPersonAccount = false`, jen pokud organizace pole má). |
| Contact | kontakt | `FirstName`, `LastName`, `Email`, `Phone`, jinak `MobilePhone`, firma podle `AccountId`. Kontakty osobních firem se nepřevádějí. |
| Lead neprevedený | lead | stav podle mapování `Status` (stavy `LeadStatus` bez převedených), osoba z `FirstName`, `LastName`, `Email`, `Phone` nebo `MobilePhone`, název firmy z `Company`. Vlastníkem může být fronta, mapuje se jako vlastník. |
| Lead převedený (`IsConverted`) | odkaz | nepřevádí se jako lead (ADR-143). Do `import.lead_conversions` se zapíše odkaz z id leadu na `ConvertedContactId`, `ConvertedAccountId` a `ConvertedOpportunityId`, lead se započte jako mimo rozsah. Aktivity a úkoly s `WhoId` převedeného leadu se přes odkaz navážou na převedený kontakt, jeho firmu a obchod. Odkaz zapisuje i zkušební běh. |
| Opportunity | obchod | jen `IsClosed = false`, fáze podle mapování `StageName` (id fáze je `ApiName` z `OpportunityStage`), `Amount`, `CloseDate`, firma podle `AccountId`. Měna z `CurrencyIsoCode` jen v organizaci s více měnami, jinak `DefaultCurrencyIsoCode` organizace, jen CZK nebo EUR. Hlavní kontakt obchodu se nepřevádí (`OpportunityContactRole` je vazba potomka, kterou Bulk API 2.0 nečte). Kontrola souladu `IsClosed` a `IsWon` záznamu s fází v katalogu. |
| Task uzavřený | aktivita | druh podle `TaskSubtype`: Call na hovor, Email a ListEmail na e-mail, ostatní poznámka. Čas z `ActivityDate`, bez něj z `CreatedDate`, jako u pravidla archivace. `Subject`, úryvek `Description` do 1000 znaků (ADR-27), délka hovoru `CallDurationInSeconds`. Čte se přes `queryAll` kvůli archivaci aktivit starších než rok, smazané se vynechají. |
| Event | aktivita schůzka | čas `StartDateTime`, délka `DurationInMinutes`, jinak konec minus začátek. Kopie pro pozvané (`IsChild`) a hlavní záznam opakované řady (`IsRecurrence`) se vynechají. Přes `queryAll`. |
| Task otevřený | úkol | `Subject`, termín `ActivityDate` jako půlnoc UTC, úkol bez termínu se nepřevede s problémem `chybi_cas`. Hlavní záznam opakované řady se vynechá. |

Jazyk komunikace: Contact ani Lead nemá standardní pole jazyka (objektová reference Contact, ověřeno 29. 12. 2026). Výchozí mapování jazyk nepřevádí, admin v mapování zdroje uvede vlastní pole organizace pro kontakty a leady (například `Language__c`) a u číselníku s popisky mapu hodnot na kód jazyka. Pole musí existovat a být integračnímu uživateli viditelné, jinak běh skončí `source_query_rejected` (ADR-253).

`WhoId` (kontakt nebo lead) a `WhatId` (firma, obchod a další objekty) jsou polymorfní vazby. Adaptér id vloží ke všem druhům, které vazba může znamenat, a modul import cíl najde podle uloženého původu s objektem, ne podle předpony id. Patnáctiznaková id adaptér převede na osmnáctiznaková s kontrolní příponou. Vazby na objekty, které import nepřevádí (například Case nebo Campaign), se ignorují a aktivita bez jiné vazby se nepřevede s problémem.

Vlastník záznamu je mapovaný uživatel CRM, jinak `default_owner_id` běhu. Cílový uživatel musí být známý a aktivní (ADR-138), proto se pilotní uživatelé musí před ostrým během aspoň jednou přihlásit. Záznam navázaný na kontakt nebo lead zamčený žádostí o výmaz nebo anonymizovaný se nepřevede a započte se jako `locked`. Výmaz kontaktu nebo leadu smaže i odkazy převedených leadů s jeho id ve zdroji. Další běh odkaz ze zdroje obnoví a vede na anonymizovaný kontakt, takže aktivita se nepřevede.

## Zapnutí zdroje v prostředí

Zdroj zapíná komponenta zdroje v overlay proměnnou `IMPORT_<ZDROJ>_ENABLED=true`, takže oba zdroje jdou zapnout najednou. Starou proměnnou `IMPORT_SOURCES` API odmítne při startu. Zapnutý zdroj bez tajemství zastaví start API, chyba je tedy vidět hned při nasazení.

### HubSpot

1. **Aplikace v HubSpotu** (správce účtu zákazníka). Od 26. 10. 2026 nejde založit starší soukromou aplikaci (legacy private app), existující dál fungují. Novou aplikaci založit na vývojářské platformě HubSpotu s distribucí `private` a autentizací `static` (token aplikace pro jeden účet). Scope jen pro čtení: firmy, kontakty, obchody, vlastníci a aktivity (hovory, e-maily, schůzky, poznámky, úkoly). Scope pro objekt Leads není potřeba (ADR-160). Přesné názvy scope pro aktivity je potřeba ověřit při zakládání aplikace, viz neověřené údaje níže.
2. **Token do správce klíčů** pod klíčem `crm/import-hubspot`, vlastnost `token` (ADR-30). Nikdy do gitu ani do tiketu.
3. **Komponenta v overlay.** Do `kustomization.yaml` prostředí přidat `components: [../../components/import-hubspot]`. Komponenta přidá ExternalSecret `crm-api-import-hubspot`, nastaví `IMPORT_HUBSPOT_ENABLED=true` a předá token podu jako `IMPORT_HUBSPOT_TOKEN`.
4. **Egress.** Pod potřebuje odchozí HTTPS na `api.hubapi.com`. NetworkPolicy cíl podle jména povolit neumí. Egress allowlist podle FQDN je otevřený bod provozu (zadání 0.6, D4), do jeho vyřešení musí provoz propustit cíl ručně.
5. Pro účet s daty v EU lze nastavit `IMPORT_HUBSPOT_BASE_URL`, výchozí je `https://api.hubapi.com`.

### Salesforce

1. **Integrační uživatel** (správce organizace zákazníka). Licence Salesforce Integration s profilem Minimum Access - API Only Integrations, oprávnění jen pro čtení přes sady oprávnění: čtení Account, Contact, Lead, Opportunity, Task, Event, User, Group a pole IČO, View Setup and Configuration kvůli prostředku limitů `/limits`. Bez View Setup and Configuration běh skončí `source_forbidden` hned při kontrole rezervy. Pro čtení archivovaných a převedených záznamů je potřeba ověřit s účtem, zda stačí čtení objektů, viz neověřené údaje.
2. **Aplikace pro externí klienty** (External Client App). Od Spring '26 je zakládání propojených aplikací (connected apps) omezené a povolí ho jen podpora Salesforce, existující propojené aplikace fungují dál. Aplikaci založit v Setup, External Client Apps, se zapnutým OAuth, scope `api`, zapnutým tokem JWT bearer a nahraným certifikátem X.509 (do 4 KB), politika Permitted Users „Admin approved users are pre-authorized“ a přiřazení integračnímu uživateli přes profil nebo sadu oprávnění. Klíčový pár vytvoří provoz, do Salesforce jde jen certifikát.
3. **Údaje do správce klíčů** pod klíčem `crm/import-salesforce`: `client_id` (consumer key aplikace), `username` (uživatelské jméno integračního uživatele) a `private_key` (soukromý klíč RSA v PEM). Nikdy do gitu ani do tiketu.
4. **Komponenta a adresa v overlay.** Do `kustomization.yaml` prostředí přidat `components: [../../components/import-salesforce]` a do `configMapGenerator` `crm-api` s `behavior: merge` literály `IMPORT_SALESFORCE_LOGIN_URL=https://<my-domain>.my.salesforce.com` a pro sandbox `IMPORT_SALESFORCE_AUDIENCE=https://test.salesforce.com` (výchozí `https://login.salesforce.com`). Komponenta přidá ExternalSecret `crm-api-import-salesforce` a nastaví `IMPORT_SALESFORCE_ENABLED=true`. Verzi API připíná kód (68.0, Winter '27), změnit ji jde přes `IMPORT_SALESFORCE_API_VERSION`.
5. **Egress.** Pod potřebuje odchozí HTTPS na hostitele My Domain organizace (přihlášení, REST i Bulk API 2.0 jdou na adresu `instance_url` z odpovědi tokenu, obvykle stejný hostitel). Platí totéž co u HubSpotu.

## Postup převodu

1. Ověřit, že se pilotní uživatelé přihlásili a mají role (seznam `GET /v1/users`).
2. Přečíst katalog a uložit mapování. Každé otevřené fázi obchodu a každému stavu leadu (u HubSpotu i stavu Bez stavu) přiřadit cíl, vlastníkům (u Salesforce i frontám) uživatele. Uzavřené fáze obchodů se nemapují, uzavřené obchody se nepřevádějí.
3. Volitelně namapovat vlastnosti zdroje na vlastní pole (oddíl Vlastní pole na obrazovce zdroje, `custom_fields` v mapování, ADR-204). Katalog zdroje nabízí vlastnosti objektů, u číselníku jde hodnotám zdroje přiřadit kód volby, bez přiřazení platí volba se stejným kódem. Cílové pole musí být aktivní a mít nejvýš jeden zdroj. U HubSpotu mají leady vlastnosti kontaktů.
4. Spustit zkušební běh a počkat na stav `completed` (`GET /v1/import/runs/{id}`). Projít problémy (`GET /v1/import/runs/{id}/issues`) a počty. Problémy jsou klíče textů, UI je přeloží. Opravit data ve zdroji nebo mapování a zkušební běh zopakovat. Varování u pole `custom.<klíč>` znamená hodnotu, kterou vlastní pole nepřijme, záznam se převede bez ní. Přehled `rule_violations` ukáže, kolik převáděných záznamů by porušilo aktivní validační pravidla. Import pravidla nevynucuje, uplatní se až při další úpravě záznamu (ADR-201). Obchody firem, které zkušební běh teprve plánuje, přehled nepočítá, proto je počet dolní odhad.
5. Spustit ostrý běh s `dry_run_id` dokončeného zkušebního běhu. Po dokončení zkontrolovat počty proti zkušebnímu běhu a frontu deduplikace. Z jednoho zkušebního běhu jde jen jeden ostrý běh.
6. Běh zastavený kvůli limitu nebo rezervě zdroje nebo nemapované položce spustit znovu přes nový zkušební a ostrý běh. Zapsané záznamy se jen započtou.

Zrušení běhu: `POST /v1/import/runs/{id}/cancel` s If-Match. Okamžité zastavení všech běhů bez nasazení: vypnout modul `import` přes `/v1/settings/features/module.import` (ADR-137). Pracovník pak neběží a běh čeká ve stavu `running`, po zapnutí pokračuje. U Salesforce může čekání trvat déle než sedm dní jen za cenu `source_job_expired`, protože Salesforce smaže úlohu a její výsledky sedm dní po dokončení. Modul `import` závisí na modulech aktivit a úkolů, ty proto nejde vypnout, dokud je import zapnutý (ADR-155).

## Chyby běhu

| Stav a kód | Význam | Co dělat |
|---|---|---|
| `stopped`, `unmapped_stage` | otevřená fáze nebo stav leadu zdroje bez mapování | doplnit mapování, nový zkušební a ostrý běh |
| `stopped`, `unmapped_owner` | vlastník zdroje bez mapování a běh bez výchozího vlastníka | doplnit mapování vlastníků nebo `default_owner_id` |
| `stopped`, `stage_inconsistent` | otevřený obchod Salesforce ve fázi, kterou katalog uvádí jako uzavřenou nebo vyhranou | opravit fázi nebo data v Salesforce, nový zkušební běh |
| `stopped`, `source_daily_limit` | vyčerpaný denní limit API zdroje (HubSpot obnoví o půlnoci v pásmu účtu, Salesforce počítá klouzavých 24 hodin) | spustit znovu později |
| `stopped`, `source_api_reserve` | zbývající volání API organizace Salesforce klesla pod rezervu běhu | spustit znovu později nebo s menší rezervou po dohodě se zákazníkem |
| `failed`, `source_unauthorized` | token nebo tvrzení JWT odmítnuto (neplatný klíč, certifikát, id klienta, uživatel nebo chybějící přiřazení aplikace) | zkontrolovat údaje ve správci klíčů a aplikaci ve zdroji |
| `failed`, `source_forbidden` | aplikaci nebo integračnímu uživateli chybí oprávnění | doplnit scope v HubSpotu nebo sady oprávnění v Salesforce |
| `failed`, `source_query_rejected` | Salesforce odmítl dotaz, nejčastěji pole IČO neexistuje nebo ho uživatel nevidí | opravit `ico_property` v mapování nebo oprávnění k poli |
| `failed`, `source_job_failed` | úloha Bulk API 2.0 selhala nebo byla přerušena | spustit znovu, při opakování zkontrolovat úlohu v Setup, Bulk Data Load Jobs |
| `failed`, `source_job_expired` | úloha Bulk API 2.0 už ve zdroji neexistuje (smazána po sedmi dnech) | nový zkušební a ostrý běh |
| `failed`, `source_unavailable` nebo `source_timeout` | zdroj pětkrát po sobě nedostupný | zkontrolovat egress a stav zdroje, spustit znovu |
| `failed`, `source_bad_response` | odpověď zdroje neodpovídá dokumentaci | předat vývoji |
| `failed`, `source_account_changed` | údaje ostrého běhu patří jinému účtu nebo organizaci než zkušební běh | spustit zkušební běh s aktuálními údaji |
| varování `api.import.hodnota_nejde_prevest` u `custom.<klíč>` | hodnotu zdroje nejde převést na typ pole (číslo, den, okamžik, ano a ne) | opravit hodnoty ve zdroji nebo mapovat jinou vlastnost |
| varování `api.import.hodnota_neni_v_ciselniku` | hodnota zdroje nemá volbu se stejným kódem ani mapování hodnot | doplnit mapu hodnot nebo volbu číselníku |
| varování `api.import.zaznam_odkazu_nenalezen` | odkaz na záznam zdroje, který import nepřevedl nebo je zamčený či anonymizovaný | převést odkazovaný záznam dřív nebo hodnotu nechat prázdnou |
| varování `api.import.hodnota_pole_neprevedena` | pole hodnotu nepřijme (neaktivní volba, archivované pole, nepovolená měna, délka nad strop) | upravit pole, politiku nebo mapování |
| `failed`, `source_query_rejected` u vlastností | Salesforce nezná vlastnost z mapování vlastních polí nebo ji integrační uživatel nevidí | opravit mapování nebo oprávnění k poli |
| `failed`, `internal` | neočekávaná chyba pětkrát po sobě, detail v logu podu bez osobních údajů | předat vývoji |

Oba adaptéry volají zdroj jen přes bránu odchozích volání v poolu bulk (ADR-163, `docs/provoz/kvoty.md`). Brána sdílí čekání po 429 mezi pody a čeká jen v rozpočtu průchodu pracovníka (`IMPORT_TIME_BUDGET_SECONDS`). Když rozpočet nestačí nebo je nedostupný Redis kvót, průchod skončí bez chyby a další pokračuje od uloženého kurzoru, běh se tím nezastaví ani nezapočítá neúspěch. Katalog zdroje na obrazovce mapování čte API v poolu realtime a při limitu zdroje delším než 2 s vrátí 503 `upstream-throttled`. Denní spotřeba volání je v metrice `crm_outbound_daily_usage{system}`.

HubSpot: brána nechává v každém okně limitu podíl `outbound_partner_reserve_percent` (politika, výchozí 10 %) jiným integracím zákazníka podle hlaviček `X-HubSpot-RateLimit-Remaining`, `X-HubSpot-RateLimit-Max` a `X-HubSpot-RateLimit-Interval-Milliseconds`. Proměnná `IMPORT_RATE_RESERVE` zanikla a její nastavení zastaví start API. Při odpovědi 429 s krátkodobým limitem brána počká délku okna a adaptér zopakuje, chyby 5xx opakuje s odstupem 1, 2 a 4 s.

Salesforce: rezervu pro jiné integrace u klouzavého denního limitu brána neuplatňuje, rozhoduje rezerva běhu `min_remaining_api_requests` (ADR-160). Před založením každé úlohy dotazu adaptér přečte `DailyApiRequests` z prostředku limitů a mezi částmi výsledků sleduje hlavičku `Sforce-Limit-Info` (`api-usage=použito/limit`). Pod rezervou `min_remaining_api_requests` běh zastaví. Odpověď 403 s `REQUEST_LIMIT_EXCEEDED` znamená vyčerpaný limit. Chyby 5xx a 429 opakuje s odstupem 1, 2 a 4 s, prošlý přístupový token (401) jednou obnoví novým tvrzením. Na dokončení úlohy čeká v jednom čtení nejvýš 15 s s odstupem 1, 2, 4 a 5 s, nedokončená úloha zůstane v kurzoru a další průchod čeká dál. Každá úloha dotazu se počítá do denního limitu 10 000 úloh Bulk API 2.0.

## Rotace tokenu a certifikátu

HubSpot doporučuje rotaci tokenu zhruba po šesti měsících. V nastavení aplikace zvolit rotaci s pozdějším zneplatněním (starý token platí ještě 7 dní), nový token uložit do `crm/import-hubspot`. External Secrets ho načte do hodiny, pod ho převezme při dalším startu, proto po načtení tajemství restartovat nasazení `crm-api`. Kompromitovaný token rotovat s okamžitým zneplatněním.

Salesforce: nový klíčový pár a certifikát vytvořit před vypršením starého certifikátu. Aplikace pro externí klienty drží jeden certifikát, proto postup: nahrát nový certifikát do aplikace, hned uložit nový `private_key` do `crm/import-salesforce`, po načtení tajemství restartovat `crm-api`. Mezi nahráním certifikátu a restartem podu přihlášení selže a běžící běh skončí `source_unauthorized`, proto rotovat bez běžícího běhu. Kompromitovaný klíč: odebrat certifikát z aplikace nebo zablokovat integračního uživatele.

## Ověřené a neověřené údaje o API HubSpotu

Ověřeno v dokumentaci developers.hubspot.com k 20. 12. 2026:

- token aplikace v hlavičce `Authorization: Bearer`, starší soukromé aplikace nejde od 26. 10. 2026 zakládat, náhradou je aplikace se statickým tokenem a distribucí private na nové vývojářské platformě,
- verze API podle data, cesty `/crm/objects/2026-09/{objekt}`, `/crm/pipelines/2026-09/{objekt}`, `/crm/owners/2026-09`, `/account-info/2026-09/details`, starší cesty `/crm/v3` přestanou být podporované v září 2027,
- seznam objektů s parametry `limit`, `after`, `properties`, `associations` a `archived`, odpověď `results` a `paging.next.after`, výchozí vlastnosti firem, kontaktů a obchodů (`name`, `firstname`, `lastname`, `email`, `dealname`, `amount`, `closedate`, `pipeline`, `dealstage`),
- pipeline bez stránkování s fázemi a `metadata`, u fází obchodů `probability` a `isClosed` jako řetězce,
- vlastnost kontaktu přes `/crm/properties/2026-09/contacts/{název}` s možnostmi `label`, `value`, `hidden` a `displayOrder` (ověřeno 21. 12. 2026), adaptér z ní čte stavy leadu `hs_lead_status`,
- interní hodnoty fází životního cyklu kontaktu `subscriber`, `lead`, `marketingqualifiedlead`, `salesqualifiedlead`, `opportunity`, `customer`, `evangelist`, `other` nepřímo podle názvů vlastností `hs_lifecyclestage_<fáze>_date` (ověřeno 21. 12. 2026),
- vlastníci se stránkováním a parametrem `archived`, scope `crm.objects.owners.read`,
- údaje účtu s `portalId` a `companyCurrency`,
- vlastnosti aktivit: `hs_timestamp` v ms nebo ISO 8601, `hs_call_title`, `hs_call_body`, `hs_call_duration` v ms, `hs_email_subject`, `hs_email_text`, `hs_meeting_title`, `hs_meeting_body`, `hs_meeting_start_time`, `hs_meeting_end_time`, `hs_note_body`, `hs_task_subject`, `hs_task_status` (COMPLETED, NOT_STARTED), `hs_timestamp` úkolu jako termín, `hubspot_owner_id`,
- limity soukromých aplikací 100 volání za 10 s a 250 000 denně (Free a Starter), 190 za 10 s a 625 000 nebo 1 000 000 denně (Professional a Enterprise), hlavičky `X-HubSpot-RateLimit-*`, odpověď 429 s `policyName` (DAILY), chybovost do 5 % denních volání, 5xx se má řešit jako 429,
- chybová odpověď s `category`, `correlationId` a `message`,

Neověřeno, adaptér počítá s obvyklým chováním a ověří se s testovacím účtem:

- maximální `limit` seznamu objektů, dokumentace ho neuvádí, adaptér používá 100,
- názvy scope pro aktivity a čtení vlastností kontaktu (`crm.objects.contacts.read` by podle referenční stránky stačil),
- interní hodnota fáze lead u účtu s upravenými fázemi životního cyklu (vlastní fáze mají jiné interní hodnoty) a vlastnosti `lifecyclestage`, `hs_lead_status` a `company` kontaktu v seznamu objektů,
- vlastnosti `deal_currency_code` obchodu, `phone` a `mobilephone` kontaktu a `hubspot_owner_id` u firem, kontaktů a obchodů,
- typ vazby pro primární firmu kontaktu (adaptér dává přednost vazbě bez přípony `unlabeled`) a stránkování vazeb uvnitř záznamu s velkým počtem vazeb,
- hlavička `Retry-After` u 429, dokumentace ji neuvádí a adaptér čeká podle `X-HubSpot-RateLimit-Interval-Milliseconds`,
- limity a hlavičky aplikací se statickým tokenem na nové vývojářské platformě,
- samostatný hostitel API pro účty s daty v EU,

## Ověřené a neověřené údaje o API Salesforce

Ověřeno v dokumentaci developer.salesforce.com, help.salesforce.com a na blogu Salesforce k 21. 12. 2026:

- Winter '27 vydal verzi API 68.0 (Developers Blog, průvodce Winter '27). SOAP `login()` ve verzích 31.0 až 64.0 končí v Summer '27 s doporučením přejít na OAuth s aplikacemi pro externí klienty,
- zakládání propojených aplikací je od Spring '26 omezené v UI i Metadata API, znovu povolit ho jde jen žádostí na podporu, existující propojené aplikace fungují, pro nové integrace Salesforce doporučuje aplikace pro externí klienty, které podporují jen moderní toky OAuth (REST API Developer Guide, Authorization Through External Client Apps or Connected Apps, a blog Spring '26 Release Architect Highlights),
- tok JWT bearer platí i pro aplikace pro externí klienty: hlavička `{"alg":"RS256"}`, tvrzení s `iss` (id klienta), `sub` (uživatelské jméno), `aud` (`https://login.salesforce.com` nebo `https://test.salesforce.com`) a `exp` s tolerancí tří minut, certifikát X.509 do 4 KB, `POST /services/oauth2/token` s `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` a `assertion`, scope se v žádosti neuvádí a bere se z aplikace, vyžaduje předchozí schválení uživatele (Admin approved users are pre-authorized), odpověď `access_token`, `token_type`, `scope`, `instance_url`, `id` a nikdy obnovovací token (help.salesforce.com, OAuth 2.0 JWT Bearer Flow),
- tok client credentials s aplikací pro externí klienty jde jen přes My Domain, ne přes login.salesforce.com, s uživatelem Run As a bez obnovovacího tokenu (help.salesforce.com, Client Credentials Flow). Adaptér ho nepoužívá, viz body k rozhodnutí,
- licence Salesforce Integration s profilem Minimum Access - API Only Integrations, oprávnění přes sady oprávnění (Developers Blog, Salesforce Integration User a client credentials),
- Bulk API 2.0 dotaz: `POST /services/data/vXX.X/jobs/query` s `operation` (`query` nebo `queryAll`, ten vrací i smazané záznamy), `query`, `contentType` jen `CSV`, `columnDelimiter` výchozí COMMA, `lineEnding` výchozí LF, odpověď s `id` a `state`. Stavy UploadComplete, InProgress, Aborted, JobComplete, Failed. Nepodporuje GROUP BY, OFFSET, TYPEOF, agregace, vazby rodiče na potomky a složená pole, vazby potomka na rodiče ano,
- stav úlohy `GET /jobs/query/{id}` s `numberRecordsProcessed`, `retries` a `totalProcessingTime`, smazaná úloha vrací chybu `errorCode` a `message`,
- výsledky `GET /jobs/query/{id}/results` s parametry `locator` a `maxRecords`, hlavička `Sforce-Locator` s řetězcem `null` na konci a `Sforce-NumberOfRecords`, `Accept: text/csv`, CSV s hlavičkou sloupců v pořadí dotazu (od verze 50.0), lokátor je stálý, dokud úloha existuje,
- limity Bulk API 2.0: 10 000 úloh dotazu za 24 hodin (`DailyBulkV2QueryJobs`), výsledky do 7 dnů od dokončení, úlohy v konečném stavu starší než 7 dnů se mažou, 1 TB výsledků za 24 hodin, automatické opakování do 15 pokusů (Salesforce Developer Limits and Allocations Quick Reference),
- prostředek limitů `/services/data/vXX.X/limits/` s `DailyApiRequests` a `DailyBulkV2QueryJobs` vyžaduje View Setup and Configuration, hlavička `Sforce-Limit-Info: api-usage=použito/limit` u odpovědí REST API, vyčerpaný limit 403 s `REQUEST_LIMIT_EXCEEDED`, denní limit zahrnuje volání REST, SOAP, Bulk a Connect API (Developers Blog, API Limits and Monitoring),
- archivované aktivity: události s `ActivityDateTime` nebo `ActivityDate` starší než 365 dní, uzavřené úkoly s `ActivityDate` starší než 365 dní a uzavřené úkoly bez `ActivityDate` vytvořené před 365 dny, v API jen přes `queryAll` (SOAP API Developer Guide, Archived Activities),
- `OpportunityStage` s `ApiName`, `MasterLabel`, `IsActive`, `IsClosed`, `IsWon`, `DefaultProbability`, `SortOrder`, `LeadStatus` s `IsConverted` a stavy hodnot pole `Status`, `Lead` s `ConvertedAccountId`, `ConvertedContactId`, `ConvertedOpportunityId`, `IsConverted`, `Company` a `LastName` povinné, převedené leady jdou číst, `Task.WhoId` na Contact nebo Lead a `WhatId` na Account, Opportunity a další objekty, `IsRecurrence` u hlavního záznamu opakované řady (Object Reference).

Neověřeno, adaptér počítá s obvyklým chováním a ověří se se sandboxem zákazníka:

- že `Opportunity.StageName` obsahuje `ApiName` fáze, ne `MasterLabel` (dokumentace to výslovně neuvádí, u přeložených nebo přejmenovaných fází se mohou lišit),
- zda se volání Bulk API 2.0 (založení, stav, části výsledků) počítají do `DailyApiRequests` po jednom a zda je u nich hlavička `Sforce-Limit-Info`,
- tvar hodnot v CSV Bulk API 2.0: prázdná hodnota pro null, `true` a `false`, datum `RRRR-MM-DD`, čas ISO 8601 a 18znaková id, maximální a výchozí `maxRecords`,
- pole `Organization.DefaultCurrencyIsoCode` jako hlavní měna i v organizaci s více měnami a pole `CurrencyIsoCode` v describe jen při zapnutých více měnách,
- pole `IsPersonAccount` v describe jen při zapnutých osobních firmách,
- `TaskSubtype` hodnoty Call, Email, ListEmail, `CallDurationInSeconds` mimo Call Center, `Event.IsChild` a chování nových opakovaných událostí (Recurrence2), sdílené aktivity s více kontakty (adaptér bere jen `WhoId`),
- `Opportunity.ContactId` jako hlavní kontakt obchodu (adaptér hlavní kontakt nepřevádí),
- zda integrační uživatel s profilem Minimum Access - API Only Integrations čte `User` a `Group` (fronty) bez dalšího oprávnění a zda převedené leady čte bez oprávnění View and Edit Converted Leads,
- hostitel `instance_url` u My Domain (adaptér posílá token jen na stejný původ jako přihlášení nebo na hostitele `*.salesforce.com` a `*.force.com` přes https) a zda výsledky Bulk API přesměrovávají na jiného hostitele (adaptér přesměrování odmítne),
- odpověď 429 a 503 u souběhu dotazů, adaptér obě opakuje jako 5xx.
