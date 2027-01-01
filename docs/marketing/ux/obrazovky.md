# Obrazovky webu Marketingu

Podle kódu v `apps/marketing-web/src` (ADR-247, ADR-264). Položka navigace se ukáže jen s oprávněním z katalogu kontraktu, API operaci bez oprávnění stejně odmítne. Každá obrazovka je v testech v prohlížeči ověřená na WCAG 2.2 AA včetně kontrastu a reflow 320 CSS px (`e2e/screens.spec.ts`, segmenty a kampaně `e2e/campaigns.spec.ts`, řady `e2e/sequences.spec.ts`, skórování `e2e/scoring.spec.ts`).

| Obrazovka | Cesta | Oprávnění | Obsah |
|---|---|---|---|
| Odběratelé | `/subscribers` | mk:subscribers:read | seznam, hledání přesnou adresou |
| Detail odběratele | `/subscribers/:id` | mk:subscribers:read | souhlasy, důkazy, odvolání souhlasu za odběratele (mk:consents:withdraw), běhy řad s mk:sequences:runs_personal a ruční zařazení do aktivní řady s mk:sequences:enroll, oddíl Skóre se stavem předání do CRM a historií bodů s mk:scoring:read_personal (přístup audituje API, ADR-319) |
| Účely souhlasu | `/purposes` | mk:purposes:read | účely s verzemi textů, úprava s mk:purposes:write |
| Formuláře | `/forms`, `/forms/new`, `/forms/:id` | mk:forms:read | editor formuláře a kód pro vložení |
| Šablony e-mailů | `/templates` | mk:templates:read | seznam šablon s jazyky, platnou verzí a stavem |
| Editor šablony | `/templates/new`, `/templates/:id` | mk:templates:read, úpravy mk:templates:write | viz níže |
| Segmenty | `/segments` | mk:segments:read | seznam segmentů se stavem |
| Editor segmentu | `/segments/new`, `/segments/:id` | mk:segments:read, úpravy mk:segments:write | název, popis, editor podmínky (skupina řádků a podskupiny, chyby u řádku podle cesty jako v API), náhled počtu tlačítkem s volbou účelu kampaně, archivace (ADR-288) |
| Kampaně | `/campaigns` | mk:campaigns:read | seznam se stavem, časem odeslání a počty |
| Nová kampaň | `/campaigns/new` | mk:campaigns:write, naplánování mk:campaigns:send | průvodce: obsah a verze šablony, příjemci s náhledem pro zvolený účel, kontrola a uložení konceptu nebo naplánování hned či na místní čas v pásmu tenanta |
| Přehled kampaně | `/campaigns/:id` | mk:campaigns:read, akce mk:campaigns:send | údaje kampaně, počty bez osobních údajů včetně výsledku doručení (doručeno, trvalý odraz, stížnost, odmítnutí) z brány odesílání, naplánování, vrácení do konceptu, zrušení s potvrzením, kliky a otevření jen od příjemců se souhlasem s měřením se skenery a strojovými otevřeními zvlášť a upozorněním na orientační otevření (ADR-297, ADR-299) |
| Automatické řady | `/sequences` | mk:sequences:read | seznam řad se stavem, publikovanou verzí a počty běhů (ADR-307) |
| Editor řady | `/sequences/new`, `/sequences/:id` | mk:sequences:read, úpravy mk:sequences:write, publikace, pozastavení, obnovení a archivace mk:sequences:publish | základ (název, účel souhlasu, opakovaný vstup), spouštěč, kroky jako vnořené seznamy s větvemi ovládané tlačítky a výběry, vlastnosti vybraného kroku (krok Zápis skóre s body), ukončení a cíl s editorem podmínek, souhrn chyb s přechodem na krok se stejnými cestami jako API, dialogy s kódem důvodu, verze s načtením do konceptu a historie jen s počty (ADR-307) |
| Skórování | `/scoring` | mk:scoring:read, prahy mk:settings:read a úpravy mk:settings:admin, přepočet mk:scoring:write | přehled jen s počty podle pásma skóre a stavu předání, stav polí skóre v CRM, tabulka pravidel, prahy a politiky skórování s důvodem změny, přepočet v potvrzovacím dialogu (ADR-319) |
| Editor pravidla bodů | `/scoring/rules/new`, `/scoring/rules/:id` | mk:scoring:read, úpravy mk:scoring:write | událost s nápovědou, filtr podle události, body, nepovinný strop, nepovinná podmínka v editoru podmínek segmentů, souhrn chyb se stejnými cestami jako API, archivace a obnovení (ADR-319) |
| Detail běhu | `/sequence-runs/:id` | mk:sequences:runs_personal a mk:subscribers:read, zastavení mk:sequences:enroll | stav běhu, verze, aktuální krok, proběhlé kroky s výsledkem a kódem, ruční zastavení s kódem důvodu. Přístup audituje API (ADR-305) |
| Stav doručení | `/delivery` | mk:delivery:read, zastavení a obnovení mk:delivery:manage, prahy mk:settings:read | proudy transakční a hromadné se stavem běží, zpomaleno, zastaveno nebo blokováno po obnově, důvod, den nahřívání, dnešní strop a spotřeba, fronta a nejisté zprávy, míry odrazů a stížností za okno reputace s prahy a minimálním vzorkem, odesílací domény, jen počty bez adres. Zastavení a obnovení v potvrzovacím dialogu s If-Match, při 412 nebo 409 hláška a nové načtení, obnovení vrací stav zpomaleno (ADR-291) |
| Potlačené adresy | `/suppressions` | mk:suppressions:read | seznam, ruční přidání a odebrání ruční položky |
| Nastavení | `/settings` | mk:settings:read, změny mk:settings:admin | povolené weby formulářů, identifikace odesílatele, domény obrázků šablon, pravidla |

