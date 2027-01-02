# Threat model Marketingu (první část okruhu MK)

| Hrozba | Opatření | Kde |
|---|---|---|
| Únik dat jiného tenanta chybou dotazu | RLS vynucená i pro vlastníka, tenant jen v transakci, test prázdného výsledku bez tenanta a zápisu k cizímu tenantovi, kontrola izolace v migracích | ADR-241, `test/rls.test.ts` |
| Operace otevřená všem chybou kontraktu | fail-closed pravidla kontraktu, neznámé rozšíření a trasa mimo kontrakt zastaví start | ADR-240, `test/contract.test.ts` |
| Dlouhá relace po zakázání uživatele | token nejvýš 300 s s iat, jinak 401 a alert | ADR-242 |
| Bot zahltí formulář nebo jím rozesílá potvrzení cizím adresám | skryté pole, časový token, výpočetní výzva, kvóty na formulář a IP, denní strop potvrzení na adresu, stejná odpověď | ADR-231, ADR-249, `test/forms.test.ts` |
| Formulář z cizího webu (CSRF, zneužití) | CORS jen přesný povolený původ bez credentials, Origin nebo Referer u formuláře bez skriptu | ADR-249 |
| Zjištění, kdo odebírá | stejná odpověď pro novou, existující, potlačenou i zamčenou adresu, hledání jen přesnou adresou pro přihlášené | ADR-231 bod 4 |
| Padělaný odkaz potvrzení, preferencí nebo odhlášení | HMAC klíčem tenanta s druhem tokenu, rotace klíčů, potvrzení jen tlačítkem (POST) | ADR-241, ADR-227 bod 4 |
| Skener pošty potvrdí odběr otevřením odkazu | potvrzení je stránka s tlačítkem, GET nic nemění | `test/consent.test.ts` |
| Ztráta odhlášení po obnově ze zálohy | deník souhlasů před potvrzením, blokace odesílání do přehrání | ADR-243, `test/restore.test.ts` |
| Podvržený webhook CRM nebo poskytovatele | Standard Webhooks s tolerancí 5 minut, tajemství po tenantech, duplicita podle webhook-id | ADR-245, `test/crm.test.ts` |
| Výmaz v CRM se neprojeví v Marketingu | zámek hned z místních dat, výmaz i podle adresy, deník výmazů, potvrzení s počty a alert v CRM | ADR-244 |
| Osobní údaje v logu, metrikách a frontách | logger bez URL a těla, metriky bez id a adres, fronty jen s id, chyby jen kód | `test/observability.test.ts` |
| XSS ve veřejných stránkách a kódu pro vložení | escapování všech hodnot, CSP bez inline skriptu, styl jen podle otisku | `platform/html.ts` |
| Odebrání potlačení po stížnosti | odebrat jde jen ruční položku a jen s citlivým oprávněním | ADR-242, ADR-226 bod 5 |
| Záměna prostředí databáze | značka prostředí v databázi, neshoda zastaví migrace | `platform/migrate.ts` |
| Kompromitace procesu inbound | proces inbound nemá klíče deníků, NetworkPolicy jen do databáze | ADR-248 |
| Rozjetí klienta CRM a kontraktu CRM (chybějící událost nebo pole, výmaz se nepropíše) | kontraktový test klienta proti veřejné části kontraktu CRM v main včetně katalogu odebíratelných událostí, bez podmíněného přeskočení | ADR-256 |
| XSS nebo podvržený obsah v šabloně a v jejím náhledu | API nepřijímá HTML, jen strom uzlů s kontrolou, escapování každého textu a proměnné, proměnné jen v textu, odkazy jen https s doménou, mailto a tel, výstup bez skriptu a prvku style, náhled v iframe se sandbox bez oprávnění, vykreslovač strom znovu ověří | ADR-259, `packages/email-templates/test/templates.test.ts` |
| Měřicí pixel nebo přesměrování vložené do šablony ručně | obrázky jen z povolených domén, odkaz na veřejný host Marketingu nejde vložit, měření doplní až composer u příjemce se souhlasem s měřením | ADR-259, ADR-227 bod 5, ADR-292 |
| Otevřené přesměrování přes měřený odkaz (phishing pod doménou odesílatele) | cíl jen z `tracking.links` uložený při složení zprávy, parametry adresy se nečtou, token cíl nenese, cíl jen https (omezení v databázi i kontrola v kódu), podepsaný token na neexistující odkaz 410, neplatný 404, obojí bez přesměrování | ADR-293, `test/tracking.test.ts` |
| Padělání nebo přepis tokenu měření (cizí zpráva, jiný odkaz, jiný tenant) | HMAC-SHA256 klíčem odkazů tenanta s oddělením domény nad verzí, druhem, tenantem, id zprávy a pořadím odkazu, ověření v konstantním čase, rotace klíčů, zpráva se hledá v transakci tenanta z tokenu (RLS) | ADR-293 |
| Únik tokenu měření (Referer, logy, přeposlaný e-mail) | token nese jen pseudonymní id zprávy a pořadí odkazu, žádný osobní údaj ani cíl, 302 s Referrer-Policy no-referrer a Cache-Control no-store, logger bez URL, přeposlaný klik se zapíše u původního příjemce jen do odvolání souhlasu a lhůty uchování | ADR-293, ADR-295, ADR-296 |
| Sledování bez souhlasu | pixel a přesměrování jen se souhlasem s měřením v okamžiku složení, každá událost souhlas znovu ověří, odvolání zprávy odpojí a smaže události, IP adresa a user agent se neukládají, souhrn jen bez identifikátorů | ADR-227 bod 5, ADR-292, ADR-294, ADR-295 |
| Ověřování tokenů nebo zahlcení databáze přes pixel | pixel vrací vždy stejný obrázek, kvóta událostí na klíč z IP (nad kvótu se nezapíše, odkaz funguje), token delší než 100 znaků odmítne směrovač | ADR-293 |
| Skenery a Apple MPP zkreslí přehled, segmenty a skóre | označení machine a suspected_bot se signály, přehled a pole počítají jen lidské události, heuristiky jako politiky | ADR-294, ADR-297 |
| Osobní údaj v poznámce k zastavení odesílání v auditu jen pro přidávání | kód důvodu povinný, poznámka s e-mailovou adresou nebo telefonním číslem 422, upozornění u pole ve webu | ADR-298 |
| Obchodní sdělení bez povinných náležitostí | patička povinná při uložení, texty z balíčku jazyka varianty, bez identifikace odesílatele nejde testovací odeslání ani vykreslení pro kampaň | ADR-260, `test/templates.test.ts` |
| Změna šablony změní naplánovanou kampaň | neměnné verze bez práva UPDATE, připnutí s cizím klíčem bez kaskády | ADR-261 |
| Zneužití testovacího odeslání k rozesílání | příjemce jen ověřená adresa přihlášeného z tokenu, denní strop, potlačovací seznam, blokace odesílání | ADR-263 |
| Únik údajů odběratele přes náhled | samostatné oprávnění, audit přístupu s id odběratele, odkazy patičky bez tokenu | ADR-263 |
| Vložené styly v CSP webu kvůli náhledu | povolené jen atributy style a obrázky https, skripty a prvek style dál zakázané, test v prohlížeči pod CSP z nginx | ADR-264 |
| Podvržená událost poskytovatele (odraz, stížnost) pro potlačení nebo odvolání souhlasu | jen SignatureVersion 2, certifikát jen z sns.<region>.amazonaws.com přes bránu s allowlistem, téma z konfigurace tenanta, značka tenanta, stáří podle politiky, ověření před uložením do inboxu | ADR-275, `test/ses.test.ts`, `test/delivery-ses.test.ts` |
| Zneužití potvrzení odběru SNS k volání cizí adresy (SSRF) | SubscribeURL jen na sns.<region>.amazonaws.com s tématem tenanta, volání přes transport s ověřením veřejné adresy a bez přesměrování | ADR-275, ADR-255 |
| Únik přihlašovacích údajů AWS | klíč jen pod marketing/ses, jen proces worker, politika IAM jen na odeslání a čtení stavu, rotace 90 dní, inbound a api údaje odmítnou | ADR-273, ADR-280, `deploy/check-marketing.py` |
| Cesta k poskytovateli mimo bránu (SDK s vlastním HTTP a metadaty instance) | vlastní SigV4, volání jen přes klienta brány s allowlistem po systémech | ADR-273, `test/outbound-store.test.ts` |
| Dvojí zpráva příjemci (SES bez idempotentního klíče) | stav sending potvrzený před voláním, nejistá zpráva čeká na událost Send, klíč deduplikace ve frontě | ADR-276, `test/delivery.test.ts` |
| Obchodní sdělení bez souhlasu nebo po odhlášení | kontrola souhlasu, zámku, výmazu a potlačení těsně před odesláním v doručení (fail-closed bez kontroly souhlasu), hlavičky RFC 8058 doplní doručení | ADR-277 |
| Vložení hlavičky do e-mailu (Bcc) přes předmět nebo Reply-To | kontrola řídicích znaků, kódování RFC 2047, jen povolené vlastní hlavičky | ADR-274, `test/ses.test.ts` |
| Hlavičky odhlášení bez podpisu DKIM (příjemce jedno kliknutí nenabídne) | zkušební odeslání a přepínač na vlastní podpis s hlavičkami v h= | ADR-274 |
| Poškození reputace domény špatnou kampaní | nahřívání, automatické zpomalení a zastavení podle měr odrazů a stížností, obnovení jen citlivým oprávněním s auditem | ADR-278 |
| Prominuté potvrzení výmazu v CRM | stav `waived` Marketing přijme a výmaz přesto potvrdí, evidence v CRM tak zůstane úplná | ADR-250 |
| Marketing drží osobní údaje z CRM bez účelu | mapování jen výslovně zvolených polí s povinným účelem, osobní údaj jen s potvrzením, e-mail, telefon, volný text a jazyk nejde mapovat, neznámé pole je osobní údaj, citlivé oprávnění mk:mappings:write jen pro admina, audit bez hodnot | ADR-265, ADR-266, `test/mapping.test.ts` |
| Hodnota z CRM v logu nebo varování | nepřevedená hodnota se jen vynechá, varování nese mapování, id záznamu a kód, metrika jen výsledek a kód, náhled jen počty | ADR-267, `test/mapping.test.ts` |
| Smyčka a druhý vlastník pole spravovaného Marketingem v CRM | pole s `owner_client_id`, které smí Marketing zapsat, nejde mapovat zpět | ADR-266 bod 3 |
| Neřízené čtení celého CRM přepočtem | přepočet jen na pokyn s citlivým oprávněním, jeden naráz, denní strop politikou, kvóta klienta v CRM, audit spuštění i výsledku | ADR-268 |
| Výmaz odběratele jedinou osobou nebo zneužití výmazu | žádost a schválení jiným držitelem citlivého oprávnění, pravidlo v kódu i v omezení databáze, If-Match, odmítnutí 403 auditované u žádosti, kódy důvodů bez volného textu | ADR-269, `test/erasure-requests.test.ts` |
| Dvě žádosti o tutéž osobu v CRM a v Marketingu | odběratel propojený s CRM se v Marketingu nemaže, žádost vrací 409 s odkazem do CRM, zámek z CRM má přednost | ADR-225 bod 1, ADR-269 |
| Zpráva odběrateli během čekající žádosti | zámek hned při podání | ADR-269 bod 1 |
| Ztráta výmazu z Marketingu po obnově ze zálohy | položka deníku před potvrzením, přehrání uzavře obnovenou žádost | ADR-271, `test/erasure-requests.test.ts` |
| Žádost o výmaz zapadne | lhůta politikou, overdue v API, metrika a alert MarketingErasureRequestOverdue | ADR-270 |
| SQL injection přes podmínku segmentu | podmínka je strom JSON se schématem a statickou kontrolou, pole jen ze seznamu poskytovatelů, hodnoty jen jako parametry dotazu, převody v CASE, test s hodnotou s SQL | ADR-282, `test/segments.test.ts` |
| Rozdílný výsledek segmentu v SQL a v paměti (zpráva mimo zamýšlené příjemce) | jeden neutrální strom z balíčku, testy vlastností v balíčku i nad databází, kolace und-x-icu, okamžiky v milisekundách | ADR-282 |
| Zahlcení databáze náhledem nebo snímkem | strop uzlů, hloubky a seznamu, strop času dotazu politikou, strop náhledů na uživatele, strop příjemců kampaně | ADR-284, ADR-286 |
| Atribut použitý mimo účel z mapování | segment jen atributy s účelem segmentace, šablona jen s personalizací, vynucení i při vykreslení a před snímkem | ADR-266 bod 3, ADR-282, ADR-283 |
| Hodnota osobního údaje v uložené podmínce | osobní pole jen is_empty a is_not_empty v segmentu i v podmínce bloku | ADR-282 bod 4 |
| Zpráva odhlášenému nebo potlačenému mezi snímkem a odesláním | brána odesílání M6 ověří souhlas (`ConsentPort.mayReceive`), potlačení, zámek a výmaz těsně před odesláním každé zprávy | ADR-277, ADR-286 bod 4, `test/campaigns.test.ts` |
| Dvojí odeslání téže zprávy | zpráva kampaně je ve frontě `delivery.outgoing` s id příjemce a jedinečným `dedupe_key`, nejistou zprávu brána znovu pošle až po lhůtě | ADR-276, ADR-286 |
| Únik údajů odběratelů přes kampaň | snímek, fronta i přehled jen s id a počty, audit bez adres a obsahu | ADR-287, ADR-289 |
| Zrušená kampaň dál odesílá | zrušení zruší čekající příjemce, composer pro zrušenou kampaň zprávu nesloží | ADR-286 bod 6 |
| Dvojí e-mail řady po pádu podu | klíč deduplikace z id běhu a kroku ve frontě brány v téže transakci jako stav běhu, krok ve stromu proběhne nejvýš jednou, lease běhu | ADR-300, ADR-303, `test/sequences.test.ts` |
| E-mail řady odhlášenému, potlačenému, zamčenému nebo vymazanému | posluchači v transakci změny zastaví běh, kontrola před každým krokem a v bráně těsně před odesláním (fail-closed) | ADR-304, `test/sequences.test.ts` |
| Dvojí úkol v CRM po opakování | klíč idempotence z id běhu a kroku, síť mimo transakci, po lhůtě konec kroku bez dalších pokusů | ADR-306, `test/sequences.test.ts` |
| Údaje odběratele v CRM nebo v logu z kroku řady | texty úkolu a poznámky jsou pevné bez proměnných, historie a metriky jen s kódy, adresa obchodníka jen v kopii uživatelů CRM, ne ve frontě | ADR-300, ADR-305, ADR-306 |
| Zahlcení příjemců zprávami z řad a kampaní | okno odesílání a strop zpráv na odběratele za den a týden v bráně napříč řadami a kampaněmi | ADR-303, ADR-309 |
| Únik údajů odběratelů přes historii řady | přehled jen s počty, běhy odběratele jen s oprávněním mk:sequences:runs_personal a auditem přístupu | ADR-305 |
| Změna řady změní běžící běhy | neměnné verze bez práva UPDATE, běh drží verzi, připnutí verzí šablon | ADR-301 |
| Body za klik skeneru nebo za otevření proxy | body z měření jen po ustálení rozpoznání a jen za událost human, body za otevření omezuje politika s výchozí nulou | ADR-310, `test/scoring.test.ts` |
| Dvojí lead v CRM nebo dvojí body po opakování | klíč idempotence předání z odběratele a pořadí, klíče zdroje v historii bodů s jedinečným indexem | ADR-310, ADR-313, `test/scoring.test.ts` |
| Přepsání změny obchodníka v CRM | Marketing zapisuje jen pole spravovaná integrací s If-Match, uživatel je zapsat nemůže, při 412 dočtení a nový zápis | ADR-235, ADR-313 |
| Profil odběratele v historii skóre | historie jen s body a zdrojem bez zprávy a odkazu, detail jen s mk:scoring:read_personal a auditem, výmaz smaže, odvolání souhlasu s měřením odebere body z měření, uchování politikou | ADR-312 |
| Zahlcení CRM zápisy skóre | zápis až po předání a při změně aspoň o politiku, slévání podle příznaku, outbox s odstupem a Retry-After | ADR-313 |
| Plánovač řad zatěžuje databázi s počtem běhů | výběr jen splatných běhů nad částečným indexem materializovanou CTE, vstup do segmentu po stránkách se stropem času dotazu | ADR-302, ADR-303 |
| Osobní údaj nebo identifikátor v metrikách a jejich neomezená kardinalita | povolený seznam klíčů štítků, nahrazení hodnoty mimo tvar kódu, UUID, IP a URL hodnotou invalid, strop 200 řad na metriku, ukazatele bez štítku tenanta | ADR-321, `test/metrics-allowlist.test.ts` |
| Adresa, token formuláře nebo id tenanta ve stopách OpenTelemetry | ruční instrumentace s povoleným seznamem atributů, šablona trasy místo URL, dotaz jen jako operace a tabulka, odchozí volání jen hostitel a port, baggage se nepřijímá | ADR-323, `test/tracing.test.ts` |
| Tichá ztráta izolace tenantů změnou v databázi mezi nasazeními | ukazatel marketing_db_rls_problems a alert critical MarketingDbRlsViolation | ADR-241, ADR-322 |
| Zahlcení CRM předáním a ztráta předání při omezení kvóty | volání CRM přes bránu odchozích volání se sdíleným Retry-After a RateLimit, 429 jako odklad bez započítání pokusu | ADR-324, `perf/handover.perf.ts` |

Otevřené: kontrola přístupnosti veřejných stránek v prohlížeči.
