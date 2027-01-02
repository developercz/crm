# Plán: vlastní marketingový nástroj

Stav k 1. 1. 2027. ADR-221 až ADR-231 schválené vlastníkem 29. 12. 2026, vlastník dal pokyn k implementaci. První část okruhu MK (kostra a souhlasy) je ve větvi `feat/mk1-marketing`, stav je v oddílu 22. Rozhodnutí z implementace jsou ADR-240 až ADR-249, šablony M7 ve větvi `feat/marketing-m7-sablony` jako ADR-258 až ADR-264, doručení M6 ve větvi `feat/marketing-m6-doruceni` jako ADR-273 až ADR-280, měření M9 a důvod zastavení odesílání ve větvi `feat/marketing-m9-mereni` jako ADR-292 až ADR-299, skórování a předání do CRM M11 ve větvi `feat/marketing-m11-skore` jako ADR-310 až ADR-319 (čekají na schválení).

Pracovní název aplikace v dokumentu je **Marketing**. Obchodní název určí vlastník.

## 0. Výchozí bod

Rozhodnutí vlastníka 28. 12. 2026:

- Firma nepoužívá žádný marketingový nástroj a vyvine vlastní. Tím se mění bod plánu `plan-dohnat-salesforce.md` oddíl 5 „Marketing: nepsat vlastní“, úkol I3 a odrážka v oddílu 11 (ADR-221).
- První verze umí hromadné kampaně, automatické řady, formuláře a souhlasy a skórování leadů.
- E-maily odesílá poskytovatel jako transport (například Amazon SES nebo Postmark), nástroj je vlastní.
- Samostatná aplikace s vlastním nasazením a databází, s CRM jen přes veřejné API a webhooky (ADR-214 až ADR-220). Dá se prodávat zvlášť.

Co už CRM dává a Marketing použije beze změny: integrační klient s client credentials a vlastním bucketem kvót (ADR-214 až ADR-216), tenké podepsané webhooky s ověřením rozsahu při každém doručení (ADR-217 až ADR-219), idempotence zápisů přes `Idempotency-Key` a `If-Match` (`docs/integrace/idempotence.md`), číselníky důvodů (ADR-220), jazyk podmínek `@crm/conditions` (ADR-200).

Co CRM chybí a musí přibýt (oddíl 6): odebíratelné události výmazu, události aktivit pro zastavení řad, filtr změn od času pro rekonciliaci, pole spravovaná integrací (skóre a stav předání) a potvrzení výmazu externím účastníkem.

## 1. Cíl

Firma rozesílá newslettery a kampaně, vede automatické řady e-mailů, sbírá přihlášení k odběru a souhlasy prokazatelně a předává obchodu leady se skóre. Vše tak, aby:

- odhlášení a odvolání souhlasu platilo okamžitě a nikdy se neztratilo, ani po obnově ze zálohy,
- výmaz osobních údajů v CRM se propsal do Marketingu a byl doložitelný,
- e-maily prošly požadavky Gmailu a Yahoo pro hromadné odesílatele (oddíl 9),
- měření otevření a kliků běželo jen tam, kde je pro ně právní základ (oddíl 10),
- aplikace šla nabídnout dalším firmám bez přestavby datového modelu (oddíl 4).

## 2. Rozsah první verze

**Hromadné kampaně**
- Jednorázová kampaň a newsletter na segment, šablona s jazykovými variantami, plánované odeslání v pásmu příjemce nebo firmy, testovací odeslání, náhled.
- Odeslání v dávkách přes bránu poskytovatele s potlačovacím seznamem a kontrolou souhlasu v okamžiku odeslání každé zprávy, ne jen při sestavení segmentu.
- Přehled kampaně: odesláno, doručeno, odrazy, stížnosti, odhlášení, kliky a otevření jen od příjemců se souhlasem s měřením.

**Automatické řady**
- Řada kroků: čekej, podmínka, e-mail, úkol v CRM, změna atributu odběratele, konec. Vstup podle události (přihlášení formulářem, změna stavu leadu v CRM, dosažení skóre) nebo podle segmentu.
- Automatické zastavení při odhlášení, odvolání souhlasu, odpovědi zaznamenané v CRM, konverzi leadu nebo podle podmínky.
- Jeden engine pro řady v celém produktu (ADR-228). Úkol A6 v CRM se jím nahrazuje.

**Formuláře a souhlasy**
- Formuláře přihlášení k odběru vložitelné na weby třetích stran a hostované stránky formuláře, double opt-in, centrum preferencí s účely, odhlášení jedním klikem a jednou stránkou.
- Účely souhlasu (newsletter, nabídky, měření otevření a kliků) s verzovaným textem v každém jazyce a důkazem udělení i odvolání.
- Ochrana proti botům bez sledování (oddíl 11).

**Skórování leadů**
- Pravidla bodů za kliky, otevření (výchozí váha nula kvůli Apple MPP, oddíl 10), vyplnění formuláře, návštěvy cílových stránek z měřených odkazů a zpětné signály z CRM (předání obchodu, vznik obchodu, výhra, prohra, diskvalifikace).
- Rozpad bodů v čase, práh předání do CRM, předání jako lead nebo aktualizace skóre u propojeného leadu či kontaktu (ADR-230).

### Co první verze výslovně neumí

- Odesílání SMS, push notifikací a zpráv do sociálních sítí.
- Sledování návštěv webu skriptem s cookies (měření celé návštěvnosti). Návštěvy se počítají jen jako příchod z měřeného odkazu v e-mailu (oddíl 12). Skript na web je druhá vlna a potřebuje souhlas podle § 89 zákona o elektronických komunikacích (oddíl 10).
- Vstupní stránky (landing pages) s editorem. Jen hostovaná stránka formuláře a stránka preferencí.
- A/B testy předmětu a obsahu, prediktivní čas odeslání, AI generování obsahu.
- Odesílání e-mailů řady ze schránky obchodníka v M365 (otázka O6 na vlastníka).
- Vlastní odesílací server (MTA) a vlastní IP adresy. Odesílá poskytovatel.
- Samoobslužná registrace zákazníků, fakturace a tarify pro prodej. Datový model je na více tenantů připravený, provoz více tenantů ne (ADR-229).
- Synchronizace s jinými CRM než naším. Konektor CRM je rozhraní, první implementace je naše CRM.
- Import seznamů bez prokazatelného souhlasu. Import jde jen se zdrojem a datem souhlasu a s potvrzením správce, že důkaz existuje (oddíl 7).
- Obousměrná editace kmenových údajů kontaktu v Marketingu. Kmenová data vlastní CRM (oddíl 5).

## 3. Architektura samostatné aplikace

### 3.1 Umístění kódu

**Doporučení: stejné monorepo, nové aplikace `apps/marketing-api` a `apps/marketing-web`, sdílené balíčky v `packages/` (ADR-222).**

| Kritérium | Monorepo `apps/marketing-*` | Samostatný repozitář |
|---|---|---|
| Jazyk podmínek `@crm/conditions` | jedna verze, změna se ověří v CI proti oběma aplikacím najednou | publikovaný balíček s verzemi, dvě verze jazyka v provozu, rozjetí sémantiky segmentů a validačních pravidel |
| Veřejný kontrakt CRM | změna kontraktu a klienta v Marketingu v jednom PR, CI ověří klienta proti `docs/integrace/crm-public-api.yaml` | klient se ověřuje proti stažené kopii, rozpor se ukáže až v provozu |
| Dodavatelský řetězec (ADR-166), pnpm s ověřeným otiskem, sken, podepsané image | sdílené beze změny | duplikace skriptů a workflow, dvojí údržba |
| Tým 3 lidí | jeden způsob práce, jedno CI | přepínání mezi repozitáři |
| Prodej zvlášť | prodává se služba (SaaS) nebo image, ne zdrojový kód, monorepo nevadí | snazší předání zdrojového kódu kupci |
| Oddělení | vynutí architektonický test, ne hranice repozitáře | vynuceno fyzicky |

Oddělení v monorepu se vynutí stejně jako hranice modulů (ADR-37): architektonický test zakáže import z `apps/api` a `apps/web` do `apps/marketing-*` a naopak, sdílet smí jen balíčky v `packages/` bez závislosti na CRM. Marketing volá CRM výhradně přes HTTP klienta generovaného z `docs/integrace/crm-public-api.yaml`. Image, overlay, databáze, tajemství a release jsou vlastní.

Sdílené balíčky: `@crm/conditions` (beze změny, jen nové typy polí podle potřeby), nově vyčleněné `packages/i18n-runtime` (skládání balíčků ICU a fallback, dnes ve webu a API), `packages/standard-webhooks` (podpis a ověření, dnes v modulu webhooks) a `packages/outbound-gateway` (token bucket a sdílené Retry-After nad Valkey podle ADR-163). Vyčlenění je refaktoring CRM, který proběhne před prvním kódem Marketingu a nesmí změnit chování CRM (testy CRM beze změny).

Zamítnuto: samostatný repozitář (rozjetí jazyka podmínek a kontraktu, dvojí CI pro tým tří lidí), modul v monolitu CRM (vlastník chce samostatnou aplikaci a prodej zvlášť, hromadné odesílání a veřejné formuláře by sdílely SLO a škálování s CRM).

Pokud by vlastník později prodával zdrojový kód, vyčlení se `apps/marketing-*` a potřebné balíčky do nového repozitáře s historií (`git filter-repo`). Proto sdílené balíčky nesmí záviset na ničem z `apps/`.

### 3.2 Komponenty

- **marketing-api** (Fastify, Kysely, Ajv jako CRM): API řízené kontraktem `docs/marketing/api/marketing-openapi-v0.8.yaml` (nový kontrakt, stejná pravidla jako CRM: fail-closed oprávnění, trasa mimo kontrakt zastaví start).
- **marketing-worker**: stejný image s jinou rolí procesu. Odesílání kampaní, kroky řad, synchronizace s CRM, zpracování událostí poskytovatele, rekonciliace, výmaz. Inbox a outbox se SKIP LOCKED a dead letter jako ADR-135.
- **marketing-public**: samostatný host pro veřejné operace bez přihlášení (formuláře, potvrzení double opt-in, odhlášení jedním klikem, stránka preferencí, přesměrování měřených odkazů, pixel). Stejný image, jiný Deployment, jen veřejné trasy, vlastní kvóty. Obdoba hostu inbound (ADR-141).
- **marketing-inbound**: příjem webhooků z CRM a od poskytovatele, ověření podpisu, inbox, 202 (ADR-25).
- **marketing-web**: React, Vite, React Aria jako `apps/web`, vlastní vizuální styl.
- **Postgres** vlastní instance (ne další schéma v databázi CRM), schéma na modul jako ADR-35, zálohy WAL a PITR 30 dní.
- **Valkey** pro kvóty a bránu odchozích volání. Může to být stejná služba jako CRM s vlastním uživatelem ACL a prefixem klíčů, nebo vlastní instance (otázka O7).

Moduly Marketingu: `tenants`, `audience` (odběratelé a atributy), `consent`, `forms`, `templates`, `campaigns`, `sequences`, `scoring`, `delivery` (abstrakce poskytovatele, potlačovací seznam), `tracking`, `crm_connector`, `privacy`, `audit`, `settings`, `i18n`.

### 3.3 Identita (ADR-223)

- **Uživatelé Marketingu** se přihlašují přes vlastní realm `marketing` v Keycloaku (stejný Keycloak, jiný realm), veřejný klient `marketing-web` s PKCE. Role v tokenu, oprávnění odvozuje Marketing z vlastního katalogu (stejný princip jako ADR-56).
- **Interní firma** používá v realmu `marketing` zprostředkování identity (identity brokering) z realmu CRM, takže zaměstnanci mají jeden účet a jedno odhlášení. Role v Marketingu se přiřazují v realmu `marketing` přes Terraform s revizí druhou osobou jako ADR-90.
- **Prodej:** další zákazník dostane v realmu `marketing` vlastní organizaci se svým poskytovatelem identity. Zda organizace Keycloaku pokryjí tenanty, nebo bude realm na tenanta, se ověří prototypem před M14. Datový model to neovlivní, tenant se v Marketingu určuje z registru tenantů, ne z realmu.
- **Marketing jako klient CRM:** důvěrný klient `marketing` v realmu CRM s client credentials podle ADR-214, záznam v registru integračních klientů CRM s rozsahem dat a právním subjektem. Pro CRM je Marketing obyčejná integrace bez zvláštní cesty.
- **CRM jako klient Marketingu:** jen pro čtení souhlasu na detailu kontaktu (oddíl 5.4), důvěrný klient `crm` v realmu `marketing`.

Zamítnuto: klient Marketingu v realmu CRM pro uživatele (realm CRM drží role CRM, prodej dalším firmám by vedl jejich uživatele do realmu CRM), sdílené role mezi aplikacemi (role CRM by určovaly oprávnění v jiném produktu).

## 4. Multitenance (ADR-229)

**Doporučení: tenant jako dimenze dat hned, provoz jen jednoho tenanta, správa a prodej později.** Stejná úvaha jako u právního subjektu (ADR-176): doplnit tenanta po ostrém provozu znamená migraci všech dat a změnu všech dotazů najednou.

- Každá tabulka s daty nese `tenant_id NOT NULL`. Izolaci vynucuje Row Level Security v Postgresu podle `tenant_id` z nastavení transakce (`SET LOCAL`), aplikační role nemá `BYPASSRLS`. Test hlídá, že každá tabulka s daty má politiku RLS a že dotaz bez nastaveného tenanta nevrátí nic.
- Tenant se určí z tokenu přihlášeného (organizace nebo realm), u veřejných operací z podepsaného tokenu formuláře nebo odkazu, u webhooků poskytovatele z konfigurace odesílací domény.
- Odesílací domény, účet poskytovatele, tajemství, kvóty a potlačovací seznam jsou po tenantech. Reputace jednoho tenanta nesmí poškodit jiného, proto má každý tenant vlastní odesílací doménu a u poskytovatele vlastní konfiguraci (sadu nebo subaccount podle poskytovatele).
- První verze má jediný tenant založený migrací. Správa tenantů, onboarding domén, fakturace a samoobsluha jsou M14 po rozhodnutí o prodeji.