## Editor šablony (ADR-264)

- **Základní údaje:** název, jazyk úprav, výchozí jazyk, přidání jazyka jen ze seznamu jazyků s povinnými texty patičky (`GET /v1/template-locales`), odebrání jazyka, předmět a úvodní text v jazyce úprav.
- **Bloky:** seznam (GridList) s výběrem, přetažením za úchyt myší i klávesnicí (Enter, šipky, Enter) a tlačítky posunout nahoru, dolů a odebrat. Patička je vždy poslední a nejde smazat. Tlačítka Přidat nadpis, text, obrázek, tlačítko, oddělovač, mezeru a sloupce vkládají blok před patičku. Blok s chybou má odznak s počtem chyb.
- **Vlastnosti bloku:** texty v jazyce úprav se zápisem `**tučně**`, `_kurzíva_`, `[text](https://adresa)`, `{{first_name|výchozí}}`, odstavce prázdným řádkem a odrážky `- `, dále zarovnání, barvy `#rrggbb`, odsazení, u obrázku adresa, popis, šířka a odkaz, u sloupců počet sloupců a bloky každého sloupce.
- **Uložení:** kontrola stejnou funkcí jako API, souhrn chyb dostane fokus a odkazuje na blok. Každé uložení obsahu je nová verze.
- **Náhled:** tlačítko Zobrazit náhled, přepínač Počítač (640 px) a Mobil (360 px), iframe se sandbox bez oprávnění v posuvné oblasti, textová verze. S oprávněním mk:templates:preview_personal náhled pro odběratele podle celé adresy v jeho jazykové variantě.
- **Testovací e-mail:** s mk:templates:test_send pošle uloženou verzi v jazyce úprav s ukázkovými daty na ověřenou adresu přihlášeného. Při neuložených změnách je tlačítko neaktivní.
- **Verze:** seznam verzí s příznakem platná a připnutá, starší verzi jde načíst do editoru a uložit jako novou.

Analytik vidí šablonu jen pro čtení, bez přidávání bloků, uložení, náhledu pro odběratele a testovacího e-mailu (`test/templates.test.tsx`).

## Stav doručení (ADR-291)

- Stav se načte z `GET /v1/delivery/status` a obnovuje se každou minutu nebo tlačítkem Načíst znovu.
- Prahy a minimální vzorek jsou politiky z `GET /v1/settings/policies`. Bez oprávnění ke čtení nastavení se ukážou jen míry s vysvětlením.
- Tlačítko Zastavit hromadné odesílání nebo Obnovit hromadné odesílání podle stavu, jen s mk:delivery:manage. Dialog popíše dopad a sbírá povinný kód důvodu (skupina přepínačů bez předvolby, výčet podle akce) a poznámku, která je u Jiného důvodu povinná a nesmí obsahovat e-mailovou adresu ani telefonní číslo. Kontrola je stejná jako v API (`deliveryModel.ts`), chyba z API se ukáže u pole a obojí jde do auditu (ADR-298). Fokus se po zavření vrátí na tlačítko.
- Ukázka: `demo.html?path=/delivery&delivery=active|slowed|paused|blocked`. Testy `test/delivery.test.tsx` a `e2e/delivery.spec.ts`.
