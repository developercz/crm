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
| Měřicí pixel nebo přesměrování vložené do šablony ručně | obrázky jen z povolených domén, odkaz na veřejný host Marketingu nejde vložit, měření doplní až odesílání se souhlasem | ADR-259, ADR-227 bod 5 |
| Obchodní sdělení bez povinných náležitostí | patička povinná při uložení, texty z balíčku jazyka varianty, bez identifikace odesílatele nejde testovací odeslání ani vykreslení pro kampaň | ADR-260, `test/templates.test.ts` |
| Změna šablony změní naplánovanou kampaň | neměnné verze bez práva UPDATE, připnutí s cizím klíčem bez kaskády | ADR-261 |
| Zneužití testovacího odeslání k rozesílání | příjemce jen ověřená adresa přihlášeného z tokenu, denní strop, potlačovací seznam, blokace odesílání | ADR-263 |
| Únik údajů odběratele přes náhled | samostatné oprávnění, audit přístupu s id odběratele, odkazy patičky bez tokenu | ADR-263 |
| Vložené styly v CSP webu kvůli náhledu | povolené jen atributy style a obrázky https, skripty a prvek style dál zakázané, test v prohlížeči pod CSP z nginx | ADR-264 |
| Prominuté potvrzení výmazu v CRM | stav `waived` Marketing přijme a výmaz přesto potvrdí, evidence v CRM tak zůstane úplná | ADR-250 |

Otevřené: výmaz odběratele bez vazby na CRM se schválením (M12), brána odchozích volání (M6), OpenTelemetry v Marketingu, kontrola přístupnosti veřejných stránek v prohlížeči, nahrání obrázků šablon do vlastního úložiště s kontrolou typu (bez SVG).