Zamítnuto: databáze na tenanta (provoz desítek databází, migrací a záloh tři lidé neunesou), schéma na tenanta (stejný problém s migracemi), tenant až s prodejem (migrace všech dat, viz ADR-176).

## 5. Data, vlastnictví a synchronizace s CRM (ADR-224)

### 5.1 Kdo co vlastní

| Údaj | Vlastník | Ve druhé aplikaci |
|---|---|---|
| Kmenové údaje kontaktu a leadu (jméno, e-mail, firma, vlastník, subjekt, jazyk, stav leadu, vybraná vlastní pole) | CRM | Marketing drží kopii jen pro čtení s `crm_ref` a `record_version` |
| Odběratel (e-mailová adresa jako příjemce, stav doručitelnosti, jazyk komunikace) | Marketing | CRM nic |
| Souhlasy a jejich důkazy, odhlášení, preference | Marketing | CRM jen čte na vyžádání (5.4) |
| Události e-mailů (odesláno, doručeno, odraz, stížnost, klik, otevření) | Marketing | CRM nic, jen souhrn ve skóre |
| Skóre a stav předání | Marketing | CRM pole spravovaná integrací, uživatel je nemění (ADR-230) |
| Odběratel bez vazby na CRM (přihlášený formulářem, ještě není lead) | Marketing | vznikne lead při předání |

Pravidlo: každé pole má právě jednoho vlastníka a zapisuje ho jen vlastník. Obousměrná synchronizace téhož pole se nedělá, proto konflikt „kdo vyhrál“ nevzniká. Uživatel Marketingu kmenová data nemění, odkaz ho vede do CRM.

### 5.2 Souhlas a e-mailová adresa

Souhlas se váže na adresu a účel, ne na kontakt CRM. Změna e-mailu kontaktu v CRM proto znamená nového odběratele bez souhlasu, starý odběratel zůstane se svými souhlasy a stavem. Nová adresa dostane souhlas jen novým přihlášením nebo potvrzením (double opt-in). Zda jde u vlastních zákazníků nová adresa použít podle výjimky § 7 odst. 3 zákona 480/2004 Sb., posoudí právník (bod P3).

### 5.3 Směr a mechanismus

**CRM do Marketingu** (kontakty a leady):
- Odběr webhooků `contact.created`, `contact.updated`, `contact.archived`, `contact.merged`, `lead.created`, `lead.status_changed`, `lead.converted`, `lead.merged` (už v `x-webhook-events`), nové události výmazu (oddíl 8) a nové `activity.created` pro zastavení řad při odpovědi.
- Doručení je tenké (ADR-219), Marketing si záznam dočte přes API s rozsahem dat svého klienta. Rozsah klienta určuje, které kontakty Marketing vůbec uvidí. To je zároveň správné místo pro omezení, například jen kontakty určitého subjektu.
- Pořadí podle `record_version`, starší verzi Marketing zahodí. Duplicitu doručení zahodí podle `webhook-id` v inboxu.
- Sloučení v CRM: odběratel přejde na přeživší `crm_ref`, souhlasy zůstávají na adresách, takže se nic nekopíruje.
- Mapování polí CRM na atributy odběratele je konfigurace v Marketingu s typy z `GET /v1/record-fields/{entity}` a schématu vlastních polí. Pole s příznakem osobního údaje se přenáší jen výslovně zvolené.
- **Rekonciliace:** denní úloha projde kontakty a leady změněné od posledního úspěšného běhu. CRM dnes filtr změn od času nemá, proto je potřeba nový parametr seznamu `updated_since` s řazením podle času změny a id (změna CRM C-M3). Bez něj by rekonciliace četla celé CRM.

**Marketing do CRM:**
- Nový lead z formuláře nebo při předání: `POST /v1/leads` s `Idempotency-Key` odvozeným deterministicky z id odběratele a události předání, takže opakování nikdy nezaloží druhý lead. Deduplikaci provede CRM jako u každého založení (ADR-83).
- Skóre a stav předání do polí spravovaných integrací (ADR-230) s `If-Match`. Při 412 Marketing záznam dočte a zapíše znovu, protože pole vlastní jen on.
- Úkol v CRM z kroku řady: `POST /v1/tasks` s idempotencí podle id běhu a kroku.
- Diskvalifikace leadu Marketing nedělá. To je rozhodnutí obchodu.

### 5.4 Souhlas na detailu kontaktu v CRM

Obchodník potřebuje vidět, zda kontakt odebírá a zda se odhlásil. CRM si stav nečte do své databáze. Nový volitelný port a konektor `marketing` v CRM (kill switch) čte `GET /v1/subscribers/by-crm-ref/{type}/{id}/consents` z Marketingu přes bránu odchozích volání a web ho ukáže na detailu kontaktu a leadu. Když Marketing neběží, detail ukáže „stav souhlasu není dostupný“ a nic jiného se nezmění. Kopie souhlasu v CRM zamítnuta, protože by vznikl druhý vlastník a rozjetý stav.

### 5.5 Když CRM neběží

- Marketing pokračuje: odesílá kampaně a řady z vlastních dat, odhlášení a souhlasy fungují, protože je vlastní. Kopie kmenových dat může být zastaralá nejvýš o dobu výpadku.
- Zápisy do CRM (předání, skóre, úkoly) čekají v outboxu Marketingu s exponenciálním odstupem a dead letter. Brána odchozích volání respektuje Retry-After a 429 z CRM.
- Webhooky z CRM CRM opakuje až 72 hodin (`docs/integrace/webhooky.md`). Delší výpadek doplní rekonciliace.
- Kroky řad s podmínkou nad daty CRM se vyhodnotí nad poslední známou kopií. Krok, který potřebuje zápis do CRM, počká a řada se neposune, dokud zápis neprojde nebo nevyprší lhůta kroku (pak větev chyby).
- Výmaz: žádost z CRM přijde zpožděně, ale zámek a zastavení odesílání platí od doručení `privacy.erasure_lock_acquired` (oddíl 8). Pokud zpráva o výmazu nepřijde ani rekonciliací, upozorní na to alert v CRM na chybějící potvrzení účastníka.

### 5.6 Když Marketing neběží

CRM se nic nestane. Webhooky čekají a opakují se, odběr se po 24 hodinách selhávání pozastaví (ADR-218) a po obnovení se znovu zapne a doplní rekonciliací. Detail kontaktu ukáže nedostupný stav souhlasu.

## 6. Změny v CRM, které Marketing potřebuje

**Stav 29. 12. 2026:** C-M1 až C-M7 implementované ve větvi `feat/mk1-crm` jako kontrakt CRM v1.53, ADR-232 až ADR-238 čekají na schválení vlastníkem. C-M1 ADR-232 (události výmazu a oznámení výmazu v `/v1/erasure-notices` mimo `/v1/privacy`, takže výjimka z ADR-215 není potřeba), C-M2 ADR-233 (potvrzení, lhůta `erasure_participant_due_hours`, alert `CrmErasureParticipantOverdue`, účastníci v detailu žádosti), C-M3 ADR-234, C-M4 ADR-235, C-M5 ADR-236 (`activity.created` se směrem `direction` a `GET /v1/activities/{id}`, signály skóre z oddílu 12 už odebírat šlo), C-M6 ADR-237 (kontrakt odpovědi Marketingu v `docs/integrace/marketing-souhlas.md`), C-M7 ADR-238. Průvodce pro Marketing je v `docs/integrace`.

Každá je samostatná změna kontraktu CRM s novým ADR při implementaci, tady jen jako požadavek:

- **C-M1 události výmazu pro integrace** (ADR-225): `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed` v `x-webhook-events` s odkazy na zahrnuté záznamy jen id. Nové oprávnění klienta `crm:privacy:participate` (necitlivé, nedává čtení žádostí) a výjimka v ADR-215 bod 1 jen pro operaci potvrzení účastníka.
- **C-M2 potvrzení externího účastníka výmazu** (ADR-225): registr integračních klientů nese příznak `erasure_participant`, žádost o výmaz eviduje potvrzení každého účastníka s lhůtou a alertem `CrmErasureParticipantOverdue`.
- **C-M3 filtr změn** `updated_since` u seznamu kontaktů a leadů pro rekonciliaci.
- **C-M4 pole spravovaná integrací** (ADR-230): vlastní pole s vlastníkem `owner_client_id`, zapisuje je jen ten klient, uživatelům jsou jen pro čtení, v reportech a pravidlech fungují jako jiná vlastní pole.
- **C-M5 `activity.created` v `x-webhook-events`** s typem aktivity a směrem, aby řada mohla zastavit při odpovědi kontaktu.
- **C-M6 konektor `marketing` v CRM** pro čtení souhlasu (5.4).
- **C-M7 preferovaný jazyk komunikace kontaktu** (okruh G, úkol G4) jako standardní pole, aby Marketing volil jazykovou variantu podle CRM. Do té doby jazyk odběratele vlastní Marketing.

Odhad na straně CRM 10 až 16 MD (zahrnuto v oddílu 16).

## 7. Souhlasy a formuláře (ADR-227 a ADR-231)

- **Účel** je konfigurace tenanta: klíč, typ (`marketing` pro obchodní sdělení, `tracking` pro měření), právní základ (souhlas nebo výjimka pro vlastní zákazníky podle § 7 odst. 3, volí správce se stanoviskem právníka), texty po jazycích s verzí. Změna textu vytvoří novou verzi, souhlasy se starou verzí zůstávají platné, pokud právník neurčí jinak.
- **Stav** odběratele vůči účelu: `none`, `pending` (čeká na potvrzení), `granted`, `withdrawn`, `objected` (námitka u výjimky vlastních zákazníků). Odesílání čte stav v okamžiku odeslání každé zprávy.
- **Důkaz** je neměnný záznam: účel, verze textu, jazyk, kanál (formulář, import, API, centrum preferencí), id formuláře, čas, id potvrzovací zprávy a čas potvrzení double opt-in. Zda ukládat IP adresu a user agent jako součást důkazu a jak dlouho, rozhodne právník (bod P5). Návrh: neukládat, důkaz stojí na double opt-in.
- **Deník souhlasů**: každé udělení, odvolání a odhlášení se kromě databáze zapíše do samostatného bucketu jen pro zápis (jako deník výmazů, ADR-148). Po obnově ze zálohy se odvolání a odhlášení novější než bod obnovy znovu aplikují, jinak by obnova poslala e-mail někomu, kdo se odhlásil.
- **Double opt-in**: potvrzovací zpráva bez měření a bez obchodního obsahu, odkaz s jednorázovým tokenem platným podle politiky `double_opt_in_ttl_hours` (výchozí 72). Potvrzení je stránka s tlačítkem (POST), ne samotné otevření odkazu, protože bezpečnostní skenery pošty odkazy otevírají (stejný důvod, proč RFC 8058 zakazuje POST bez souhlasu uživatele).
- **Odhlášení**: odkaz v patičce každé obchodní zprávy vede na centrum preferencí s tlačítkem odhlásit vše bez přihlášení a bez zadání adresy. Hlavičky `List-Unsubscribe` a `List-Unsubscribe-Post` podle RFC 8058 (oddíl 9). Odhlášení se zpracuje synchronně v transakci požadavku, ne frontou.
- **Import**: seznam jde importovat jen s účelem, zdrojem a datem souhlasu a s potvrzením správce. Importovaný odběratel bez důkazu dostane stav `none` a obchodní sdělení nedostane.

**Formuláře na webech třetích stran (ADR-231):**
- Formulář je konfigurace s polem e-mailu, volitelnými atributy, účely a povolenými původy (origins). Vložení buď `<form>` s akcí na host `marketing-public` (funguje bez JavaScriptu), nebo malý skript bez cookies a bez měření, který odešle `fetch` s CORS.
- CORS jen pro povolené původy formuláře, bez `credentials`, metody POST a OPTIONS, žádná hvězdička. U `<form>` bez JavaScriptu se ověří hlavička `Origin`, nebo `Referer`, proti povoleným původům.
- **Ochrana proti botům bez sledování:** skryté pole (honeypot), podepsaný časový token vydaný při načtení formuláře s minimální dobou vyplnění, výpočetní výzva (proof-of-work) vlastní implementací bez služby třetí strany, kvóta na formulář a na adresu IP ve Valkey (IP se neukládá, jen jako klíč bucketu s krátkou expirací) a double opt-in, který z bota udělá nepotvrzený záznam. Nepotvrzené záznamy se mažou podle politiky `pending_subscriber_retention_days` (výchozí 7). reCAPTCHA a podobné služby zamítnuty, protože předávají data třetí straně a samy potřebují souhlas.
- Ochrana proti zneužití formuláře k zasílání potvrzení na cizí adresy: kvóta potvrzovacích zpráv na adresu (politika `double_opt_in_max_per_address_per_day`, výchozí 3) a stejná odpověď formuláře pro novou i existující adresu, aby formulář neprozradil, kdo odebírá.

## 8. Výmaz osobních údajů napříč aplikacemi (ADR-225)

**Jedno místo žádosti.** Pro odběratele propojeného s CRM je místem žádosti CRM. Žádost v CRM se propíše do Marketingu. Odběratel bez vazby na CRM (jen v Marketingu) má výmaz v Marketingu se schválením druhou osobou stejně jako ADR-59. Obsluha v Marketingu u propojeného odběratele nabídne jen odkaz do CRM, aby nevznikly dvě žádosti o tutéž osobu.

**Průběh:**
1. Podání žádosti v CRM publikuje `privacy.erasure_lock_acquired` se zahrnutými záznamy (dnes už existuje uvnitř CRM, nově odebíratelná webhookem, C-M1).
2. Marketing záznamy dočte přes API, dokud ještě nejsou anonymizované, najde odběratele podle `crm_ref` a podle shody e-mailové adresy a zamkne je: žádné odeslání, žádný krok řady, žádné předání. Zámek je okamžitý, ne až po schválení.
3. `privacy.erasure_lock_released` s příčinou rejected nebo withdrawn zámek uvolní.
4. `privacy.erasure_completed` spustí výmaz v Marketingu: odběratel, atributy, události e-mailů, skóre, běhy řad a důkazy souhlasu se anonymizují nebo smažou podle stanoviska právníka (P6). Adresa se přidá do potlačovacího seznamu jen jako klíčovaný otisk (HMAC s klíčem tenanta ze správce klíčů), aby ji pozdější import znovu nezaložil.
5. Marketing potvrdí výmaz operací CRM s počty bez osobních údajů (C-M2). Žádost v CRM ukáže potvrzení účastníka a chybějící potvrzení po lhůtě `erasure_participant_due_hours` (výchozí 72) vyvolá alert.
6. Marketing zapíše položku do vlastního deníku výmazů (samostatný bucket jen pro zápis, schéma v repozitáři, ADR-148).

Potvrzení nezdržuje dokončení výmazu v CRM. Výmaz v CRM nesmí čekat na cizí aplikaci, která může být mimo provoz. Chybějící potvrzení je samostatně viditelný a alertovaný stav.

**Obnova ze zálohy:**
- Obnova Marketingu: nástroj po obnově znovu aplikuje deník výmazů a deník souhlasů (odvolání a odhlášení) novější než bod obnovy, a teprve pak se zapne odesílání. Odesílání po obnově je zablokované příznakem, dokud nástroj neskončí úspěšně.
- Obnova CRM: CRM znovu aplikuje svůj deník (ADR-59). Marketing už vymazal, takže nic. Pokud by obnova CRM znovu publikovala starou událost, Marketing ji zahodí podle `record_version` a stavu odběratele.

Otisk adresy v potlačovacím seznamu je pseudonymní osobní údaj. Zda je jeho uchování po výmazu přípustné jako prostředek k dodržení námitky (aby se adresa znovu nepřidala), posoudí právník (P7). Bez něj by smazaná adresa šla znovu importovat.

## 9. Doručitelnost (ADR-226)

### 9.1 Požadavky Gmailu a Yahoo pro hromadné odesílatele (ověřeno)

Gmail považuje za hromadného odesílatele toho, kdo pošle zhruba 5 000 a více zpráv za 24 hodin na osobní účty Gmailu, zprávy z téže hlavní domény se sčítají a status je trvalý. Požadavky ([Gmail Email sender guidelines FAQ](https://support.google.com/mail/answer/14229414?hl=en), načteno 28. 12. 2026):

- SPF i DKIM, záznam DMARC s politikou aspoň `p=none`, doména v From zarovnaná se SPF nebo DKIM.
- Odhlášení jedním klikem pro marketingové a propagační zprávy: hlavičky List-Unsubscribe s jednou HTTPS URL, mailto ani odkaz na stránku požadavek nesplní. Transakční zprávy jsou výjimkou.
- Vyřízení odhlášení do 48 hodin.
- Míra stížností pod 0,1 % a nikdy 0,3 % a výš. Nad 0,3 % odesílatel nemá nárok na zmírnění, znovu ho získá po 7 dnech pod 0,3 %.
- Platné dopředné a zpětné DNS (PTR), TLS, zprávy podle RFC 5322.
- Od listopadu 2025 Gmail vymáhání zpřísňuje: dočasné chyby 4.7.x, trvalé odmítnutí 5.7.x nebo spam. Nové domény mají zrychlený harmonogram.

Yahoo ([Sender Best Practices](https://senders.yahooinc.com/best-practices)): SPF i DKIM, DMARC aspoň `p=none` a DMARC musí projít, doporučený tag `rua`, zarovnání From se SPF nebo DKIM (stačí relaxed), List-Unsubscribe s jedním klikem (RFC 8058 POST silně doporučený, mailto přípustný), viditelný odkaz na odhlášení v těle, vyřízení odhlášení do 2 dnů, míra stížností pod 0,3 %, dopředné a zpětné DNS, RFC 5321 a 5322.

Návrh platí pro všechny zprávy bez ohledu na objem, protože požadavky jsou zároveň obecná dobrá praxe a nová doména je vymáhá dřív.

### 9.2 RFC 8058 (ověřeno, [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058))

- `List-Unsubscribe-Post` musí obsahovat právě `List-Unsubscribe=One-Click`.
- `List-Unsubscribe` musí obsahovat jednu HTTPS URI, smí obsahovat i mailto.
- Zpráva musí mít platný podpis DKIM, který pokrývá obě hlavičky (jsou v tagu `h=`). Bez toho příjemce jedno kliknutí nabízet nemá.
- POST nese tentýž pár v těle (multipart/form-data nebo application/x-www-form-urlencoded), bez cookies a autorizace. Odesílatel nesmí vracet přesměrování.
- URI má nést neprůhledný a těžko padělatelný identifikátor, který server ověří.

Návrh: URI na hostu `marketing-public` s tokenem podepsaným klíčem tenanta (id odběratele, id zprávy, účel), POST zpracovaný synchronně s odpovědí 200 bez přesměrování a bez cookies, mailto na adresu příjmu poskytovatele jako druhá možnost. **Kritérium poskytovatele:** musí podepsat DKIM i vlastní hlavičky List-Unsubscribe a List-Unsubscribe-Post vlastní domény.

### 9.3 Domény a DNS

- Odesílací subdoména oddělená od firemní pošty v M365, například `news.<doména>` pro kampaně a `info.<doména>` pro transakční zprávy (potvrzení odběru). Reputace kampaní tak neohrozí firemní poštu a naopak.
- SPF podle poskytovatele na doméně obálky (Return-Path) zarovnané s From, DKIM klíč 2048 bitů vlastní domény (CNAME u poskytovatele nebo vlastní klíč ve správci klíčů), DMARC na organizační doméně s `rua` a postup z `p=none` na `quarantine` a `reject` podle reportů. Zpracování reportů DMARC je mimo první verzi, použije se služba nebo ruční kontrola (otázka O8).
- Sledování reputace v Google Postmaster Tools pro odesílací doménu.

### 9.4 Nahřívání

Nová doména a sdílená IP poskytovatele: rozesílání začíná u nejaktivnějších odběratelů s potvrzeným souhlasem a objem roste podle plánu nahřívání v politice tenanta `warmup_daily_limits` (seznam denních stropů, výchozí návrh 500, 1 000, 2 000, 5 000, 10 000, pak bez stropu). Brána odesílání strop vynucuje a kampaň nad strop rozloží do dalších dnů. Vyhrazená IP až při objemu, který ji udrží teplou, podle doporučení poskytovatele.

### 9.5 Odrazy, stížnosti a potlačovací seznam

- Webhooky událostí poskytovatele (doručeno, odraz trvalý a dočasný, stížnost z feedback loop, odmítnutí) přijímá `marketing-inbound` s ověřením podpisu podle poskytovatele, ukládá do inboxu a vrací 2xx (ADR-25). Kritérium poskytovatele: podepsané webhooky nebo jiné ověřitelné doručení událostí.
- Trvalý odraz a stížnost okamžitě přidají adresu do potlačovacího seznamu tenanta. Dočasný odraz se počítá a po `soft_bounce_suppress_after` (výchozí 5 za 30 dní) potlačí.
- Stížnost zároveň odvolá souhlas s obchodním sdělením, protože je to jasný projev vůle (posoudí právník P4).
- Potlačovací seznam má přednost před souhlasem. Odeslání na potlačenou adresu brána odmítne vždy.
- Kontrola před kampaní: kampaň nad segmentem s očekávanou mírou odrazů nad prahem (adresy bez doručení déle než 12 měsíců) vyžaduje potvrzení.

### 9.6 Abstrakce poskytovatele

Port `EmailTransport` s operacemi `send` (zpráva s hlavičkami, idempotentní id zprávy), `parseEvent` (normalizace webhooku na interní událost), `verifyWebhook`, `domainStatus` (DKIM a ověření domény) a `limits` (rychlost a denní kvóta z API poskytovatele). Adaptér na poskytovatele je jediné místo se znalostí jeho API. První verze má jeden adaptér a testovací adaptér. Výměna poskytovatele je nový adaptér, ne změna modulů.

**Volba poskytovatele je otevřený bod (O1) s kritérii:**
1. Region zpracování v EU a smlouva o zpracování osobních údajů (DPA), převody mimo EU a subdodavatelé (posoudí právník P8).
2. DKIM vlastní domény včetně podpisu List-Unsubscribe a List-Unsubscribe-Post.
3. Webhooky událostí (doručení, odrazy, stížnosti) s ověřitelným podpisem.
4. Oddělení proudů (transakční a hromadné) a konfigurace po tenantech pro prodej.
5. Cena za 10 000 a 100 000 zpráv měsíčně, cena vyhrazené IP.
6. API limity a jejich čitelnost z API (pro bránu podle ADR-163).
7. Potlačovací seznam poskytovatele lze vypnout nebo synchronizovat, aby pravdou zůstal seznam Marketingu.

Kandidáti k porovnání: Amazon SES, Postmark, dále evropští poskytovatelé (například Mailjet, Brevo). Konkrétní vlastnosti a ceny se ověří při volbě, tento dokument je neuvádí jako fakta.

## 10. Měření otevření a kliků (ADR-227)

### 10.1 Co je ověřeno

- **ePrivacy čl. 5 odst. 3 a měřicí pixel.** Francouzský úřad CNIL ve svém doporučení ke sledovacím pixelům v e-mailech považuje pixel za čtení z koncového zařízení podle čl. 82 francouzského zákona, který provádí čl. 5 odst. 3 ePrivacy. Souhlas vyžaduje pro měření otevření k optimalizaci kampaní, profilování a individuální měření mimo úzkou výjimku. Výjimka platí jen pro bezpečnost přihlášení a individuální měření k čištění neaktivních adres u zpráv, které si uživatel vyžádal, s uložením jen data posledního otevření. Souhlas má být oddělený od souhlasu se zasíláním, odvolatelný stejně snadno a doložitelný ([CNIL, doporučení k pixelům](https://www.cnil.fr/sites/default/files/2026-05/recommandation_tracking_pixels_emails.pdf)).
- **Italský úřad Garante** (opatření č. 284 ze 17. 4. 2026) vyžaduje souhlas pro individuální měření otevření a úpravu frekvence podle chování, souhlas s pixelem smí být spojen se souhlasem se zasíláním, ale musí jít odvolat zvlášť. Bez souhlasu jen anonymní souhrnné počty s pixelem, který nerozlišuje příjemce ([JD Supra, shrnutí opatření Garante](https://www.jdsupra.com/legalnews/tracking-pixels-in-emails-the-garante-s-1065877/)).
- **Česko:** § 89 odst. 3 zákona 127/2005 Sb. o elektronických komunikacích vyžaduje od 1. 1. 2022 předchozí prokazatelný souhlas s ukládáním a přístupem k informacím v koncovém zařízení, kromě technicky nezbytných případů ([Právní prostor, změny v oblasti cookies](https://www.pravniprostor.cz/clanky/ostatni-pravo/zmeny-v-oblasti-cookies-dle-novely-zakona-o-elektronickych-komunikacich)). Přesné znění paragrafu jsem neověřil ze Sbírky a stanovisko ÚOOÚ k pixelům v e-mailech jsem nenašel. **Bod pro právníka P2.**
- **Apple Mail Privacy Protection** stahuje vzdálený obsah na pozadí bez ohledu na to, zda uživatel zprávu otevře, a skrývá IP adresu přes dvě relé ([Apple, Mail Privacy Protection](https://www.apple.com/legal/privacy/data/en/mail-privacy-protection/)). Otevření od těchto příjemců tedy neznamená přečtení.

Úplné znění čl. 5 odst. 3 a čl. 13 směrnice 2002/58/ES na EUR-Lex jsem kvůli omezení načítání neověřil. Výklad výše stojí na CNIL a Garante, česká praxe se může lišit (P2).

### 10.2 Návrh

- Účel `tracking` je samostatný souhlas, výchozí stav bez souhlasu. Formulář nabídne zaškrtávací pole bez předvyplnění.
- **Bez souhlasu s měřením:** zpráva nemá pixel, odkazy nejsou přepsané na osobní přesměrování. Odkazy smí nést jen parametry kampaně (UTM) bez identifikátoru osoby. Kampaň ukazuje jen doručení, odrazy, stížnosti a odhlášení. Souhrnné anonymní otevření jako u Garante se v první verzi nedělá, protože CNIL ho jako výjimku neuvádí a výsledek by byl kvůli MPP stejně zkreslený.
- **Se souhlasem:** pixel s tokenem a osobní přesměrování odkazů přes `marketing-public`. Přesměrování ověří podpis tokenu, zapíše událost a vrátí 302 na cílovou adresu z uložené zprávy (cíl se nebere z URL, jinak by šlo o otevřené přesměrování).
- Otevření z proxy Apple a z bezpečnostních skenerů se označí jako `machine` podle známých rozsahů a vzorů a do skóre ani do statistik čtenosti se nepočítají. Skenery, které klikají na všechny odkazy hned po doručení, se rozpoznají podle času a vzoru a klik se označí `suspected_bot`.
- Odvolání souhlasu s měřením zneplatní tokeny už odeslaných zpráv. Pixel a přesměrování pak nic nezapíšou a přesměrování dál funguje.
- Uchování událostí měření podle politiky `tracking_events_retention_days` (výchozí návrh 395, posoudí právník P5).

### 10.3 Obchodní sdělení podle zákona 480/2004 Sb. (ověřeno)

Podle konsolidovaného znění na webu ÚOOÚ ([zákon 480/2004 Sb., stav k 7. 9. 2023](https://uoou.gov.cz/media/profesional/zakon-o-nekterych-sluzbach-informacni-spolecnosti.pdf)):

- § 7 odst. 2: elektronický kontakt jde pro obchodní sdělení použít jen vůči uživatelům, kteří dali předchozí souhlas.
- § 7 odst. 3: kdo získal elektronický kontakt zákazníka v souvislosti s prodejem, smí ho použít pro obchodní sdělení o vlastních obdobných výrobcích nebo službách, pokud zákazník má jasnou a snadnou možnost to bezplatně odmítnout při získání kontaktu i u každé zprávy.
- § 7 odst. 4: zakázáno je sdělení zřetelně neoznačené jako obchodní, zastírající odesílatele nebo bez platné adresy pro odmítnutí.
- Dozor nad § 7 vykonává ÚOOÚ. Pokuta právnické osobě nebo podnikateli za hromadné nebo opakované šíření bez souhlasu nebo bez náležitostí až 10 000 000 Kč.

Z toho v návrhu: každá obchodní zpráva nese označení obchodního sdělení v patičce podle jazyka, identifikaci odesílatele podle právního subjektu tenanta a odkaz na odhlášení. Kampaň bez patičky nejde odeslat (kontrola šablony při plánování). Výjimka pro vlastní zákazníky je volba účelu s právním základem `customer_exemption` jen pro kontakty s nákupem v CRM nebo ERP a s možností námitky v každé zprávě.

**Zákon o digitální ekonomice.** Návrh má zákon 480/2004 Sb. zrušit, výjimku pro vlastní zákazníky omezit na dva roky od posledního obchodního sdělení, odmítnutí převést na námitku a zvýšit pokuty pro podnikatele na 20 milionů eur nebo 4 % obratu ([epravo.cz, 30. 10. 2024](https://www.epravo.cz/top/clanky/regulace-obchodnich-sdeleni-ve-staronovem-kabate-podle-navrhu-zakona-o-digitalni-ekonomice-118675.html)). Sněmovna zákon o digitální ekonomice schválila a 5. 11. 2026 šel do Senátu ([Právní prostor, 5. 11. 2026](https://pravniprostor.cz/aktuality/snemovna-schvalila-novy-zakon-ktery-ma-pomoci-k-bezpecnejsimu-on-line-prostredi)), zda schválené znění úpravu obchodních sdělení obsahuje a od kdy platí, jsem neověřil. **Bod pro právníka P1.** Návrh proto dvouletou lhůtu u výjimky vlastních zákazníků podporuje jako politiku `customer_exemption_max_days_since_last_message` (výchozí prázdná, tedy bez omezení), aby změna zákona nebyla změnou kódu.

**Dalších šest zemí (Německo, Polsko, Španělsko, Itálie, Spojené království, USA)** mají vlastní provedení ePrivacy, UK PECR a v USA CAN-SPAM. Neověřoval jsem je. Návrh je drží jako pravidla v konfiguraci účelu po zemi subjektu (právní základ, povinné texty patičky), obsah dodá právník (P9).

## 11. Šablony (pravidla bezpečnosti v ADR-226, implementace M7 v ADR-258 až ADR-264)

Implementace upřesnila tento oddíl: sekce je vlastnost bloku (pozadí, odsazení), proměnné jsou uzly textu, sdílený balíček `packages/email-templates` nese model, kontrolu i vykreslení, snímek pro kampaň je neměnná připnutá verze a podmíněné bloky přijdou s M8 (ADR-258, ADR-261). Text níže je původní návrh.

- **Editor bloků:** šablona je strom JSON bloků (sekce, sloupce, text, obrázek, tlačítko, oddělovač, patička, blok s proměnnou). Editor ve webu s přetažením i klávesnicí, náhled na šířce mobilu a počítače. Text v blocích je omezený rich text (tučné, kurzíva, odkaz, seznam), ne libovolné HTML.
- **Vykreslení** na serveru ze stromu do HTML pro e-mail (tabulky a vložené styly kvůli klientům pošty) a vždy i textová verze. Knihovna pro e-mailové HTML (například MJML) se posoudí v M5 podle licence a závislostí, jinak vlastní vykreslovač. CSP webu (ADR-157) se náhledu netýká, náhled běží v sandboxovaném iframe bez skriptů.
- **Bezpečnost HTML:** žádný vlastní HTML blok v první verzi. Odkazy jen `https` a `mailto`, obrázky jen z úložiště Marketingu nebo `https`. Proměnné se vždy escapují podle kontextu, šablonový jazyk je jen zástupné symboly s pevnými filtry (formát data a čísla podle jazyka, výchozí hodnota), bez podmínek a smyček v textu. Podmíněné bloky se řeší viditelností bloku podle podmínky `@crm/conditions`, ne kódem v šabloně.
- **Náhled** s vybraným odběratelem nebo testovacími daty, kontrola chybějících proměnných, odkazů a patičky, testovací odeslání jen na ověřené adresy uživatelů (ne libovolné adresy, aby šablona nešla zneužít k rozesílání).
- **Jazyky:** šablona má varianty po jazycích (cs, de, pl, es, it, en, případně en-GB a en-US podle rozhodnutí v okruhu G), výběr podle jazyka odběratele s fallbackem na výchozí jazyk kampaně. Texty aplikace a povinné texty (patička, odhlášení, centrum preferencí, stránky formuláře) jsou balíčky ICU stejně jako ADR-96 a ADR-108 a jdou překládat za běhu. Formátování čísel a dat podle jazyka a pásma příjemce (ADR-180).
- **Verze:** odeslaná kampaň drží snímek vykreslené šablony, pozdější úprava šablony ji nezmění.

## 12. Segmenty a skórování

**Segmenty jazykem podmínek (ADR-200):**
- Segment je podmínka `@crm/conditions` nad poli odběratele: atributy z CRM (podle mapování, typy z `x-record-fields` a vlastních polí), atributy Marketingu a **počítaná pole** zapojení (`last_click_at`, `last_engaged_at`, `score`, `campaigns_received_30d`, `consent.<účel>`). Počítaná pole místo nových operátorů, takže jazyk zůstává beze změny a statická kontrola platí.
- Vyhodnocení nad statisíci odběratelů nejde dělat v paměti. Do `@crm/conditions` přibude překlad stromu do výrazu pro Kysely (nová funkce balíčku bez závislosti na Kysely, výstupem je neutrální AST, který Marketing převede). Shodu překladu s vyhodnocovačem v paměti hlídá test vlastností (property-based) nad náhodnými podmínkami a záznamy.
- Segment je dynamický, kampaň při odeslání zachytí seznam příjemců a souhlas ověřuje u každé zprávy.

**Skórování (ADR-230):**
- Pravidla bodů jsou konfigurace tenanta: událost (klik, otevření, formulář, návštěva cílové stránky z měřeného odkazu, signál z CRM), podmínka `@crm/conditions`, body, strop za období. Výchozí body za otevření nula kvůli MPP.
- Rozpad: body stárnou podle politiky `score_half_life_days` (výchozí 90).
- Události měření bez souhlasu `tracking` neexistují, takže skóre odběratele bez souhlasu stojí jen na formulářích a signálech z CRM. To je správně, ne chyba.
- **Návštěvy webu** v první verzi jen jako příchod z měřeného odkazu (cílová stránka je v doméně povolené tenantem). Skript na webu s cookies až po stanovisku P2 a s CMP webu.
- **Předání:** po překročení prahu `mql_threshold` Marketing u odběratele bez vazby založí lead v CRM se zdrojem marketing, u propojeného leadu nebo kontaktu zapíše skóre a stav `mql` do polí spravovaných integrací (C-M4). Na to v CRM reaguje automatizace (okruh A, upozornění vlastníka, úkol). Marketing sám nic nepřiděluje, přidělení leadů je A4.
- **Zpětná vazba z CRM:** `lead.status_changed`, `lead.converted`, `deal.created` a `deal.stage_changed` se převedou na signály skóre (například diskvalifikace vynuluje skóre a zastaví řady, výhra přepne odběratele do segmentu zákazníků). Tak se dá ověřit, zda práh MQL odpovídá skutečným obchodům.

## 13. Automatické řady a vztah k A6 (ADR-228)

**Doporučení: jeden engine pro řady v Marketingu. Úkol A6 v CRM (sekvence kroků) se ruší a nahrazuje řadami Marketingu.**

- A6 v plánu je „řada e-mailů a úkolů pro lead nebo kontakt s automatickým zastavením, když kontakt odpoví nebo se změní stav“. To je přesně řada Marketingu s krokem e-mail, krokem úkol v CRM a zastavením podle signálu z CRM. Dva enginy by znamenaly dvojí stav téhož kontaktu, dvojí kontrolu souhlasu a odhlášení a riziko, že jeden engine pošle e-mail někomu, kdo se odhlásil v druhém.
- Engine: definice řady je verzovaný strom kroků, běh je stav odběratele v řadě s časem dalšího kroku. Plánovač vybírá splatné kroky přes SKIP LOCKED, každý přechod je idempotentní podle id běhu a kroku. Podmínky jsou `@crm/conditions`. Strop kroků a ochrana proti zacyklení jako u automatizace (oddíl 6 plánu dohnat Salesforce). Změna definice nepůsobí zpětně, běžící odběratelé dokončí verzi, ve které začali (jako snapshot u podprocesů, ADR-62).
- Kroky: čekej (doba nebo do času v pásmu příjemce), podmínka s větvemi, e-mail (přes kontrolu souhlasu a potlačení), úkol v CRM, zápis atributu nebo skóre, ukonči.
- Zastavení: odhlášení, odvolání souhlasu, potlačení, zámek výmazu, odpověď kontaktu (C-M5), změna stavu leadu nebo podmínka řady.
- CRM automatizace A1 až A3 zůstává: pravidla „když událost a podmínka, proveď akci“ uvnitř CRM bez vícekrokových řad. Vícekroková řada patří do Marketingu. Hranici hlídá popis v plánu a zadání, ne kód.
- Odesílání ze schránky obchodníka v M365 (osobní obchodní e-mail s odpovědí v jeho schránce) Marketing v první verzi nemá. Kroky e-mailu odchází přes poskytovatele s From na odesílací doméně a Reply-To na obchodníka. Pokud obchod chce zprávy z vlastní schránky, je to otázka O6.

Zamítnuto: engine v CRM pro A6 a druhý v Marketingu (dvojí stav a souhlas), společný balíček enginu se dvěma běhovými prostředími (jeden kód, ale dva stavy téhož kontaktu ve dvou databázích, rozpor zastavení), engine jen v CRM (Marketing se prodává samostatně a bez CRM by neuměl řady).

## 14. Kvóty a limity

- **Brána odesílání** podle ADR-163 ze sdíleného balíčku `outbound-gateway`: token bucket na účet poskytovatele a tenanta podle rychlosti z `limits`, denní strop poskytovatele a strop nahřívání v Postgresu, sdílené Retry-After. Dva pooly: `transactional` (potvrzení odběru, odpovědi na odhlášení) s vyhrazeným podílem a `bulk` (kampaně a řady). Kampaň nikdy nevyčerpá kapacitu potvrzovacích zpráv.
- **Volání CRM** čerpá bucket integračního klienta `marketing` v CRM (ADR-216) a řídí se hlavičkami RateLimit. Rekonciliace a hromadné čtení běží s nižší prioritou než předání leadů.
- **Veřejné operace** (formuláře, odhlášení, přesměrování, pixel) mají kvóty na formulář a na klíč odvozený z IP ve Valkey bez uložení IP. Odhlášení jedním klikem se nikdy neomezuje tak, aby odmítlo platný token, nejvýš se zpomalí.
- **Výpadek Valkey:** odesílání bulk čeká (jako odchozí bulk v ADR-163), odhlášení a formuláře pokračují s lokálním bucketem v podu.
- Limity jsou politiky tenanta s výchozí hodnotou, ne konstanty v kódu.

## 15. Observabilita a provoz

- Stejný základ jako CRM: metriky pro Prometheus, JSON logy bez osobních údajů (e-mailová adresa nikdy v logu, ani zkrácená), OpenTelemetry s povoleným seznamem atributů (ADR-161), sondy na portu 9000.
- **Metriky:** odeslané, doručené, odrazy trvalé a dočasné, stížnosti po doméně a kampani, odhlášení, délka fronty odesílání a zpoždění kroků řad, zpoždění synchronizace s CRM (čas od události v CRM po zpracování), stav domén (DKIM ověřeno), počet otevřených zámků výmazu, neprovedená potvrzení výmazu.
- **SLO:** dostupnost veřejného hostu (formuláře a odhlášení) 99,9 % za 30 dní, protože nedostupné odhlášení je porušení požadavků Gmailu, Yahoo a zákona. Zpracování odhlášení do 60 sekund pro 99,9 % požadavků (synchronní zápis, měří se zpoždění zastavení fronty). API pro uživatele 99,5 % jako CRM.
- **Alerty:** míra stížností nad 0,1 % za 24 hodin (warning) a nad 0,3 % (critical, automatické pozastavení bulk poolu tenanta), míra trvalých odrazů kampaně nad 2 % (pozastavení kampaně), selhání ověření podpisu webhooků poskytovatele, dead letter v inboxu, zpoždění synchronizace nad hodinu, DKIM nebo ověření domény ztraceno, nedokončené obnovení po zálohování (odesílání zablokováno).
- Runbooky: pozastavení odesílání tenanta, rotace klíčů DKIM a podpisu tokenů, obnova ze zálohy s deníky, výměna poskytovatele.

## 16. Odhad a pořadí

Odhady v MD pro lidský tým včetně testů a dokumentace, stejně jako v plánu dohnat Salesforce.

| Úkol | Obsah | MD | Kdo |
|---|---|---|---|
| M0 | ADR, kontrakt Marketing API v0.1, katalog událostí Marketingu, zadání | 5 až 8 | Josef a Dev A |
| M1 | Vyčlenění sdílených balíčků z CRM, kostra aplikací, realm a klienti v Keycloaku přes Terraform (návrh), tenant a RLS, CI, image, Kustomize base a overlay | 10 až 15 | Dev A |
| M2 | Změny CRM C-M1 až C-M6 | 10 až 16 | Dev A |
| M3 | Konektor CRM: webhooky, dočtení, mapování polí, rekonciliace, zápisy s idempotencí | 10 až 15 | Dev B |
| M4 | Souhlasy, účely, důkazy, deník souhlasů, double opt-in, centrum preferencí, odhlášení jedním klikem | 10 až 15 | Dev B |
| M5 | Formuláře, vložení a CORS, ochrana proti botům | 6 až 10 | Dev B a Dev C |
| M6 | Doručení: port a první adaptér, brána odesílání, nahřívání, webhooky událostí, potlačovací seznam, hlavičky RFC 8058 | 10 až 15 | Dev B |
| M7 | Šablony: model bloků, vykreslení, bezpečnost, jazyky, editor, náhled, testovací odeslání | 14 až 22 | Dev C a Dev A |
| M8 | Segmenty: počítaná pole, překlad podmínek do SQL s testem vlastností, kampaně a plánování, přehled kampaně | 10 až 15 | Dev A a Dev C |
| M9 | Měření: pixel a přesměrování se souhlasem, rozpoznání strojových otevření a skenerů, uchování | 5 až 8 | Dev B |
| M10 | Řady: engine, kroky, zastavení, editor a historie běhů | 15 až 22 | Dev A a Dev C |
| M11 | Skórování a předání do CRM | 6 až 10 | Dev A |
| M12 | Výmaz napříč aplikacemi, deník výmazů, obnova ze zálohy s deníky | 8 až 12 | Dev A a Dev B |
| M13 | Observabilita, alerty, runbooky, zátěžový test odeslání 100 000 zpráv | 5 až 8 | Dev B |
| **Celkem první verze** | | **124 až 191** | |
| M14 (později) | Provoz více tenantů pro prodej: správa tenantů, onboarding domén, organizace v Keycloaku, fakturace a tarify | 20 až 35 | po rozhodnutí o prodeji |

Při třech vývojářích na plný úvazek bez jiné práce zhruba 2 až 3,5 měsíce kalendářně, se souběžnou údržbou CRM a pilotem realisticky **4 až 6 měsíců**. Kritická cesta: M1, M2 a M3 (bez nich není co rozesílat), M4 a M6 (bez souhlasů a doručení nic neodejde), pak souběžně M7, M8 a M10.

**Pořadí uvnitř:**
1. M0 a M1, M2 (CRM) souběžně s M1.
2. M3, M4 a M6 souběžně (Dev B konektor a souhlasy, Dev A doručení), Dev C začne editorem šablon M7.
3. M5, M8 a M9, první ostrá kampaň interní firmy na malém segmentu v nahřívání.
4. M10 a M11, pak M12 a M13.

**Doporučené místo v plánu dohnat Salesforce:** nový okruh **Marketing (MK)** na pořadí 5 před automatizací (A), v F2 po spuštění pilotu. Důvody: R, P a K jsou z velké části hotové, I1 a I2 jsou hotové, takže veřejné API a webhooky, na kterých Marketing stojí, existují. Automatizace A přichází po něm, protože A6 se ruší a A1 až A3 mohou reagovat na pole skóre a předání z Marketingu. Pilot a F1 mají přednost (oddíl 0 plánu). Pokud vlastník potřebuje marketing dřív, než jsou M1 až M3 hotové, nic se nezkrátí, protože bez souhlasů a doručitelnosti se odesílat nesmí.

## 17. Rizika

- **Reputace domény:** jedna špatná kampaň (starý seznam, nákup adres) může odesílací doménu poškodit na týdny. Mitigace: import jen s důkazem souhlasu, nahřívání, kontrola odrazů před kampaní, automatické pozastavení při stížnostech.
- **Právní nejistota** u měření a zákona o digitální ekonomice. Mitigace: měření jen se souhlasem, pravidla jako politiky a konfigurace účelů, stanovisko právníka před první ostrou kampaní.
- **Ztráta odhlášení po obnově ze zálohy** by byla porušení zákona i požadavků Gmailu. Mitigace: deník souhlasů a blokace odesílání do jeho přehrání.
- **Dva zdroje pravdy o kontaktu.** Mitigace: jeden vlastník každého pole, žádná obousměrná synchronizace téhož pole.
- **Rozsah:** marketingové nástroje mají desítky let funkcí. Odhad platí jen pro rozsah v oddílu 2. Každá další funkce (vstupní stránky, A/B testy, web tracking) je nový úkol s odhadem.
- **Kapacita:** 124 až 191 MD je zhruba třetina až polovina dosavadního plánu dohnat Salesforce. Souběh s F2 (Google Workspace, forecast, Shoptet) posune jedno nebo druhé.
- **Prodej:** multitenance v datech nestačí k prodeji. Provoz, podpora, smlouvy o zpracování a reputace sdílené infrastruktury jsou samostatná práce (M14 a otevřené body).
- **Závislost na poskytovateli:** výpadek nebo zablokování účtu zastaví odesílání. Mitigace: abstrakce s druhým adaptérem připraveným jako záloha až podle provozu.

## 18. Otevřené body mimo tým

- **O1 volba poskytovatele** podle kritérií v 9.6, účet, smlouva o zpracování, nastavení regionu EU, oddělené konfigurace pro transakční a hromadné zprávy, tajemství pod `marketing/provider` ve správci klíčů (ADR-30).
- **DNS:** odesílací subdomény, SPF, CNAME nebo TXT pro DKIM, DMARC s adresou pro reporty, záznamy pro ověření domény u poskytovatele, doména pro `marketing-public` s TLS. Kdo spravuje DNS firmy.
- **Google Postmaster Tools** a ověření domény v něm.
- **Keycloak:** realm `marketing`, zprostředkování identity z realmu CRM, klient `marketing` v realmu CRM a záznam v registru integračních klientů s rozsahem dat, klient `crm` v realmu `marketing`, vše přes Terraform s revizí druhou osobou.
- **Postgres** pro Marketing (spravovaná instance podle rozhodnutí 5 v plánu dohnat Salesforce), databázové role vlastník schémat a aplikace, tajemství `marketing/migrate` a `marketing/api`.
- **Úložiště:** bucket deníku výmazů a bucket deníku souhlasů Marketingu bez mazání, bucket obrázků šablon s veřejným čtením přes CDN nebo přímo.
- **Egress** z clusteru na API poskytovatele a z CRM na Marketing pro čtení souhlasu.
- **Právník:** body P1 až P9 v oddílu 19.

## 19. Body pro právníka

- **P1** Zákon o digitální ekonomice: schválené znění, účinnost a zda nahrazuje § 7 zákona 480/2004 Sb., dvouletá lhůta u vlastních zákazníků, námitka místo odmítnutí, přechodná ustanovení pro existující seznamy.
- **P2** Měřicí pixel a osobní přesměrování odkazů v Česku: zda je pixel přístupem ke koncovému zařízení podle § 89 odst. 3 zákona 127/2005 Sb. a jaký je právní základ pro měření kliků. Výklad ÚOOÚ, pokud existuje. Platí CNIL a Garante pro příjemce ve Francii a Itálii.
- **P3** Výjimka pro vlastní zákazníky (§ 7 odst. 3): co je „obdobný výrobek nebo služba“, zda platí v B2B pro kontaktní osoby firem, zda jde použít pro novou e-mailovou adresu téhož zákazníka.
- **P4** Stížnost na spam jako odvolání souhlasu.
- **P5** Rozsah důkazu souhlasu (IP adresa, user agent ano nebo ne) a doby uchování důkazů, událostí měření, nepotvrzených přihlášení a historie kampaní.
- **P6** Rozsah výmazu v Marketingu: anonymizace nebo smazání událostí e-mailů, uchování důkazu souhlasu po výmazu pro případ sporu.
- **P7** Uchování klíčovaného otisku e-mailové adresy v potlačovacím seznamu po výmazu.
- **P8** Poskytovatel jako zpracovatel: smlouva o zpracování, převody mimo EU, subdodavatelé, informační povinnost vůči příjemcům.
- **P9** Pravidla pro příjemce v Německu, Polsku, Španělsku, Itálii, Spojeném království (PECR) a USA (CAN-SPAM a státní zákony): souhlas, povinné náležitosti patičky, měření.
- Dále pro prodej: role Marketingu jako zpracovatele pro zákazníky, vzor smlouvy o zpracování, odpovědnost za obsah kampaní zákazníků.

## 20. Otázky na vlastníka

**Rozhodnuto vlastníkem 29. 12. 2026:** ADR-221 až ADR-231 schválené. O2 až O10 podle doporučení (monorepo, tenant a RLS hned, A6 zrušeno, okruh MK na pořadí 5, řady přes poskytovatele s Reply-To, vlastní Valkey, DMARC zatím externě nebo ručně, body za předání jako signály z CRM, návštěvy jen z měřeného odkazu). O1 výběr poskytovatele podle kritérií v 9.6 a O11 název aplikace zůstávají otevřené.

- **O1** Poskytovatel. Doporučení: rozhodnout podle tabulky kritérií v 9.6 po porovnání nabídek, s důrazem na EU region a podpis vlastních hlaviček DKIM.
- **O2** Umístění kódu. Doporučení: monorepo `apps/marketing-*` se sdílenými balíčky (ADR-222).
- **O3** Multitenance. Doporučení: tenant v datech a RLS hned, provoz více tenantů až s rozhodnutím o prodeji (ADR-229).
- **O4** A6 v CRM zrušit a nahradit řadami Marketingu. Doporučení: ano (ADR-228).
- **O5** Pořadí v plánu. Doporučení: okruh MK na pořadí 5 před automatizací, v F2 po pilotu.
- **O6** E-maily řad ze schránky obchodníka v M365. Doporučení: v první verzi ne, odchod přes poskytovatele s Reply-To na obchodníka. Pokud ano, je to samostatný ADR, protože by Marketing potřeboval přístup ke schránkám přes CRM.
- **O7** Valkey pro Marketing sdílený s CRM (jiný uživatel ACL a prefix) nebo vlastní. Doporučení: vlastní instance kvůli prodeji a oddělení výpadků.
- **O8** Zpracování reportů DMARC. Doporučení: v první verzi externí služba nebo ruční kontrola, vlastní zpracování až s M14.
- **O9** Výklad „body za předání obchodu“. Návrh chápe jako signály z CRM (předání leadu, vznik obchodu, výhra a prohra) do skóre. Pokud bylo myšleno něco jiného, upravit oddíl 12.
- **O10** Návštěvy webu. Doporučení: v první verzi jen příchod z měřeného odkazu, skript s cookies po stanovisku P2.
- **O11** Pracovní a obchodní název aplikace.

## 21. Návrh vět do CLAUDE.md

CLAUDE.md se v této větvi nemění. Po schválení ADR navrhuji doplnit:

Do oddílu Architektura:

> Marketing je samostatná aplikace v `apps/marketing-api` a `apps/marketing-web` s vlastním nasazením, Postgresem, realmem `marketing` v Keycloaku a kontraktem `docs/marketing/api/`. S CRM komunikuje jen přes veřejné API jako integrační klient a přes webhooky, importy mezi `apps/marketing-*` a `apps/api` nebo `apps/web` zakazuje architektonický test a sdílet smí jen balíčky v `packages/` (ADR-222, ADR-223). Data nesou `tenant_id` s Row Level Security, provoz je zatím jednoho tenanta (ADR-229).
>
> Kmenové údaje kontaktu a leadu vlastní CRM, souhlasy, odběratele, události e-mailů a skóre vlastní Marketing. Každé pole má jednoho vlastníka a obousměrná synchronizace téhož pole se nedělá. Skóre a stav předání zapisuje Marketing do polí CRM spravovaných integrací (ADR-224, ADR-230).
>
> Vícekrokové řady e-mailů a úkolů běží jen v enginu řad Marketingu, automatizace CRM má jen pravidla událost, podmínka a akce (ADR-228).

Do oddílu E-mail a soukromí:

> Výmaz odběratele propojeného s CRM se žádá jen v CRM. Marketing zamkne odběratele při `privacy.erasure_lock_acquired`, vymaže po `privacy.erasure_completed`, potvrdí výmaz CRM a zapíše vlastní deník výmazů. Odvolání souhlasů a odhlášení se zapisují do deníku souhlasů a po obnově ze zálohy se přehrají dřív, než se zapne odesílání (ADR-225, ADR-227).
>
> Obchodní sdělení odchází jen přes port poskytovatele s potlačovacím seznamem, kontrolou souhlasu u každé zprávy, DKIM vlastní domény a hlavičkami List-Unsubscribe a List-Unsubscribe-Post podle RFC 8058. Pixel a osobní přesměrování odkazů jen se souhlasem s měřením (ADR-226, ADR-227).

Do oddílu Otevřené body mimo tým:

> Poskytovatel e-mailu, DNS odesílacích domén (SPF, DKIM, DMARC), realm `marketing` a klienti v Keycloaku, Postgres a buckety deníků Marketingu a stanovisko právníka k bodům P1 až P9 v `docs/plan/plan-marketing.md`.

## 22. Stav implementace

První část okruhu MK, větev `feat/mk1-marketing` (29. 12. 2026), ADR-240 až ADR-249 schválené vlastníkem 29. 12. 2026. Navazující krok ve větvi `feat/mk1-navazujici`, ADR-250 až ADR-256 čekají na schválení vlastníkem.

| Úkol | Stav |
|---|---|
| M1 kostra | Hotovo: `apps/marketing-api` (procesy api, public, inbound a worker z jednoho image), registr modulů s porty a architektonickými testy, kontrakt `docs/marketing/api/marketing-openapi-v0.1.yaml` (fail-closed, trasa mimo kontrakt zastaví start), vlastní Postgres s `tenant_id` a vynucenou RLS a testem izolace, sondy a metriky na portu 9000, `apps/marketing-web` s ukázkou bez backendu, image, Kustomize base a overlay, CI. Sdílené balíčky `packages/standard-webhooks` a `packages/i18n-runtime` používá Marketing i CRM, `packages/outbound-gateway` je vyčleněný z CRM a CRM ho používá (ADR-246, ADR-255). Zbývá: zapojení `packages/outbound-gateway` do Marketingu s M6, release workflow image Marketingu, OpenTelemetry, replay-cli, překlady textů za běhu, ArgoCD aplikace. |
| M1 identita | Hotovo: role a oprávnění v kontraktu, token 300 s s iat, tenant z vydavatele, realm marketing a zprostředkování identity z realmu CRM pro lokální prostředí (`tools/local/marketing`). Zbývá: Terraform realmu v prostředích (mimo tým), ruční průchod lokálního prostředí s Dockerem. |
| M2 změny CRM | Hotovo v main (kontrakt v1.53, ADR-232 až ADR-238). Navazující úpravy ve větvi `feat/mk1-navazujici` (kontrakt v1.54, ADR-250 až ADR-256): prominutí potvrzení výmazu pozastaveného klienta, upozornění adminů v aplikaci na chybějící potvrzení, `crm:privacy:participate` jen pro klienty, jazyk komunikace v importu, mapování konverze bez polí spravovaných integrací. Přehled v `docs/marketing/provoz/sladeni-s-crm.md`. Oddělení povinností u prominutí ve větvi `feat/prominuti-oddeleni-povinnosti` (kontrakt v1.55, ADR-257): prominout nesmí ten, kdo klienta pozastavil. |
| M3 konektor CRM | Hotovo s kontraktovým testem klienta proti `docs/integrace/crm-public-api.yaml` (ADR-256): webhooky se Standard Webhooks, dočtení, pořadí podle verze, sloučení, změna adresy, rekonciliace podle `updated_since` včetně oznámení výmazu, `preferred_locale`, odpověď stavu souhlasu pro konektor CRM. Ve větvi `feat/marketing-m3-m12` (kontrakt Marketingu v0.3, ADR-265 až ADR-268 schválené 31. 12. 2026): katalog polí kontaktu a leadu z veřejného API CRM načítaný workerem, mapování standardních i vlastních polí na atributy odběratele s povinným účelem a potvrzením osobního údaje, nemapovatelná pole podle minimalizace, převod typů s varováním jen s kódem, zpětná nepůsobnost, náhled dopadu jen s počty, přepočet stávajících odběratelů s auditem, jedním během a denním stropem, web Pole z CRM a atributy na detailu odběratele. Vynucení účelu atributů v segmentech a šablonách hotovo s M8 (ADR-282, ADR-283), příznak osobního údaje standardních polí bere Marketing z CRM v1.56 (ADR-281). |
| M4 souhlasy | Hotovo: účely s verzemi textů, stav, neměnné důkazy, deník souhlasů před potvrzením, přehrání po obnově s blokací odesílání, double opt-in s tlačítkem, centrum preferencí, odhlášení podle RFC 8058, odvolání za odběratele. Zbývá: import se zdrojem souhlasu, texty veřejných stránek v dalších jazycích. |
| M5 formuláře | Hotovo: editor, kód pro vložení, hostovaná stránka, skript bez cookies, CORS podle povolených původů, Origin a Referer, skryté pole, časový token, výpočetní výzva, kvóty ve Valkey, denní strop potvrzení, stejná odpověď. |
| M6 doručení | Hotovo ve větvi `feat/marketing-m6-doruceni` (kontrakt Marketingu v0.4, ADR-273 až ADR-280 čekají na schválení vlastníkem): adaptér Amazon SES v2 s vlastním podpisem SigV4 nad bránou odchozích volání, konfigurační sady transactional a bulk, tenant SES, značky zpráv, vlastní MAIL FROM v kontrole domén, hlavičky RFC 8058, Reply-To, Easy DKIM a za přepínačem vlastní podpis DKIM surové zprávy s testem tagu h=, události SES přes SNS s ověřením podpisu verze 2, certifikátu, tématu a stáří a potvrzením odběru, brána odesílání s frontou `delivery.outgoing`, deduplikací a nejistými zprávami, proudy s oddělenými kvótami nad `ValkeyQuotaStore`, rychlost podle účtu SES a politiky, nahřívání a reputace se zpomalením a zastavením, kontrola souhlasu a potlačení těsně před odesláním, stav doručení a ruční zastavení a obnovení v API, metriky, alerty s testy promtool, runbook `docs/marketing/provoz/doruceni.md`, komponenta `deploy/marketing/components/ses`. Obrazovka Stav doručení ve webu se zastavením a obnovením je ve větvi `feat/marketing-stav-doruceni` (ADR-291 čeká na schválení vlastníkem). Zbývá: účet SES a zkušební odeslání (mimo tým), pozastavení kampaně při 2 % odrazů (M8), web identity místo statického klíče. Zátěžový test hotovo s M13. |
| M12 výmaz | Hotovo: zámek, výmaz s deníkem výmazů, potvrzení do CRM, přehrání po obnově. Ve větvi `feat/marketing-m3-m12` (ADR-269 až ADR-271 schválené 31. 12. 2026): výmaz odběratele bez vazby na CRM žádostí se schválením jiným držitelem `mk:privacy:approve`, okamžitý zámek, odmítnutí propojeného odběratele s odkazem do CRM, stažení, zamítnutí s kódem, lhůta jako politika s metrikou a alertem, deník výmazů s `origin: marketing` a přehrání po obnově, web Žádosti o výmaz a žádost z detailu odběratele. Zbývá: stanovisko právníka P6 a P7. |
| M7 šablony | Hotovo ve větvi `feat/marketing-m7-sablony` (kontrakt Marketingu v0.2, ADR-258 až ADR-264 čekají na schválení vlastníkem): sdílený balíček `packages/email-templates` (strom bloků, kontrola se stejnými cestami chyb v API i webu, vykreslení do HTML e-mailu a textové verze s očekávaným výstupem v testech, výběr jazykové varianty), šablony s neměnnými verzemi, připnutím pro kampaně (port `TemplatesPort`) a uchováním podle politiky, povinná patička s identifikací odesílatele, jazyky podle politiky a balíčku povinných textů (dodaný `en`), bezpečnost bez HTML od uživatele, náhled s ukázkovými daty a s daty odběratele s auditem, testovací odeslání na ověřenou adresu přes port `EmailTransport`, editor ve webu s přetažením, náhledem desktop a mobil a verzemi, CSP webu pro náhled. Podmíněné bloky a atributy z CRM v proměnných hotovo s M8 (ADR-283). Zbývá: nahrání obrázků do vlastního úložiště (volba bucketu), další jazyky balíčků patičky (překlady za běhu nebo balíčky, revize P9), správa politiky `template_locales` ve webu. |
| M8 segmenty a kampaně | Hotovo ve větvi `feat/marketing-m8-kampane` (kontrakt Marketingu v0.5 z v0.4 a změn M8, kontrakt CRM v1.56, ADR-281 až ADR-290 schválené vlastníkem 31. 12. 2026): segment jako podmínka `@crm/conditions` bez stavu před zápisem nad poli od modulů (údaje odběratele, atributy s účelem segmentace, souhlasy, potlačení, počítaná pole zapojení `campaigns_received_30d` a `last_campaign_sent_at`), překlad na neutrální strom v balíčku a do SQL s parametry, testy vlastností shody, osobní údaj v podmínce jen jako prázdný nebo vyplněný, náhled počtu s příjemci pro účel, politiky `segment_*` a `campaign_*`, kampaně s připnutou verzí, účelem a plánováním v pásmu tenanta, snímek příjemců v okamžiku odeslání, kontrola souhlasu a potlačení při zařazení do odeslání, odeslání přes bránu odesílání M6 composerem `campaigns.message`, zrušení, přehled s počty včetně doručení, odrazů a stížností z událostí M6, proměnné z atributů s účelem personalizace a podmíněné bloky šablon, web Segmenty, Kampaně a podmínka zobrazení bloku. Zbývá: počítané pole skóre hotovo s M11, pole kliků a otevření hotová s M9, výjimka pro vlastní zákazníky v kampaních až s daty o nákupech, vlastní atributy Marketingu jako samostatný úkol. |
| M9 měření | Hotovo ve větvi `feat/marketing-m9-mereni` (kontrakt Marketingu v0.6 z v0.5 a změn M9, ADR-292 až ADR-299 čekají na schválení vlastníkem): modul `tracking`, pixel a osobní přesměrování jen u příjemce se souhlasem s měřením doplněné composerem kampaní (šablona je nenese, textová verze vede přes stejné přesměrování), kompaktní podepsané tokeny s id zprávy a pořadím odkazu klíčem odkazů tenanta s rotací, přesměrování jen na cíl uložený při složení s Referrer-Policy no-referrer (404 a 410 bez přesměrování), HEAD pro skenery, rozpoznání Apple MPP a skenerů s označením machine a suspected_bot a signály (rozsahy Apple, okno po odeslání, hromadné klikání, User-Agent, přednačtení, HEAD) jako politiky, kvóta zápisu na klíč z IP, odpojení se souhrnem bez identifikátorů po odvolání souhlasu, archivaci účelu, výmazu a uchování (`tracking_events_retention_days`, `tracking_link_retention_days`), pole zapojení `clicks_30d`, `last_click_at` a `last_open_at` pro segmenty, přehled kampaně s kliky a otevřeními se strojovými zvlášť, metriky bez osobních údajů, runbook `docs/marketing/provoz/mereni.md`. Důvod zastavení a obnovení hromadného odesílání (rozhodnutí 1. 1. 2027): kód a poznámka v těle operací, sloupce auditu `reason_code` a `note`, dialog ve webu (ADR-298). Zbývá: stanovisko P2 a P5, body za kliky ve skóre hotovo s M11, souhrnné anonymní otevření bez souhlasu se nedělá (ADR-227 bod 5). |
| M10 automatické řady | Hotovo ve větvi `feat/marketing-m10-rady` (kontrakt Marketingu v0.7 z v0.6 a změn M10, ADR-300 až ADR-309 schválené vlastníkem 1. 1. 2027): sdílený balíček `packages/sequences` (strom kroků, průchod a kontrola se stejnými cestami chyb v API i webu), modul `sequences` s koncepty a neměnnými verzemi, připnutím verzí šablon, během se snímkem verze, spouštěči (vstup do segmentu, potvrzený formulář, stav leadu a aktivita v CRM, ruční zařazení), plánovačem kroků nad indexem splatnosti se SKIP LOCKED, e-mailem bránou odesílání s deduplikací, měřením M9 jako u kampaní a Reply-To na obchodníka, čekáním na čas a na událost s lhůtou, větvením a cílem podmínkou nad poli segmentů, úkolem a poznámkou do CRM s klíčem idempotence, oknem odesílání a stropy zpráv na odběratele napříč řadami a kampaněmi v bráně, zastavením každým důvodem přes porty modulů, pozastavením a archivací s kódem důvodu v auditu, historií jen s počty a během odběratele s oprávněním a auditem, web Automatické řady s editorem, verzemi, historií a detailem běhu. Zbývá: úkol ke kontaktu bez leadu hotovo s M11 (kontrakt CRM v1.57), migrace běhů na novou verzi jen na výslovné rozhodnutí, otevření a kliky jako událost čekání nebo podmínka větvení řady, zápis skóre jako krok hotovo s M11 (zápis atributu až s vlastními atributy Marketingu), alert zpoždění kroků hotovo s M13. |
| M11 skórování a předání | Hotovo ve větvi `feat/marketing-m11-skore` (kontrakt Marketingu v0.8 z v0.7, kontrakt CRM v1.57 z v1.56, ADR-310 až ADR-319 schválené vlastníkem 1. 1. 2027): sdílený balíček `packages/scoring` (model pravidla, kontrola se stejnými cestami chyb v API i webu, rozpad), modul `scoring` s pravidly bodů jako daty, body z lidských kliků a otevření po ustálení rozpoznání skenerů, za cílové stránky, potvrzení formuláře, signály z CRM (stav leadu, převod, vznik, výhra a prohra obchodu, aktivita) a krok řady, stropy pravidel, rozpad podle poločasu denní úlohou, práh `mql_threshold` a další politiky `score_*`, přepočet z historie, historie jen s body a zdrojem, výmaz a odebrání bodů z měření po odvolání souhlasu, předání novým leadem se zdrojem marketing nebo zápisem skóre a stavu mql do polí spravovaných integrací s If-Match, outbox s odstupem, Retry-After a dead letter, zablokovaná předání s kódem a opakováním, zpětná vazba (diskvalifikace vynuluje skóre a zastaví řady, výhra vyplní `crm_won_at`), pole segmentů `score`, `score_handover` a `crm_won_at`, krok řady Zápis skóre a úkol ke kontaktu bez leadu, historie kroků řad v `sequences.step_log`. V CRM úkol ke kontaktu (`related.contact_id`) a zdroj leadu marketing. Web Skórování, editor pravidla, oddíl Skóre na detailu odběratele, runbook `docs/marketing/provoz/skore.md`. Zbývá: rozhodnutí vlastníka k bodům níže, stanovisko právníka, pole skóre v CRM a oprávnění klienta marketing (mimo tým). Alerty na předání v dead letter a zátěžový test předání hotovo s M13. |
| M13 observabilita | Hotovo ve větvi `feat/marketing-m13-provoz` (ADR-320 až ADR-325 čekají na schválení vlastníkem, kontrakt Marketingu se nemění): SLO API, veřejného hostu, odeslání, doručení událostí a předání do CRM se záznamy a alerty spalování rozpočtu, metriky s povoleným seznamem štítků, nahrazením podezřelých hodnot a stropem řad, ukazatele front brány po proudech, zpoždění kroků řad, předání do CRM, dead letter po typu, zpoždění událostí poskytovatele, nahřívání, RLS, pool databáze, Valkey a smyček workeru, trasování OpenTelemetry přes požadavek, outbox, worker a bránu odesílání s traceparent, PrometheusRule `marketing` a `marketing-slo` s anotací `runbook_url` a jednotkovými testy promtool, runbooky s oddílem pro každý alert a `docs/marketing/provoz/observabilita.md`, zátěžový test odeslání 100 000 zpráv a předání do CRM proti falešnému CRM s 429 (`docs/marketing/data/vykon-odesilani.md`) a oprava úzkého hrdla předání: volání CRM přes bránu odchozích volání se sdíleným Retry-After a 429 jako odklad bez započítání pokusu. Zbývá: rozhodnutí vlastníka k bodům v oddílu Implementace M13, Prometheus Operator, Alertmanager a sběrač OpenTelemetry v clusteru (mimo tým), měření s poskytovatelem v produkčním prostředí. |
| M14 | Nezačato. |

## Implementace M6 doručení (31. 12. 2026)

Větev `feat/marketing-m6-doruceni`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.4.yaml` (v0.3 je historická), ADR-273 až ADR-280 čekají na schválení vlastníkem. Kontrakt CRM ani `apps/api` a `apps/web` se nemění, sdílený balíček `packages/outbound-gateway` se rozšířil aditivně (limit podle rozsahu, rezervy se systémem a rozsahem, GET a čtení těla v transportu) a testy CRM zůstaly beze změny.

Body k rozhodnutí vlastníka:
- ADR-273: vlastní SigV4 místo AWS SDK a statický klíč IAM místo web identity do přesunu clusteru do AWS.
- ADR-276: lhůta `delivery_uncertain_resend_minutes` 60 minut (kratší zvyšuje riziko dvojí zprávy, delší zdrží zprávu po výpadku spojení).
- ADR-277: u výjimky pro vlastní zákazníky brána pustí každý stav kromě námitky a odvolání, zda je odběratel zákazník, musí určit segment M8 (kampaň s výjimkou se zatím odmítá, ADR-285).
- ADR-278: výchozí prahy (zpomalení 2 % odrazů a 0,1 % stížností, zastavení 5 % a 0,3 %), `reputation_min_sample` 100 a obnovení po zastavení jen ručně do stavu slowed.
- Obrazovka stavu doručení a tlačítka zastavit a obnovit ve webu Marketingu (zatím jen API).

Mimo tým: účet Amazon SES v eu-central-1 s produkčním přístupem, identity domén s Easy DKIM a vlastním MAIL FROM, konfigurační sady s událostmi včetně Send, tenant SES, téma SNS s odběrem HTTPS a politikou doručení do `provider_event_max_age_seconds`, uživatel IAM s politikou z `docs/marketing/provoz/doruceni.md` a klíčem pod `marketing/ses`, ACL Valkey pro prefix `mk:q:`, egress na `email.eu-central-1.amazonaws.com` a `sns.eu-central-1.amazonaws.com`, zkušební odeslání s kontrolou tagu h= a hodnota `SES_TENANTS` v overlay.

## Zdroje

Ověřeno 28. 12. 2026:

- [Gmail, Email sender guidelines FAQ](https://support.google.com/mail/answer/14229414?hl=en)
- [Yahoo, Sender Best Practices](https://senders.yahooinc.com/best-practices)
- [RFC 8058, Signaling One-Click Functionality for List Email Headers](https://www.rfc-editor.org/rfc/rfc8058)
- [Zákon 480/2004 Sb., konsolidované znění na webu ÚOOÚ, stav k 7. 9. 2023](https://uoou.gov.cz/media/profesional/zakon-o-nekterych-sluzbach-informacni-spolecnosti.pdf)
- [epravo.cz, Regulace obchodních sdělení podle návrhu zákona o digitální ekonomice, 30. 10. 2024](https://www.epravo.cz/top/clanky/regulace-obchodnich-sdeleni-ve-staronovem-kabate-podle-navrhu-zakona-o-digitalni-ekonomice-118675.html)
- [Právní prostor, Sněmovna schválila zákon o digitální ekonomice, 5. 11. 2026](https://pravniprostor.cz/aktuality/snemovna-schvalila-novy-zakon-ktery-ma-pomoci-k-bezpecnejsimu-on-line-prostredi)
- [Právní prostor, Změny v oblasti cookies dle novely zákona o elektronických komunikacích](https://www.pravniprostor.cz/clanky/ostatni-pravo/zmeny-v-oblasti-cookies-dle-novely-zakona-o-elektronickych-komunikacich)
- [CNIL, doporučení ke sledovacím pixelům v e-mailech](https://www.cnil.fr/sites/default/files/2026-05/recommandation_tracking_pixels_emails.pdf)
- [JD Supra, Tracking pixels in emails: the Garante's new guidelines](https://www.jdsupra.com/legalnews/tracking-pixels-in-emails-the-garante-s-1065877/)
- [Apple, Mail Privacy Protection](https://www.apple.com/legal/privacy/data/en/mail-privacy-protection/)

Neověřeno a předáno právníkovi: přesné znění § 89 odst. 3 zákona 127/2005 Sb., úplné znění čl. 5 odst. 3 a čl. 13 směrnice 2002/58/ES (EUR-Lex nešel načíst), schválené znění a účinnost zákona o digitální ekonomice, pravidla ostatních šesti zemí.

## Rozhodnutí vlastníka 29. 12. 2026 po MK1

- ADR-232 až ADR-238 a ADR-240 až ADR-249 schválené.
- CRM: prominutí potvrzení výmazu vyřazeného klienta s auditem, upozornění adminů v aplikaci na chybějící potvrzení, oprávnění crm:privacy:participate jen klientům (ne roli admin), mapování jazyka komunikace v importu, editor mapování konverze skryje pole spravovaná integrací.
- Marketing smí používat generátor typů tools/api-types.
- Další krok: převod CRM na sdílené balíčky, vyčlenění brány odchozích volání a kontraktový test klienta CRM proti veřejné části kontraktu.
- Odeslání formuláře bez JavaScriptu zůstává ve výchozím stavu povolené (allow_without_script), vypnout jde u formuláře.
- Release workflow a aplikace ArgoCD pro Marketing až s první nasaditelnou verzí s poskytovatelem e-mailu.
- Klient marketing má v CRM rozsah dat celé firmy.
- Implementace bodů CRM a dalšího kroku: větev `feat/mk1-navazujici`, kontrakt CRM v1.54, ADR-250 až ADR-256 (stav v oddílu 22).

## Rozhodnutí vlastníka k M7 (otevřené)

Návrhy z implementace šablon ke schválení: ADR-258 až ADR-264, texty patičky v angličtině (`i18n/marketing/en.json`) ke kontrole s právníkem (P9), adresa `bulk` v `MARKETING_SENDERS` po prostředích a výchozí hodnoty politik `template_*`.

## Rozhodnutí vlastníka 29. 12. 2026 po navazujících úpravách

- ADR-250 až ADR-256 schválené.
- Prominout potvrzení výmazu nesmí ten, kdo klienta pozastavil (doplní se navazujícím ADR a implementací). Implementace ve větvi `feat/prominuti-oddeleni-povinnosti`, kontrakt CRM v1.55, ADR-257 čeká na schválení vlastníkem.
- U Salesforce se jazyk komunikace převezme jen z vlastního pole zadaného v mapování, standardní pole neexistuje.
- Brána odchozích volání nesleduje přesměrování u žádného systému včetně ERP, konektor s potřebou přesměrování dostane výjimku jen samostatným ADR.
- Zmínka o verzi kontraktu CRM v kontraktu Marketingu se opraví s jeho další věcnou změnou.
- 30. 12. 2026: ADR-257 schválen, široké okno oddělení povinností přijato (při pozastavení oběma adminy prominuje třetí držitel crm:privacy:approve), pořadí kontrol 409 před 403 ponecháno.

## Implementace M3 mapování polí a M12 výmazu bez vazby na CRM (31. 12. 2026)

Větev `feat/marketing-m3-m12`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.3.yaml`, ADR-265 až ADR-271 schválené vlastníkem 31. 12. 2026. Kontrakt v0.3 je v0.2 (šablony M7) se změnami M3 a M12, verze v0.1 a v0.2 jsou historické.

- Kontrakt CRM ani `apps/api` a `apps/web` se nemění. Marketing používá operace veřejné části `GET /v1/record-fields/{entity}` a `GET /v1/custom-fields/schemas/{entity}`, které CRM už nabízí.
- Provozní postupy: `docs/marketing/provoz/mapovani-poli.md` a `docs/marketing/provoz/vymaz.md`, alert MarketingErasureRequestOverdue.
- Rozhodnuto vlastníkem 31. 12. 2026: lhůta `erasure_request_due_days` výchozí 30 dní, role se nerozdělují (výmaz i přepočet jen admin, provoz potřebuje dva adminy), příznak osobního údaje u standardních polí doplní později CRM v `x-record-fields`.

## Rozhodnutí vlastníka 31. 12. 2026 (M7, M3, M12 a poskytovatel)

- ADR-258 až ADR-264 schválené. Vlastní HTML blok nebude, podmíněné bloky přijdou s M8. CSP webu Marketingu rozšířena jen o style-src-attr 'unsafe-inline' a img-src https:.
- Výchozí politiky šablon: uchování verzí 365 dní, 20 testovacích e-mailů denně na uživatele, nejvýš 150 bloků, povolené domény obrázků zatím prázdné. Identifikace odesílatele platí pro celého tenanta, po právních subjektech až s G1.
- ADR-265 až ADR-271 schválené. CRM doplní příznak osobního údaje ke standardním polím v x-record-fields (navazující změna kontraktu CRM, seznam v Marketingu pak zanikne). Lhůta výmazu zůstává 30 dní do stanoviska právníka. Role se nerozdělují. Přepočet atributů jen admin.
- Poskytovatel e-mailu: Amazon SES eu-central-1, záloha Mailgun EU (ADR-272).
- Mimo tým: překlady patičky de, pl, es, it, kontrola anglických textů patičky právníkem (P9), skutečné odesílací adresy pro hromadné e-maily, bucket pro obrázky šablon.

### 9.6 doplnění: srovnání poskytovatelů k 31. 12. 2026

| | Amazon SES (EU) | Mailgun (EU) | SendGrid | Postmark | Brevo, Mailjet |
|---|---|---|---|---|---|
| Data v EU | ano | ano, údaje o místě si odporují | jen EU subuser s vyhrazenou IP | ne, jen USA | ano |
| DKIM 2048 | ano | ano, rotace 120 dní | ano | ne, 1024 | neověřeno |
| Podepsané webhooky | SNS s certifikátem | HMAC-SHA256 | ECDSA | ne | ne |
| Tenanti | Tenants s vlastním potlačovacím seznamem | subaccounts | subusers | streamy | Mailjet subaccounts |
| 100 000 zpráv měsíčně (USD) | 10 až 16 | 90 s vyhrazenou IP | od 89,95 | 120 až 177 (výpočet) | Brevo asi 82 až 139 |

Podpis DKIM nad List-Unsubscribe a List-Unsubscribe-Post dokumentace žádného poskytovatele výslovně nepotvrzuje, ověří se zkušebním odesláním. Standard Webhooks nepoužívá žádný. Zdroje: aws.amazon.com/ses/pricing (16. 12. 2026), docs.aws.amazon.com/ses/latest/dg/tenants.html, docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html, mailgun.com/pricing, documentation.mailgun.com (securing-webhooks, dkim_security), sinch.com/data-protection-agreement/sub-processors (18. 12. 2026), twilio.com/docs/sendgrid/data-residency/faq (17. 7. 2026), postmarkapp.com/eu-privacy, postmarkapp.com/support/article/dkim-2048-overview-and-updates (20. 10. 2025), developers.brevo.com/docs/secured-webhooks, dev.mailjet.com/docs/email-api/webhooks/webhooks-overview, scaleway.com/en/docs/transactional-email/faq.

## Implementace M8 segmenty a kampaně (31. 12. 2026)

Větev `feat/marketing-m8-kampane`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.5.yaml` (složený z v0.4 po sloučení M6 a změn M8, v0.1 až v0.4 jsou historické), kontrakt CRM `docs/api/crm-openapi-v1.56.yaml`, ADR-281 až ADR-290 schválené vlastníkem 31. 12. 2026. Kampaně odesílají jen bránou odesílání M6: snímek zařadí každého příjemce přes `DeliveryPort.submit` jako zprávu `campaigns.message` proudem bulk, obsah skládá composer kampaní a stav příjemce zapisuje vyrovnání z výsledku brány. Přehled kampaně bere doručení, odrazy, stížnosti a odmítnutí z výsledku zpráv ve frontě `delivery.outgoing` (ADR-286, ADR-287).

- CRM: příznak `personal` u každého standardního pole v `x-record-fields` a v `RecordField`, start aplikace a architektonický test hlídají chybějící příznak a shodu s `x-report-catalog` (ADR-281). Marketing seznam osobních polí ruší.
- Sdílené balíčky: `@crm/conditions` umí kontrolu bez stavu před zápisem, `toQuery` a `evaluateQuery` a pravidlo `personalValueFilters`. `@crm/email-templates` závisí na `@crm/conditions` kvůli podmínkám bloků.
- Body k rozhodnutí vlastníka rozhodl vlastník 31. 12. 2026, viz následující oddíl.

## Rozhodnutí vlastníka 31. 12. 2026 po M6 a M8

- ADR-273 až ADR-280 schválené: vlastní SigV4 bez AWS SDK, statický klíč IAM do přesunu clusteru do AWS, lhůta nejisté zprávy 60 minut, prahy reputace 2 % a 5 % odrazů, 0,1 % a 0,3 % stížností, vzorek 100, obnovení jen ručně.
- ADR-281 až ADR-290 schválené: kampaň s výjimkou pro vlastní zákazníky se odmítá do dat o nákupech z ERP nebo e-shopu, odeslání kampaně bez schválení druhou osobou (případně později politikou), vlastní atributy Marketingu jako samostatný menší úkol podle potřeby, název a IČO firmy a název obchodu bez příznaku osobního údaje a DIČ s příznakem (OSVČ posoudí právník), uchování snímků kampaní podle P5, neexistující čas při přechodu na letní čas se posune.
- Navazující úkoly: obrazovka stavu doručení ve webu Marketingu s tlačítky zastavit a obnovit, oprava výběru dávky v CRM queue.ts (materializovaný výběr se SKIP LOCKED).

## Obrazovka Stav doručení (31. 12. 2026)

Větev `feat/marketing-stav-doruceni`, kontrakt Marketingu v0.5 beze změny, ADR-291 čeká na schválení vlastníkem. Obrazovka `/delivery` ve webu Marketingu ukazuje proudy, nahřívání, reputaci s prahy z politik a odesílací domény jen v počtech a držiteli mk:delivery:manage nabízí zastavení a obnovení hromadného odesílání s potvrzovacím dialogem a If-Match.

- K rozhodnutí vlastníka: kontrakt operací zastavit a obnovit nemá tělo, dialog proto důvod nesbírá a audit nese jen uživatele a akci. Chce-li vlastník důvod v auditu, je to nová verze kontraktu s polem reason.
- Souběh vrací podle kontraktu 412 (změněná verze) a 409 jen u obnovení nezastaveného odesílání. Web obojí hlásí stejně a stav načte znovu.

## Rozhodnutí vlastníka 1. 1. 2027

- ADR-291 schválen (obrazovka Stav doručení).
- Důvod zastavení a obnovení hromadného odesílání se bude ukládat do auditu (pole reason v nové verzi kontraktu Marketingu).
- Další kroky: M9 měření a M10 automatické řady souběžně, M11 skórování po nich.

## Implementace M9 měření a důvod v auditu (1. 1. 2027)

Větev `feat/marketing-m9-mereni`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.6.yaml` (v0.5 a dřívější jsou historické), ADR-292 až ADR-299 čekají na schválení vlastníkem. Kontrakt CRM, `apps/api` ani `apps/web` se nemění. Sdílený balíček `packages/email-templates` přepisuje odkazy i v textové verzi zprávy se stejným id odkazu jako v HTML, bez přepisu je výstup beze změny.

Body k rozhodnutí vlastníka:
- ADR-294: výchozí prahy heuristik (okno 30 sekund po složení, dva různé odkazy do 2 sekund, rozsah Apple 17.0.0.0/8, seznam User-Agent) a to, že otevření z proxy Apple je strojové i u skutečného čtenáře.
- ADR-295: po odvolání souhlasu a po výmazu zůstávají v přehledu kampaně počty bez identifikátorů (souhrn), události se mažou.
- ADR-296: výchozí lhůty 395 dní pro události a 730 dní pro funkční odkazy ve starých zprávách, pak stránka s vysvětlením (stanovisko P5).
- ADR-298: výčty kódů důvodu zastavení a obnovení a odmítnutí poznámky s e-mailovou adresou nebo telefonním číslem.
- Změna operací `pauseBulkSending` a `resumeBulkSending` na povinné tělo je pro dosavadní volající nekompatibilní (kromě webu Marketingu je nevolá nic).

Pro právníka: P2 (pixel a osobní přesměrování v Česku, zda stačí souhlas s účelem tracking v podobě z formuláře a centra preferencí), P5 (lhůty uchování událostí a odkazů, souhrn bez identifikátorů po odvolání a výmazu jako anonymní údaj), P6 (počty v souhrnu mimo rozsah výmazu).

## Implementace M10 automatické řady (1. 1. 2027)

Větev `feat/marketing-m10-rady`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.7.yaml` (z v0.6 po sloučení M9 a změn M10, v0.6 a dřívější jsou historické), ADR-300 až ADR-309 schválené vlastníkem 1. 1. 2027. Kontrakt CRM, `apps/api` a `apps/web` se nemění, jen průvodce `docs/integrace/README.md` doplňuje oprávnění klienta Marketingu. Provoz je v `docs/marketing/provoz/rady.md`. Composer řad `sequences.email` doplňuje měření stejně jako composer kampaní (`TrackingPort.begin`, uvnitř `ConsentPort.mayTrack`), záznamy měření řady mají `ref_id` id řady a neodeslaná zpráva se mezi měřené nepočítá.

Rozhodnuté body (vlastník 1. 1. 2027):
- ADR-309: výchozí stropy 2 obchodní sdělení za 24 hodin a 5 za 7 dní napříč řadami a kampaněmi s odkladem místo vynechání (kampaň se u části příjemců může rozložit do dalších dní).
- ADR-303: výchozí okno odesílání pondělí až pátek 8:00 až 18:00 v pásmu tenanta, svátky zatím bez kalendáře.
- ADR-301: běžící běhy se na novou verzi nepřevádějí, převod jen výslovnou operací se samostatným ADR.
- ADR-306: úkol v CRM jde jen k leadu. Úkol ke kontaktu (`related.contact_id` v `TaskCreate`, nová verze kontraktu CRM) přijde s M11.
- ADR-304: převedený lead vždy ukončí běh jako předaný obchodníkovi, výchozí seznam ukončení v editoru je kvalifikovaný, převedený a diskvalifikovaný.
- ADR-302: formulář spouští řadu až po potvrzení double opt-in.

## Rozhodnutí vlastníka 1. 1. 2027 po M9 a M10

- 1. 1. 2027 po M9 a M10: ADR-292 až ADR-299 schválené (výchozí prahy heuristik, otevření jen orientační a rozhoduje se podle kliků, uchování 395 a 730 dní do stanoviska právníka, povinný důvod zastavení a obnovení). ADR-300 až ADR-309 schválené (stropy 2 zprávy denně a 5 týdně s odkladem, okno pondělí až pátek 8 až 18 bez svátků, běhy se na novou verzi nepřevádějí, převedený lead ukončí běh jako předaný). Úkol ke kontaktu (related.contact_id v TaskCreate, nová verze kontraktu CRM) přijde s M11.

## Implementace M11 skórování a předání do CRM (1. 1. 2027)

Větev `feat/marketing-m11-skore`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.8.yaml` (v0.7 a dřívější jsou historické), kontrakt CRM `docs/api/crm-openapi-v1.57.yaml` (v1.56 je historická), ADR-310 až ADR-319 čekají na schválení vlastníkem. Provoz je v `docs/marketing/provoz/skore.md`. V CRM přibyl úkol navázaný na kontakt (`related.contact_id`, filtr `contact_id`, sloučení a výmaz, úkoly na stránce kontaktu) a zdroj leadu marketing (třetí jmenovaná výjimka z aditivních migrací podle vzoru ADR-182, katalog událostí 0.22).

Body k rozhodnutí vlastníka (navržené výchozí řešení je v ADR):
- ADR-317: zdroj leadu marketing vyžaduje zrušení kontroly výčtu jako třetí výjimku z aditivních migrací (vzor ADR-182). Zda zdroj marketing smí zadat i uživatel, nebo jen integrační klient. Návrh: API ho přijme od kohokoli, formulář ho nenabízí.
- ADR-313: odběratel bez příjmení se nepředá (stav blocked, kód name_missing) a úloha to zkusí znovu po doplnění. Alternativa je náhradní příjmení, kterou návrh zamítá jako obezličku.
- ADR-313: po předání se skóre do CRM zapisuje znovu při změně aspoň o 10 bodů (`score_crm_sync_min_delta`), před předáním se do CRM nezapisuje nic.
- ADR-310 a ADR-311: výchozí práh 50, poločas 90 dní, otevření 0 bodů, žádná výchozí pravidla (bez pravidel skóre nevzniká), pravidla platí od založení a přepočet je jednou denně.
- ADR-314: diskvalifikace ve výchozím stavu vynuluje skóre a zastaví řady (politika `score_disqualified_action`), výhra obchodu jen vyplní `crm_won_at` a výjimku pro vlastní zákazníky v kampaních neodemyká.
- ADR-315: dosažení skóre jako spouštěč řady je vstup do segmentu s podmínkou na pole score (zpoždění do 15 minut), nový typ spouštěče nevzniká. Historie kroků řad jde do nové tabulky `sequences.step_log`, protože výčty `run_steps` nejde rozšířit aditivně.
- ADR-312: konec souhlasu s měřením smaže body z měření ve skóre.

Pro právníka: P3 (zda výhra obchodu v CRM stačí pro výjimku pro vlastní zákazníky, návrh ne), P5 (uchování historie bodů 395 dní, skóre jako souhrn bez vazby na zprávy), nový bod k profilování: skórování jako profilování podle čl. 4 bodu 4 GDPR a právní základ (oprávněný zájem s testem proporcionality, nebo souhlas), informace v zásadách a to, že předání do CRM není automatizované rozhodování podle čl. 22 (o dalším kroku rozhoduje obchodník). Dále odebrání bodů z měření po odvolání souhlasu jako dostatečné.

Mimo tým: v CRM vlastní pole `marketing_score` (number) a `marketing_status` (picklist s volbou mql) u kontaktu a leadu s vlastníkem zápisu klientem marketing (ADR-235), klientovi marketing navíc oprávnění `crm:deals:read` a odběr `deal.created` a `deal.stage_changed`, politika `scoring_landing_domains` s doménami webu.
- 1. 1. 2027 po M11: ADR-310 až ADR-319 schválené. Zdroj leadu marketing jako výjimka z aditivních migrací podle vzoru ADR-182, API ho přijme od kohokoli a formulář ho nenabízí. Předání bez příjmení se zablokuje s kódem name_missing a zopakuje po doplnění. Skóre se do CRM zapisuje až po předání a pak jen při změně aspoň o 10 bodů. Výchozí práh 50, poločas 90 dní, otevření 0 bodů, žádná výchozí pravidla, jeden přepočet denně. Diskvalifikace vynuluje skóre a zastaví řady, výhra jen vyplní crm_won_at a výjimku pro vlastní zákazníky neodemyká. Dosažení skóre spouští řadu přes segment s polem score. Zápis atributu jako krok řady přijde s vlastními atributy Marketingu. Pro právníka: skórování jako profilování a právní základ, čl. 22, uchování 395 dní (P5), výhra a výjimka pro vlastní zákazníky (P3).

## Implementace M13 observabilita, alerty, runbooky a zátěžový test (1. 1. 2027)

Větev `feat/marketing-m13-provoz`, ADR-320 až ADR-325 čekají na schválení vlastníkem. Kontrakt Marketingu ani CRM se nemění. Observabilita je v `docs/marketing/provoz/observabilita.md`, runbooky alertů v tematických dokumentech `docs/marketing/provoz/`, výsledky zátěžového testu v `docs/marketing/data/vykon-odesilani.md`. Aditivní migrace přidávají `traceparent` do `platform.outbox` a `delivery.outgoing` a částečné indexy na položky dead letter. Sdílený balíček `packages/outbound-gateway` nese nově čekání v `OutboundDeferred.waitMs` (aditivní, CRM beze změny chování).

Body k rozhodnutí vlastníka (navržené výchozí řešení je v ADR):
- ADR-320: cíle SLO. API 99,5 % a veřejný host 99,9 % jsou z plánu, nově navržené jsou transakční zprávy 99 % do 5 minut, zprávy bez selhání 99,9 %, události poskytovatele 99 % do 15 minut a předání do CRM 99 % do hodiny. Hromadné zprávy cíl zpoždění nemají. 503 `journal-unavailable` a `segment-timeout` se počítají jako chyba.
- ADR-322: `runbook_url` vede na `https://github.com/developercz/crm/blob/main/...`, tedy na soukromý repozitář s přihlášením. Alternativa je interní zrcadlo dokumentace. MarketingPublicErrors nahrazují alerty spalování rozpočtu veřejného hostu. Směrování critical na pohotovost a warning do kanálu týmu.
- ADR-323: trasování je vlastní kopie v Marketingu. Vyčlenění společného kódu s CRM do `packages/tracing` by znamenalo změnu CRM a je navržené jako samostatný krok.
- ADR-324: volání CRM jdou přes bránu odchozích volání s rozpočtem čekání 2 s a souběhem 4 na tenanta, 429 je odklad bez započítání pokusu (503 a 5xx se započítávají dál). Token z Keycloaku jde stejnou cestou.
- ADR-321: ukazatele z databáze vystavuje jen proces worker, při výpadku workeru je hlásí jen alerty cílů sběru a zastavené smyčky. Strop 200 řad na metriku.
- Outbox, inbox a odeslané zprávy v `delivery.outgoing` se nemažou a rostou bez uchování. Sběr metrik to nezatíží díky částečným indexům, lhůta uchování technických front je otevřená otázka pro samostatný ADR.

Zjištění ze zátěžového testu: brána odesílání úzkým hrdlem není, na 2 vCPU odešle 117 zpráv za sekundu při 27 dotazech do databáze na zprávu, limit účtu poskytovatele dodrží a podíl transakčních zpráv nechá volný. Úzkým hrdlem bylo předání do CRM při kvótě klienta v CRM: každá položka po 429 spotřebovala pokus a další položky dál narážely, opraveno podle ADR-324.
- 2. 1. 2027 po M13: ADR-320 až ADR-325 schválené. Cíle SLO podle ADR-320 (transakční zprávy 99 % do 5 minut, 99,9 % zpráv bez selhání, události poskytovatele 99 % do 15 minut, předání do CRM 99 % do hodiny, hromadné zprávy bez cíle zpoždění), runbook_url na repozitář GitHub s přístupem pohotovosti, critical na pohotovost a warning do kanálu týmu, rozpočet čekání 2 s a souběh 4 na tenanta pro volání CRM, metriky z databáze jen ve workeru. Další kroky: vyčlenění trasování do packages/tracing pro CRM i Marketing a uchování technických front (outbox, inbox, delivery.outgoing) samostatným ADR. Optimalizace 27 dotazů na jedno odeslání až podle měření z provozu.

## Uchování technických front (2. 1. 2027)

Větev `feat/uchovani-front`, kontrakt Marketingu `docs/marketing/api/marketing-openapi-v0.9.yaml` (v0.8 je historická), kontrakt CRM se nemění. ADR-326 až ADR-329 čekají na schválení vlastníkem. Provoz je v `docs/marketing/provoz/uchovani-front.md` a pro CRM v `docs/provoz/uchovani-front.md`.

Marketing: úloha `platform.retention` workeru maže po tenantech a po dávkách materializovanou CTE se SKIP LOCKED hotové položky outboxu a inboxu po `queue_retention_days` (výchozí 30), zprávy brány odesílání ve stavu sent, skipped a failed a události poskytovatele po `delivery_retention_days` (výchozí 90) od poslední změny zprávy, dočasné odrazy po `soft_bounce_window_days` a denní čítače potvrzení po dvou dnech. Výsledky zpráv kampaní se ve stejném příkazu přičtou do souhrnu `delivery.outgoing_summaries` bez identifikátorů, přehled kampaně po úklidu vrací stejné počty. Dead letter, čekající, odesílané a nejisté zprávy se nemažou. Metrika `marketing_retention_deleted_total`, ukazatel `marketing_retention_overdue_seconds`, alert `MarketingRetentionLagging`.

CRM: stávající úklid (ADR-61, ADR-135, `fx.daily_runs`) se převedl na dávky s rozpočtem času v úloze `platform.housekeeping` nad úložišti platformy a modulů, přibyl úklid uzavřených položek dead letter po 30 dnech (ADR-327), indexy za provozu mechanismem ADR-210, metriky a alert `CrmRetentionLagging`.

Body k rozhodnutí vlastníka (navržené výchozí řešení je v ADR):
- ADR-328: výchozí lhůty `queue_retention_days` 30 dní (7 až 365) a `delivery_retention_days` 90 dní (30 až 730). Lhůta zprávy běží od poslední změny, ne od založení.
- ADR-328: pozdní událost poskytovatele ke smazané zprávě se jen započítá jako nespárovaná a adresu nepotlačí.
- ADR-328: indexy Marketingu jdou běžnou migrací v transakci, protože Marketing nemá nasazená data. Pokud se Marketing nasadí před sloučením, potřebuje migraci mimo transakci podle ADR-210.
- ADR-327: uzavřená položka dead letter CRM se maže 30 dní po uzavření, dřívější ADR-158 ji ponechával trvale.
- ADR-329: okno opakování zápisů z Marketingu do CRM (outbox předání zhruba 16 až 33 hodin bez odkladů po 429, krok řady 72 hodin) přesahuje 24 hodin platnosti klíče idempotence CRM. Návrh: po 23 hodinách zápis automaticky neopakovat, předání do dead letter s kódem crm_idempotency_window a maximum `sequence_crm_step_timeout_hours` 23. Do rozhodnutí se nic neimplementuje.

Pro právníka: nic nového, fronty ani souhrn nenesou osobní údaje.
