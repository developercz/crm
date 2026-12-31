# Testovací scénáře UI pro ruční průchod

Scénáře pro ruční proklikání hlavních úloh pilotu v lokálním prostředí (`docs/provoz/lokalni-prostredi.md`). Každý scénář uvádí přihlášeného uživatele, kroky a očekávaný výsledek. Data pocházejí ze seedu, názvy záznamů v krocích odpovídají `tools/local/src/data.ts`. Heslo všech uživatelů je `LOCAL_USER_PASSWORD` z `.env.local`.

Scénáře mění data. Pro opakovaný průchod od začátku slouží `tools/local/reset.sh`. Pro souběžné přihlášení dvou uživatelů použijte dvě okna prohlížeče v anonymním režimu nebo dva různé prohlížeče, relace je v sessionStorage okna.

Stav 22. 12. 2026: lokální prostředí s aktuální main ověřené od prázdných svazků přes seed po automatický průchod `pnpm --filter @crm/local smoke` (23 z 23). Ten pokrývá přihlášení, hlavní seznamy, rozsah dat, přílohu, frontu schvalování, právní kontrolu (3.7 a 3.9 jen zobrazení), upozornění (18.1 a 18.2), moduly (13.1), import (16.0) a odpověď 429 (17.2 nasimulovanou). Ruční scénáře níže zůstávají k proklikání.

Výsledek zapisujte do sloupce „Výsledek“ v kopii tabulky na konci dokumentu. Odchylku popište krokem, očekávaným a skutečným výsledkem a snímkem obrazovky.

## 0. Přihlášení a odhlášení

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 0.1 | ondrej.obchodnik | Otevřít http://localhost:8080, přihlásit se na stránce Keycloaku. | Přesměrování na přihlášení Keycloaku v češtině, po přihlášení návrat na pohled Firmy. V liště jméno Ondřej Obchodník. |
| 0.2 | ondrej.obchodnik | Zadat špatné heslo. | Keycloak ohlásí neplatné údaje, do CRM se nedostane. |
| 0.3 | ondrej.obchodnik | Po přihlášení nechat stránku otevřenou 6 minut, pak otevřít Obchody. | Seznam se načte bez nového přihlášení. Token se obnoví tiše, přístupový token platí 5 minut (ADR-152). |
| 0.4 | ondrej.obchodnik | Otevřít přímo http://localhost:8080/deals v novém okně bez přihlášení. | Přihlášení přes Keycloak a návrat na Obchody. |
| 0.5 | ondrej.obchodnik | Nabídka profilu, Odhlásit. | Odhlášení i v Keycloaku, návrat na CRM a nové přihlášení vyžaduje heslo. |

## 1. Leady a konverze

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 1.1 | ondrej.obchodnik | Leady, výchozí pohled. | Jen vlastní leady a leady bez vlastníka (Dana Fialová, Emil Kolář), ne leady Simony (ADR-104). |
| 1.2 | ondrej.obchodnik | + Nový, Lead: příjmení Zkušební, firma Test s.r.o., zdroj Web, vlastník sebe. Uložit. | Lead ve stavu Nový s lhůtou první reakce 24 h od vytvoření (ADR-105). |
| 1.3 | ondrej.obchodnik | Otevřít lead Adam Říha, zapsat hovor v panelu Aktivity. | Stav se sám změní na Kontaktovaný (ADR-44), hovor je na časové ose. |
| 1.4 | ondrej.obchodnik | Lead Libor Vlček (Kvalifikovaný), Konvertovat: nová firma, nový kontakt, obchod s částkou 120 000 CZK. | Vznikne firma, kontakt a obchod v pipeline Prodej ve fázi Kvalifikace. Lead je Konvertovaný a nejde upravit. |
| 1.5 | simona.prodejni | Lead Magda Konečná (Kvalifikovaný, dokončený předprodej), Konvertovat s obchodem. | Předprodej se přenese na obchod (ADR-73). Na stránce obchodu je brána Nabídka splněná. |
| 1.6 | ondrej.obchodnik | Lead Klára Hájková, Diskvalifikovat bez důvodu, pak s důvodem Mimo cílový segment. | Bez důvodu formulář nepustí. S důvodem je lead Diskvalifikovaný, důvod je z číselníku včetně vlastní položky ze seedu. |
| 1.7 | ondrej.obchodnik | Lead Olga Růžičková (Diskvalifikovaný), Znovu otevřít. | Lead je znovu Nový (ADR-69). |
| 1.8 | radek.ctenar | Otevřít libovolný lead. | Žádná tlačítka pro změnu, konverzi ani diskvalifikaci. |
| 1.9 | vera.servisni | Hledat v navigaci Leady. | Oblast Leady není, přímá adresa /leads skončí hláškou o oprávnění. |

## 2. Obchody a pipeline

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 2.1 | ondrej.obchodnik | Obchody, přepnout na tabuli. | Sloupce fází pipeline Prodej s vlastními obchody Ondřeje, částky a součty sloupců. |
| 2.2 | ondrej.obchodnik | Obchod Pokladní systém pro prodejny, v pruhu fází kliknout Analýza potřeb. | Přechod projde, pravděpodobnost 25 % a záznam v historii (ADR-40). |
| 2.3 | ondrej.obchodnik | Stejný obchod, pokus o fázi Nabídka. | Odmítnuto, chybí brána Předprodej (ADR-49). Pruh fází bránu ukazuje předem (ADR-119). |
| 2.4 | ondrej.obchodnik | Stejný obchod, návrat do Kvalifikace. | Návrat projde bez kontroly bran (ADR-39). |
| 2.5 | ondrej.obchodnik | Obchod Správa klientů agentury, Uzavřít jako prohraný bez důvodu, pak s důvodem Nedostatek rozpočtu. | Bez důvodu nejde. S důvodem a datem je obchod Prohraný, kategorie forecastu closed. |
| 2.6 | ondrej.obchodnik | Prohraný obchod Skladová evidence vinařství, hledat Znovu otevřít. | Akce není, obchodník nemá crm:deals:reopen (ADR-41). |
| 2.7 | marketa.manazerova | Obchod Skladová evidence vinařství, Znovu otevřít do Analýza potřeb s důvodem. | Obchod je otevřený, uzavírací údaje vynulované, v historii znovuotevření (ADR-84). |
| 2.8 | simona.prodejni | Obchod Webový obchod s tiskovinami (Vyhráno). | Skutečná částka 140 000 CZK rovná částce obchodu a datum uzavření (ADR-91). |
| 2.9 | simona.prodejni | Obchod Servisní podpora na rok 2027, Změnit pipeline na Prodej, fáze Kvalifikace, s důvodem. | Obchod je v pipeline Prodej. Výběr nabízí jen fáze bez bran (ADR-87). |
| 2.10 | ondrej.obchodnik | Vytvořit obchod přímo ve fázi Nabídka. | Formulář nabízí jen fázi bez bran, jinak API odmítne (ADR-72). |

## 3. Brány a předprodej

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 3.1 | ondrej.obchodnik | Obchod Pokladní systém pro prodejny, Spustit podproces Předprodej. | Podproces ve fázi Analýza, řešitel Petr Technik podle definice, lhůta 72 h. |
| 3.2 | petr.technik | Ke zpracování, záložka Moje. | Předprodej obchodu Pokladní systém pro prodejny a Integrace výroby s ERP a předprodej leadu Irena Šimková. |
| 3.3 | petr.technik | Otevřít předprodej obchodu Pokladní systém pro prodejny, posunout do Dokončeno. | Stav Dokončeno. Petr vidí detail obchodu přes výjimku řešitele, v seznamu Obchody ho nevidí (ADR-99). |
| 3.4 | ondrej.obchodnik | Obchod Pokladní systém pro prodejny, fáze Nabídka. | Přechod projde, brána splněná. |
| 3.5 | ondrej.obchodnik | Spustit předprodej s řešitelem sebe sama (pokud formulář výběr nabízí). | Odmítnuto, vlastník nesmí být řešitelem (ADR-97). |
| 3.6 | petr.technik | Předprodej obchodu Integrace výroby s ERP, Zamítnout s komentářem. | Stav Zamítnutý, brána Nabídka zůstává nesplněná. |
| 3.7 | ondrej.obchodnik | Obchod Zálohování a obnova dat (Vyjednávání, běžící právní kontrola), fáze Smlouva. | Odmítnuto, brána Právní kontrola je rozpracovaná (ADR-72). |
| 3.8 | ondrej.obchodnik | Stejný obchod, Přílohy, archivovat Smlouva Zálohování a obnova dat.pdf. | Odmítnuto, verzi posuzuje běžící právní kontrola (ADR-63). |
| 3.9 | lucie.pravnikova | Po přihlášení zkontrolovat navigaci. Ke zpracování, záložka Moje role, právní kontrola obchodu Zálohování a obnova dat, v části Posuzovaná smlouva stáhnout smlouvu, otevřít obchod, posunout do Podpis mimo CRM a pak do Dokončeno. Potom znovu otevřít obchod. | Lucie má jen roli legal. Po přihlášení začíná v Ke zpracování, navigace nabízí jen Ke zpracování a Obchody a seznam Obchody je prázdný. Úkol je ve frontě role legal, záložka Moje ho neukazuje. Smlouva se stáhne a obchod otevře přes výjimku člena fronty (ADR-99). Definice nemá fázi podpisu přes DocuSign, obě fáze posune Lucie ručně z fronty role legal, protože obchod nevlastní (ADR-97, ADR-144, ADR-174). Ondřej jako vlastník ani Simona s rolí sales záložku Moje role nemají, protože role sales nemá citlivé oprávnění crm:processes:queue (ADR-175). Obchod otevřený z kontroly ukáže jen souhrn, pruh fází a podrobnosti s textem, že ho Lucie vidí jen jako řešitelka, bez záložek, podprocesů, akcí a chybových hlášek. Po posunu do Dokončeno stránka oznámí, že podproces už neřeší a není pro ni dostupný, bez chyby a bez historie. Obchod otevřený později (například z Nedávno zobrazených) ukáže Přístup skončil. |
| 3.10 | ondrej.obchodnik | Obchod Zálohování a obnova dat, fáze Smlouva. | Přechod projde, brána Právní kontrola splněná. |
| 3.11 | alena.adminova | Nastavení, Definice podprocesů, Právní kontrola, přidat fázi s dokončením podpisem smlouvy a uložit. | Odmítnuto, fázi podpisu lze použít jen se zapnutým konektorem DocuSign (ADR-144). |

## 4. Schválení slevy na více úrovních

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 4.1 | simona.prodejni | Obchod Rezervační portál hotelu: ceníková částka 300 000, částka 255 000, sleva 15 %. Detail schválení slevy. | Požadovaná úroveň 1, schvalovatelka Markéta Manažerová, stav čeká. |
| 4.2 | simona.prodejni | Pokus o fázi Vyjednávání. | Odmítnuto, brána schválení slevy nesplněná. |
| 4.3 | marketa.manazerova | Ke zpracování, schválení obchodu Rezervační portál hotelu, Schválit. | Schváleno. Simona může přejít do Vyjednávání. |
| 4.4 | richard.reditel | Ke zpracování, schválení obchodu Licence CAD pro konstrukci (sleva 25 %). | Úroveň 1 schválila Markéta, úroveň 2 čeká na Richarda. Po schválení je stav Schváleno. |
| 4.5 | alena.adminova | Ke zpracování, záložka Moje role, schválení obchodu Výrobní linka a sledování šarží (sleva 35 %). | Úrovně 1 a 2 schválené, úroveň 3 ve frontě role admin. Alena ji schválí. |
| 4.6 | ondrej.obchodnik | Obchod Výrobní linka a sledování šarží, změnit částku na 640 000. | Schválení se synchronně zneplatní (ADR-65) a brána Vyjednávání je znovu nesplněná. |
| 4.7 | ondrej.obchodnik | Ve schválení svého obchodu hledat tlačítko Schválit. | Není, vlastník nerozhoduje (ADR-76). |
| 4.8 | simona.prodejni | Obchod Objednávky pro restaurace bez slevy, spustit schválení slevy. | Odpověď, že schválení není potřeba, brána je splněná (ADR-72). |
| 4.9 | alena.adminova | Nastavení, Pravidla slev. | Tři úrovně ze seedu, maržová podmínka není dostupná, funkce margin_rules nejde zapnout (ADR-155). |

## 5. Pozastavení obchodu

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 5.1 | simona.prodejni | Obchod Věrnostní program lékárny. | Pozastaveno do data za 30 dní s důvodem, kategorie forecastu omitted (ADR-48). Pruh fází je zablokovaný. |
| 5.2 | simona.prodejni | Prodloužit pozastavení o 14 dní. | Nové datum obnovení, záznam v historii (ADR-84). |
| 5.3 | simona.prodejni | Obnovit obchod. | Obchod je aktivní, fáze jde měnit. |
| 5.4 | ondrej.obchodnik | Vyhraný obchod Řízení zakázek na stavbách, hledat Pozastavit. | Akce není, uzavřený obchod nejde pozastavit (ADR-69). |

## 6. Úkoly a aktivity

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 6.1 | simona.prodejni | Úkoly. | Úkol Ověřit počet vozidel ve flotile je po termínu a zvýrazněný. |
| 6.2 | ondrej.obchodnik | Obchod Pokladní systém pro prodejny, panel Úkoly, Nový úkol na zítra. Pak ho označit jako splněný a vrátit. | Úkol vznikne, přiřazený autorovi, stav se mění oběma směry. |
| 6.3 | petr.technik | Úkoly. | Úkol Ověřit technické přílohy smlouvy, který mu založil Ondřej. Lucie s rolí legal Úkoly v navigaci nemá (ADR-174). |
| 6.4 | ondrej.obchodnik | Firma Strojírny Bystřice a.s., časová osa, Zapsat schůzku. | Schůzka na časové ose firmy s datem a předmětem. |
| 6.5 | marketa.manazerova | Firma Klinika Zdravý krok s.r.o. | Hovor Kontrolní hovor po roce a úkol Roční schůzka s klientem. |

## 7. Přílohy

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 7.1 | ondrej.obchodnik | Obchod Zálohování a obnova dat, Přílohy, stáhnout Smlouva Zálohování a obnova dat.pdf. | Soubor se stáhne přímo z úložiště na localhost:8082 a otevře jako PDF. |
| 7.2 | ondrej.obchodnik | Firma Strojírny Bystřice a.s., nahrát libovolný soubor do 100 MB. | Nahrání s průběhem, příloha ve verzi 1, stáhnout jde hned. |
| 7.3 | ondrej.obchodnik | Stejný dokument, nahrát novou verzi. | Verze 2, starší verze dostupná v historii verzí. |
| 7.4 | ondrej.obchodnik | Archivovat přílohu. | Příloha zmizí ze seznamu, je vidět jen s volbou archivovaných. |
| 7.5 | radek.ctenar | Firma Strojírny Bystřice a.s., Přílohy. | Seznam a stažení ano, nahrání a archivace ne. |
| 7.6 | alena.adminova | Nastavení, Audit, filtrovat podle přílohy. | Každé vydání odkazu ke stažení je v auditu (ADR-106). |
| 7.7 | ondrej.obchodnik | Kontakt první osoby firmy Strojírny Bystřice a.s., karta Přílohy. | Vizitka jako příloha kontaktu, stažení jde. |
| 7.8 | ondrej.obchodnik | Stejný kontakt, Aktivity, poznámka Zápis z prohlídky linek. | U poznámky soubor Zápis z prohlídky.txt s velikostí, kliknutí ho stáhne z úložiště. |
| 7.9 | ondrej.obchodnik | Stejný kontakt, Přidat poznámku, vyplnit předmět, Přidat soubor, vybrat dva soubory, jeden odebrat, Uložit. | Poznámka na časové ose a u ní jen ponechaný soubor. Soubor se nahraje až po uložení poznámky. |
| 7.10 | ondrej.obchodnik | Poznámka bez souboru, Přiložit soubor. | Soubor se přidá k existující poznámce. Stejně se nahraje soubor, který se při zápisu poznámky nenahrál. |
| 7.11 | radek.ctenar | Stejný kontakt, Aktivity. | Přílohy poznámek vidí a stáhne, Přiložit soubor ani Přidat soubor nemá. |
| 7.12 | ondrej.obchodnik | Lead libovolný, karta Přílohy, nahrát soubor. Pak firma Strojírny Bystřice a.s. v šířce okna 320 px. | Příloha leadu ve verzi 1. Na úzké obrazovce se tabulky posouvají uvnitř karty, stránka nemá vodorovný posuvník. |
| 7.13 | ondrej.obchodnik | Kontakt z 7.7, Aktivity, poznámka Zápis z prohlídky linek, Přehrát u Hlasová poznámka po prohlídce.wav. | Zazní krátký tón. Vydání odkazu je v auditu (7.6). |
| 7.14 | ondrej.obchodnik | Stejný kontakt, Přidat poznámku, Nahrát hlasovou poznámku, povolit mikrofon, pár vteřin mluvit, Zastavit nahrávání, přehrát náhled, Přidat k poznámce, Uložit. Totéž v Safari. | Běží čas nahrávání, náhled přehraje nahrávku, po uložení je u poznámky soubor .webm (Safari .webm nebo .m4a podle verze) a Přehrát ho přehraje. |
| 7.15 | ondrej.obchodnik | Přidat poznámku, nahrát, Zahodit nahrávku. Pak nahrát a nechat dialog bez přidání. | Po zahození nic nezůstane a mikrofon zhasne. Uložit je zakázané, dokud nahrávka není přidaná nebo zahozená. |
| 7.16 | ondrej.obchodnik | V prohlížeči zakázat mikrofon pro adresu CRM, Nahrát hlasovou poznámku. | Hláška, že prohlížeč nemá povolený mikrofon. |
| 7.17 | alena.adminova | Nastavení, Politiky, Nejdelší hlasová poznámka na 10 s. Pak jako ondrej.obchodnik nahrávat déle. | Nahrávání se po 10 s samo zastaví s hláškou o nejdelší délce. |

## 8. Globální hledání

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 8.1 | ondrej.obchodnik | Ctrl+K (na Macu Cmd+K), napsat „strojir“. | Firma Strojírny Bystřice a.s., hledání bez diakritiky a od začátku slov (ADR-112). |
| 8.2 | ondrej.obchodnik | Hledat „99000101“. | Firma Pekárna U Mlýna podle IČO na prvním místě. |
| 8.3 | ondrej.obchodnik | Hledat „Hotel Pod Skalou“. | Firma Simony se neukáže, je mimo rozsah dat obchodníka. |
| 8.4 | marketa.manazerova | Hledat „Hotel Pod Skalou“. | Firma i obchod týmu se najdou. |

## 9. Uložené pohledy

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 9.1 | ondrej.obchodnik | Obchody, výběr pohledu Moje otevřené obchody. | Filtr stav otevřený a vlastník Ondřej. |
| 9.2 | simona.prodejni | Obchody, výběr pohledu. | Sdílený pohled Otevřené obchody týmu Prodej je dostupný, soukromý pohled Ondřeje ne. |
| 9.3 | simona.prodejni | Leady, upravit filtr a Uložit pohled jako soukromý s názvem Web leady. | Pohled je v nabídce po znovunačtení stránky. |
| 9.4 | simona.prodejni | Uložit pohled jako sdílený pro tým. | Volba sdílení není nebo API odmítne, sdílený pohled zakládá držitel crm:settings:admin. |

## 10. Deduplikace a sloučení

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 10.1 | alena.adminova | Duplicity. | Dva kandidáti: firma Strojírny Bystřice, a. s. proti Strojírny Bystřice a.s. a kontakt Jana Kovářová se stejným e-mailem. |
| 10.2 | alena.adminova | Kandidát kontaktu, Sloučit, přeživší původní kontakt. | Duplicitní kontakt je sloučený, jeho telefon doplněný do přeživšího, přesměrování na přeživší záznam (ADR-68, ADR-82). |
| 10.3 | alena.adminova | Kandidát firmy, Propojit bez sloučení. | Vazba záznamů viditelná na obou firmách (ADR-79). |
| 10.4 | ondrej.obchodnik | Otevřít /duplicates. | Bez přístupu, chybí crm:dedupe:decide. |

## 11. Výmaz osobních údajů se schválením druhou osobou

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 11.1 | alena.adminova | Kontakt Miroslav Kapr (Rybářství Hladina), Žádost o výmaz, důvod a odkaz na tiket TEST-1. | Žádost Ke schválení, kontakt je zamčený a úprava vrací konflikt (ADR-83). |
| 11.2 | alena.adminova | Nastavení, Soukromí, otevřít vlastní žádost. | Alena vidí jen Stáhnout žádost, schválit nemůže (ADR-59). |
| 11.3 | bohumil.spravce | Nastavení, Soukromí, Schválit výmaz. | Průběh po modulech skončí Dokončeno. Kontakt je anonymizovaný, jméno a e-mail jsou nahrazené. |
| 11.4 | alena.adminova | Lead Emil Kolář, Žádost o výmaz, potom Stáhnout žádost. | Žádost Stažená, lead je odemčený. |
| 11.5 | marketa.manazerova | Kontakt libovolný, hledat Žádost o výmaz. | Akce není, chybí crm:privacy:request. |

## 12. Nastavení rolí a politik

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 12.1 | alena.adminova | Nastavení, Role a oprávnění, role manager: přidat crm:audit:read (citlivé) s důvodem. | Vznikne žádost čekající na schválení, oprávnění zatím neplatí (ADR-78). |
| 12.2 | bohumil.spravce | Role a oprávnění, žádost od Aleny, Schválit. | Změna platí. Markéta po znovunačtení vidí v Nastavení Audit. |
| 12.3 | alena.adminova | Role sales: odebrat crm:leads:reopen (necitlivé) s důvodem. | Změna platí hned. Ondřej po znovunačtení nevidí u diskvalifikovaného leadu Znovu otevřít. |
| 12.4 | alena.adminova | Nastavení, Politiky, deal_reopen_enabled vypnout s důvodem. | Markéta nemůže znovu otevřít uzavřený obchod, změna platí do několika sekund (ADR-62, ADR-136). |
| 12.5 | alena.adminova | Politiky, lead_first_response_hours na 4. Založit nový lead. | Nový lead má lhůtu 4 h, existující leady se nezmění (změna nepůsobí zpětně). |
| 12.6 | alena.adminova | Nastavení, Organizace. | Týmy a hierarchie ze seedu s platností od 1. 1., přidat Simoně nového nadřízeného od zítřka. |
| 12.7 | alena.adminova | Nastavení, Audit, filtr výsledek odmítnuto. | Odmítnutí 403 z předchozích scénářů jsou v auditu (ADR-149). |

## 13. Moduly a funkce

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 13.1 | alena.adminova | Nastavení, Moduly a funkce. | Seznam modulů, jádro (core, deals, leads, processes, dedupe) a platformní moduly vypnout nejde (ADR-155). |
| 13.2 | alena.adminova | Vypnout modul Úkoly s důvodem. | Oblast Úkoly zmizí z navigace do několika sekund, API úkolů vrací 503 (ADR-137). |
| 13.3 | ondrej.obchodnik | Znovu načíst stránku. | Úkoly v navigaci nejsou, panel Úkoly na stránce obchodu se neukáže. |
| 13.4 | alena.adminova | Zapnout modul Úkoly. | Úkoly jsou zpět včetně dat. |
| 13.5 | alena.adminova | Funkce margin_rules. | Vypínač je zablokovaný s vysvětlením, chybí nákupní ceny z ERP. |

## 14. Jazyk

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 14.1 | alena.adminova | Nastavení, Jazyky, přidat jazyk en-US. | Jazyk je v seznamu, zatím bez překladů. |
| 14.2 | alena.adminova | Editor překladů en-US, přeložit několik textů navigace, uložit. | Uložení projde bez nasazení (ADR-96, ADR-108). |
| 14.3 | ondrej.obchodnik | Nabídka profilu, Jazyk, English. | Přeložené texty v angličtině, nepřeložené ve zdrojové češtině. Data a částky formátované podle jazyka. |
| 14.4 | alena.adminova | Pipeline Prodej, překlad názvu fáze Nabídka do en-US. | Ondřej v angličtině vidí přeložený název fáze (pole _translations). |

## 15. Stav uživatele z Keycloaku

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 15.1 | admin Keycloaku | http://localhost:8081/admin, realm crm, Users, simona.prodejni, vypnout Enabled. | Simona se do CRM znovu nepřihlásí, otevřená relace ztratí přístup nejpozději do 5 minut (ADR-152). |
| 15.2 | marketa.manazerova | Po minutě (lokální interval synchronizace 60 s) změnit vlastníka obchodu na Simonu. | Simona není mezi aktivními uživateli, API odmítne neaktivního vlastníka (ADR-138). |
| 15.3 | marketa.manazerova | Obchody, filtr záznamů neaktivních vlastníků. | Obchody Simony jsou ve frontě pro přeřazení (ADR-150). |
| 15.4 | admin Keycloaku | Zapnout Simonu znovu. | Po další synchronizaci je Simona aktivní. |

## 16. Import dat nad ukázkou

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 16.0 | alena.adminova | Lokální prostředí, Nastavení, Import dat, pak Mapování a spuštění u zdroje HubSpot. | HubSpot i Salesforce ve stavu Vypnutý v nasazení. Detail zdroje říká, že zdroj není zapnutý v konfiguraci nasazení a zapnutí spravuje provoz. Aplikace nespadne a nic neukazuje jako chybu serveru. |

Import potřebuje skutečný zdroj s tokenem, lokální prostředí ho nemá. Obrazovky se proklikají v ukázce `pnpm --filter @crm/web demo`, otevřít `http://localhost:5173/demo.html?path=/settings/import`. Pracovník běhů v ukázce posune běh každou sekundu.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 16.1 | ukázka | Nastavení, Import dat. | Zdroj HubSpot Připraven s mapováním verze 1, historie se dvěma běhy, jeden Selhalo. |
| 16.2 | ukázka | Mapování a spuštění. | Upozornění Nemapováno: 1 otevřená fáze obchodů, 1 fáze leadů, 2 vlastníci. Prezentace má upozornění na bránu (ADR-147), uzavřené fáze se nemapují. |
| 16.3 | ukázka | Doplnit Smlouva odeslána, Bez zájmu jako Diskvalifikovaný s důvodem a oba vlastníky, Uložit mapování. | Bez důvodu nejde uložit. Po uložení mapování verze 2 a text, že je vše namapované. |
| 16.4 | ukázka | Zrušit zaškrtnutí Úkoly, Spustit zkušební běh. | Detail běhu, stav Čeká, Probíhá a Dokončeno bez obnovení stránky. Počty bez úkolů, 55 problémů ve dvou stránkách, filtr Varování. |
| 16.5 | ukázka | Spustit ostrý běh, potvrdit. | Potvrzení s verzí mapování a počtem problémů, pak detail ostrého běhu se sloupcem Založeno a odkazem na zkušební běh. |
| 16.6 | ukázka | Otevřít starší dokončený zkušební běh z historie. | Ostrý běh nejde spustit, protože se mapování od zkušebního běhu změnilo. |
| 16.7 | ukázka | Moduly a funkce, vypnout Import dat. | Sekce Import dat zmizí z navigace nastavení (ADR-137). |

## 17. Limit požadavků (429)

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 17.1 | alena.adminova | Nastavení, Politiky, nastavit Náraz požadavků z webu (api_quota_realtime_burst) na 10 a Požadavky z webu za minutu na uživatele (api_quota_realtime_per_minute) na 60, uložit s důvodem. | Uloženo, změna platí do několika sekund (ADR-62, ADR-163). |
| 17.2 | ondrej.obchodnik | Obchody, několikrát rychle za sebou načíst stránku (F5). | Hlášení o překročení limitu. Po uplynutí čekání se aplikace sama načte bez dalšího zásahu. Při 429 během práce je hláška s odpočtem a tlačítka akcí jsou do konce čekání zakázaná. |
| 17.3 | ondrej.obchodnik | Nová firma, vyplnit název, během čekání po 429 stisknout Založit firmu. | Tlačítko je zakázané do konce odpočtu, po něm uložení projde jednou (stejný klíč idempotence). |
| 17.4 | alena.adminova | Vrátit obě politiky na výchozí hodnoty 120 a 600. | Uloženo, běžná práce bez hlášení. |

## 18. Upozornění

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 18.1 | marketa.manazerova | Zvonek Upozornění v hlavičce. | Upozornění „Čeká na vás schválení slevy, úroveň 1“ s odkazem na obchod. |
| 18.2 | alena.adminova | Zvonek Upozornění. | Upozornění „Uživatel … získal citlivé oprávnění, ověřte schválení“ u testovacích držitelů citlivých oprávnění z realmu (ADR-165). Lokálně očekávané, role přiřadil realm. |
| 18.3 | alena.adminova | Označit vše jako přečtené. | Počet nepřečtených v názvu zvonku zmizí, upozornění zůstanou bez označení nové. |
| 18.4 | petr.technik | Po scénáři 3.1 otevřít zvonek Upozornění. | Bez upozornění na přidělení. Upozornění „Byl vám přidělen podproces“ vzniká při změně řešitele (událost process.assignee_changed), ne při založení podprocesu s pevným řešitelem z definice. Seed lokálně žádné takové upozornění nezakládá. |

## 19. Kurzy měn

Obrazovky se proklikají v ukázce `pnpm --filter @crm/web demo`, otevřít `http://localhost:5173/demo.html?path=/settings/exchange-rates`. Ukázková historie kurzů končí včerejškem, kurz pro dnešek je proto předběžný. Pracovník ručních stažení v ukázce posune stažení každou sekundu.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 19.1 | ondrej.obchodnik | Lokální prostředí, Nastavení. | Nastavení nabídne jen oddíl Kurzy měn, bez ručního stažení (ADR-177). |
| 19.2 | ukázka | Nastavení, Kurzy měn. | Stav s posledním lístkem z včerejška (nebo posledního pracovního dne) a předběžným kurzem pro dnešek. V tabulce kurzů jsou nahoře EUR, PLN, GBP a USD se štítkem Měna obchodu, JPY a HUF mají množství 100, IDR 1 000. |
| 19.3 | ukázka | Kurzy k datu, vybrat sobotu, pak státní svátek. | Text, že platí lístek posledního pracovního dne, bez štítku předběžného kurzu. |
| 19.4 | ukázka | Kurzy k datu, vybrat den před více než sto dny. | Hlášení Kurzy k dni chybí s tlačítkem Doplnit kurzy k tomuto dni. Tlačítko předvyplní doplnění historie a přesune na něj fokus. |
| 19.5 | ukázka | Doplnit kurzy, potvrdit. | Stav Čeká ve frontě, pak Dokončeno s počty lístků, nových kurzů a potvrzených dnů. Den z bodu 19.4 už kurzy má. |
| 19.6 | ukázka | Vývoj kurzu, měna JPY, období delší než rok. | Hláška u pole Do, požadavek neodejde. Kratší období ukáže graf a tabulku se změnou proti předchozímu lístku. |
| 19.7 | ukázka | Přepočet měn: 1 000,50 EUR do CZK k dnešku. | Výsledek s kurzem jedné jednotky, dnem lístku a štítkem Předběžný kurz. |
| 19.8 | ukázka | Moduly a funkce, vypnout Kurzy měn, vrátit se do Kurzy měn. | Správce vidí stav Vypnuté s odkazem na Moduly a funkce, kurzy ani přepočet se nenačítají. |

## 20. Měny obchodu a čas v pásmu uživatele

Měny obchodu podle politiky `allowed_currencies` (ADR-181) a zobrazení času v pásmu uživatele (ADR-180). Výchozí politika má jen CZK a EUR. Seed lokálního prostředí i ukázka ji nastaví na CZK, EUR, PLN, GBP a USD s prahy slev pro všech pět měn a mají obchody v PLN, GBP a USD.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 20.1 | ondrej.obchodnik | Obchody, filtr Stav Všechny. | Podpora pobočky v Londýně v librách (12 500,00 £), Podpora zákazníků v USA v dolarech (64 000,00 US$), u Simony Sledování zásilek do Polska v zlotých (85 000,00 PLN). |
| 20.2 | ondrej.obchodnik | Nový obchod, rozbalit Měna. | Nabídka CZK, EUR, PLN, GBP a USD v pořadí politiky, předvybraná CZK. Obchod v GBP se založí a částka se ukáže v librách. |
| 20.3 | alena.adminova | Nastavení, Politiky, Upravit, Měny obchodů: zaškrtnout CHF, odškrtnout PLN, uložit s důvodem. | Uloží se CZK, EUR, GBP, USD a CHF. Bez staženého lístku ČNB nebo s vypnutými kurzy uložení odmítne CHF s hláškou u pole. |
| 20.4 | simona.obchodnice | Po 20.3 otevřít Sledování zásilek do Polska, Upravit. | Měna PLN (už není povolená) s upozorněním. Změna názvu projde, nová částka v PLN skončí hláškou u pole Částka. |
| 20.5 | alena.adminova | Po 20.3 Nastavení, Pravidla slev. | Úroveň 2 má štítek Bez prahu pro CHF. Uložení pravidla si práh v CHF vyžádá, práh v PLN zůstane jako nepovinné pole. |
| 20.6 | ondrej.obchodnik | Profil, Časové pásmo America/New_York, uložit. Otevřít aktivitu nebo historii obchodu. | Časy jsou o šest hodin dřív než v pražském čase, kalendářní dny (předpokládané uzavření) se neposunou. Návrat na pásmo subjektu vrátí pražský čas. |

## 21. Reporty

Tvorba, uložení, sdílení a spuštění reportu (ADR-183 až ADR-188). Report vždy počítá jen se záznamy v rozsahu dat přihlášeného, filtr přes odkaz i s rozsahem odkazovaného záznamu (ADR-187). Spuštění a náhled stojí kvótu, při rychlém opakování může přijít hláška o limitu požadavků (oddíl 17).

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 21.1 | radek.ctenar | Navigace, Reporty. | Seznam reportů bez tlačítka Nový report. Report firmy z bodu 21.6 jde otevřít a spustit, Upravit report ani Archivovat report nejsou. |
| 21.2 | lucie.pravnikova | Navigace. | Položka Reporty chybí, role legal reporty nemá (ADR-184). |
| 21.3 | ondrej.obchodnik | Reporty, Nový report, Záznamy Obchody, Výpočet Součet z pole Částka, Přidat úroveň seskupení Fáze, Zobrazit náhled. | Tabulka podle fáze s řádkem Celkem jen z Ondřejových obchodů. Nad tabulkou měna výpočtů a u obchodů v GBP a USD věta o přepočtu kurzem ČNB, u otevřených obchodů případně upozornění na předběžný kurz. |
| 21.4 | ondrej.obchodnik | Ve stejném editoru Přidat filtr, Pole Firma › Stav, Hodnota Aktivní, Zobrazit náhled. Pak Firma › Vlastník je Simona. | První filtr ukáže jen obchody u aktivních firem, které Ondřej vidí. Druhý filtr nevrátí nic, ani obchod Ondřeje u Simoniny firmy, firmy mimo rozsah se filtr netýká. |
| 21.5 | ondrej.obchodnik | Přidat filtr Hlavní kontakt › Příjmení a rozbalit Podmínka. | Nabídne jen je prázdné a je vyplněné. Osobní údaj přes odkaz nejde filtrovat hodnotou. |
| 21.6 | alena.adminova | Nový report Obchody, uložit jako Celá firma s názvem Pipeline firmy. | Report je v pohledu Reporty firmy u všech rolí s reporty. Ondřej ho spustí a vidí jen své obchody, Markéta svůj tým. |
| 21.7 | marketa.manazerova | Nový report Leady, seskupení Zdroj, Uložit report, Kdo report uvidí Můj tým. | Tým je předvyplněný a nejde změnit. Ondřej report najde v pohledu Reporty týmu a spustí ho ve svém rozsahu, Simona z jiného týmu ho nevidí. |
| 21.8 | ondrej.obchodnik | Nový report Kontakty, Seznam záznamů, filtr Příjmení je Nováková, Zobrazit náhled, pak Uložit report. | Náhled projde, uložení odmítne hláška u filtru, že uložený report nesmí filtrovat osobní údaj podle hodnoty. |
| 21.9 | ondrej.obchodnik | Editor, filtr Částka je větší než 12.5 a Nejvýš řádků 999999, Zobrazit náhled. | Hlášky Zadejte číslo a Zadejte celé číslo od 1 do 5 000, požadavek neodejde. 12,5 projde. |
| 21.10 | ondrej.obchodnik | Otevřít vlastní uložený report ve dvou oknech, v obou Upravit report, v prvním uložit změnu, ve druhém Uložit změny. | Druhé okno ukáže, že report mezitím změnil někdo jiný, s volbami Načíst znovu a Přepsat mými hodnotami. |
| 21.11 | alena.adminova | Nastavení, Politiky, Nejdelší dotaz reportu na 1 000 ms. Jako Ondřej spustit report aktivit podle měsíce za všechna data. | Při dlouhém dotazu hláška Report trval příliš dlouho s radou zúžit filtry nebo období. Vrátit politiku na 10 000 ms. |
| 21.12 | alena.adminova | Nastavení, Politiky, Nejvíc řádků reportu na 100. Seznam aktivit bez filtru. | Upozornění, že je zobrazeno prvních 100 řádků a celkové výsledky zahrnují všechny záznamy. Vrátit politiku. |
| 21.13 | ondrej.obchodnik | Uložený report, Archivovat report, potvrdit. | Report zmizí ze seznamu, přímý odkaz ho ukáže jako archivovaný a nespustí. |
| 21.14 | alena.adminova | Moduly a funkce, vypnout Reporty. Jako Ondřej znovu načíst aplikaci. | Položka Reporty zmizí z navigace. Přímý odkaz na report ukáže, že část aplikace je dočasně vypnutá. Modul zapnout zpět. |

## 22. Grafy a nástěnky

Grafy reportů, nástěnka a výběr záznamu ve filtru (ADR-189 až ADR-192). Seed lokálního prostředí zakládá firemní reporty Pipeline podle fáze, Vyhrané obchody podle měsíce, Aktivity podle druhu a Otevřené obchody za měsíc a nástěnku Přehled obchodu. Každý díl nástěnky stojí kvótu jako spuštění reportu.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 22.1 | ondrej.obchodnik | Reporty, Pipeline podle fáze. | Sloupcový graf součtu částek podle fáze jen z Ondřejových obchodů, legenda a popisky v Kč. Přepínač Tabulka ukáže stejná čísla v tabulce. |
| 22.2 | ondrej.obchodnik | Na grafu Tab, pak šipky vpravo a vlevo, Home a End. | Fokus je viditelný a text pod grafem čte fázi a částku. Čtečka obrazovky přečte název a popis grafu. |
| 22.3 | ondrej.obchodnik | Nový report Obchody, seskupení Stav, Podoba výsledku Koláč, náhled. Pak seskupení Název. | Koláč s podíly v procentech. U názvů s více než osmi skupinami hláška, že koláč je přehledný jen pro osm skupin, s doporučením sloupcového grafu. |
| 22.4 | ondrej.obchodnik | Nový report Obchody bez seskupení, Podoba Číslo s trendem, Srovnat s předchozím obdobím, Období Vytvořeno, tento měsíc, náhled. | Číslo za tento měsíc a řádek se šipkou a textem více nebo méně proti minulému měsíci s daty období. Bez období hláška, že trend potřebuje období. |
| 22.5 | ondrej.obchodnik | Navigace, Nástěnky, Přehled obchodu. | Čtyři díly s grafy a číslem s trendem, jen Ondřejova data. Obnovit díly znovu spočítá. |
| 22.6 | marketa.manazerova | Totéž. | Stejné díly s čísly celého týmu. |
| 22.7 | ondrej.obchodnik | Filtr nástěnky, Vlastník Já, Období Tento rok, Použít filtr. | Díly se přepočítají, díl Otevřené obchody za měsíc ukáže, že se na něj období nepoužilo. Výchozí filtr nástěnky vrátí původní čísla. |
| 22.8 | ondrej.obchodnik | Filtr nástěnky, Konkrétní záznam Firma, napsat začátek názvu Ondřejovy firmy a vybrat ji, Použít filtr. | Díly obchodů a aktivit ukážou jen záznamy této firmy. Hledání nenabídne firmu mimo Ondřejův rozsah. |
| 22.9 | marketa.manazerova | Nástěnky, Nová nástěnka, název Tým, Kdo nástěnku uvidí Můj tým, přidat Pipeline podle fáze a Aktivity podle druhu, posunout druhý díl nahoru, Uložit nástěnku. | Nástěnka se otevře s díly v novém pořadí. Ondřej ji najde v pohledu Nástěnky týmu, Simona ne. Nabídka reportů obsahuje jen reporty firmy a týmu. |
| 22.10 | radek.ctenar | Nástěnky, Přehled obchodu. | Díly se spočítají, Nová nástěnka ani Upravit nástěnku nejsou. |
| 22.11 | alena.adminova | Reporty, archivovat Aktivity podle druhu. Jako Ondřej otevřít Přehled obchodu. | Díl ukáže, že report je archivovaný, ostatní díly fungují. |
| 22.12 | ondrej.obchodnik | Nový report Obchody, filtr Firma je, vybrat firmu hledáním, uložit. Jako Alena předat firmu jinému vlastníkovi a jako Ondřej otevřít úpravu reportu. | Filtr ukáže Nedostupný záznam s vysvětlením a lze ho nahradit jinou firmou. |
| 22.13 | alena.adminova | Nastavení, Politiky, Nejvíc dílů nástěnky na 2. Upravit Přehled obchodu a přidat díl. | Uložení odmítne hláška o nejvýš dvou komponentách, úprava bez přidání projde. Vrátit politiku na 12. |

## 23. Export, sdílení a pevné období

Export do CSV a XLSX, odkaz, kopie a předání vlastnictví reportu a nástěnky, pevné období (ADR-193 až ADR-195). Seed zakládá firemní reporty z oddílu 22. Ondřej (sales) a Markéta (manager) mají `crm:reports:export`, `crm:reports:export_personal` má jen Alena (admin).

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 23.1 | ondrej.obchodnik | Reporty, Pipeline podle fáze, Exportovat, XLSX, Stáhnout soubor. Otevřít soubor v tabulkovém procesoru. | Soubor `Pipeline podle fáze-<dnes>.xlsx`, ukotvené záhlaví, čísla jako čísla, měna ve vlastním sloupci, jen Ondřejova data. Hláška o staženém souboru. |
| 23.2 | ondrej.obchodnik | Totéž ve formátu CSV, otevřít v textovém editoru. | UTF-8 s BOM, oddělovač čárka, desetinná tečka, datum RRRR-MM-DD. |
| 23.3 | ondrej.obchodnik | Nový report Obchody, tabulka, sloupce Název a Hlavní kontakt, uložit, Exportovat. | Dialog vysvětlí, že export osobních údajů vyžaduje zvláštní oprávnění, Stáhnout soubor je zakázané. |
| 23.4 | alena.adminova | Totéž jako 23.3. | Dialog upozorní, že výmaz se na soubor nevztahuje, soubor se stáhne. Audit ukáže `report.exported` s `personal:true` a počtem řádků. |
| 23.5 | radek.ctenar | Otevřít Pipeline podle fáze. | Exportovat chybí, Kopírovat odkaz je. |
| 23.6 | alena.adminova | Nastavení, Politiky, Denní limit exportů na 1. Jako Ondřej dvakrát export. | Druhý export odmítne hláška o limitu s časem do půlnoci, audit `quota.daily_exceeded`. Vrátit politiku na 50. |
| 23.7 | ondrej.obchodnik | Pipeline podle fáze, Kopírovat odkaz, otevřít odkaz jako Markéta a jako Radek. | Markéta i Radek report otevřou, každý se svými čísly. Odkaz na Ondřejův soukromý report Markéta neotevře (záznam neexistuje nebo k němu nemáte přístup). |
| 23.8 | ondrej.obchodnik | Pipeline podle fáze, Vytvořit kopii, upravit kopii. | Kopie je Jen já, originál se nezměnil. |
| 23.9 | ondrej.obchodnik | Ve své kopii Předat vlastnictví, vybrat Markétu, Předat. | Návrat na seznam, kopie v Mých reportech není. Markéta ji vidí ve svých reportech. |
| 23.10 | alena.adminova | V Keycloaku zakázat Ondřeje, počkat na synchronizaci stavu (`docs/provoz/stav-uzivatelu.md`). Reporty, pohled Reporty neaktivních vlastníků. | Ondřejovy soukromé reporty jsou v seznamu, otevřou se a spustí s Aleninými daty. Předat vlastnictví Markétě projde, upravit je Alena nemůže. Týmové reporty Ondřeje dál vidí celý tým. Povolit Ondřeje zpět. |
| 23.11 | marketa.manazerova | Nástěnky, Přehled obchodu, Filtr nástěnky, Období Pevné období od do, Od 1. 12., Do 1. 11., Použít filtr. Pak Od 1. 11., Do 30. 11. | První pokus ukáže chybu u pole Do a díly se nepřepočítají. Druhý přepočítá díly za listopad, číslo s trendem srovná se stejně dlouhým obdobím před 1. 11. Kopírovat odkaz zkopíruje adresu i s obdobím. |
| 23.12 | ondrej.obchodnik | Nový report Obchody, Období Vytvořeno, Pevné období od do, zadat celý loňský rok, náhled. | Náhled spočítá obchody za loňský rok, data se neposunou podle pásma. |

## 24. Vlastní pole

Vlastní pole firem, kontaktů, leadů a obchodů (ADR-196 až ADR-199). Seed vlastní pole nezakládá, správu má Alena (admin) s `crm:settings:fields`.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 24.1 | alena.adminova | Nastavení, Vlastní pole, karta Firmy, Přidat pole. Klíč `obor`, typ Číselník, popisek Obor, volby energetika (Energetika), it (IT), výchozí hodnota IT, Uložit. | Pole je v seznamu jako Aktivní. Audit `settings.custom_field_created` bez popisků a voleb. |
| 24.2 | alena.adminova | Přidat pole se stejným klíčem `obor`. | Chyba, že klíč už u entity existuje a nejde použít znovu. |
| 24.3 | ondrej.obchodnik | Nová firma bez vyplnění Oboru. Otevřít firmu. | V Podrobnostech je sekce Další údaje s Obor: IT (výchozí hodnota). |
| 24.4 | ondrej.obchodnik | Upravit firmu, Obor Energetika, Uložit. | Detail ukáže Energetika. Audit `account.updated` s polem `custom.obor`, bez hodnoty. |
| 24.5 | alena.adminova | Upravit pole Obor, volbu IT deaktivovat. Jako Ondřej upravit firmu s Oborem IT. | Výběr nenabízí IT pro jinou firmu, firma s uloženým IT jde uložit beze změny Oboru. |
| 24.6 | alena.adminova | Karta Kontakty, pole `datum_narozeni` typu Datum, Osobní údaj, Povinné při založení. | Nový kontakt bez data narození formulář nepustí a označí pole. U pole jde Osobní údaj zapnout, při úpravě ho nejde vypnout. |
| 24.7 | alena.adminova | Pole Obor archivovat. | Pole zmizí z formulářů, Podrobnosti firmy s uloženou hodnotou ji dál ukazují se značkou archivované. Obnovit vrátí pole do formulářů. |
| 24.8 | marketa.manazerova | Nový report Obchody, filtr Firma › Obor je Energetika, náhled. | Jen obchody firem s oborem Energetika, které Markéta vidí. Report firem jde seskupit podle Oboru, podle osobního pole ne. |
| 24.9 | alena.adminova | Žádost o výmaz kontaktu s datem narození, schválit druhým adminem. | Po dokončení nemá kontakt žádné vlastní hodnoty. Obchod s tímto hlavním kontaktem ztratí jen hodnoty polí s příznakem osobního údaje. |
| 24.10 | ondrej.obchodnik | Nastavení. | Oddíl Vlastní pole není vidět, protože obchodník nemá `crm:settings:fields`. |

## 25. Validační pravidla, rozložení stránek a přenos při konverzi

Validační pravidla, rozložení a mapování konverze (ADR-200 až ADR-203). Správu má Alena (admin) s `crm:settings:fields`. Předpoklad: pole Obor u firmy a Důvod výhry (text) u obchodu z oddílu 24.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 25.1 | alena.adminova | Nastavení, Validační pravidla, karta Obchody, Přidat pravidlo. Název Výhra s důvodem, Kdy se kontroluje Změna stavu nebo fáze, podmínky Stav je rovno Vyhraný a Důvod výhry je prázdné, chybu ukázat u Důvod výhry, text Vyplňte důvod výhry. | Pravidlo je v seznamu jako Aktivní. Audit `settings.validation_rule_created` bez podmínky a textu. |
| 25.2 | ondrej.obchodnik | Obchod bez Důvodu výhry přesunout do fáze Vyhráno. | Přechod se odmítne, text Vyplňte důvod výhry u pole Důvod výhry, obchod zůstane ve fázi. |
| 25.3 | ondrej.obchodnik | Upravit obchod, vyplnit Důvod výhry, Uložit, znovu Vyhráno. | Úprava projde (pravidlo platí jen na změnu fáze), výhra projde. |
| 25.4 | alena.adminova | Pravidlo s hodnotou Částka je větší než `milion`. | Editor ukáže u hodnoty, že neodpovídá typu pole, a nic neuloží. |
| 25.5 | alena.adminova | Karta Firmy, pravidlo Obor je prázdné na Úprava. Jako Ondřej otevřít starou firmu bez Oboru. | Detail i seznam firmu ukazují, nic se hromadně neoznačí. Úprava názvu se odmítne s textem pravidla hned ve formuláři, po vyplnění Oboru chyba zmizí a uloží se. |
| 25.6 | alena.adminova | Žádost o výmaz kontaktu, na kterého míří pravidlo kontaktu, schválit druhým adminem. | Výmaz doběhne, pravidlo ho neblokuje. |
| 25.7 | alena.adminova | Rozložení stránek, karta Firmy, Přidat rozložení Obchodníci, role Obchodník, sekce Hlavní údaje (Název, IČO, Vlastník) a Zařazení (Obor povinné), přesunout IČO klávesnicí (Tab na Posunout pole IČO nahoru, Enter) a Vlastník přetažením myší za úchyt. | Náhled ukazuje nové pořadí, čtečka ohlásí pozici. Uložení projde. |
| 25.8 | ondrej.obchodnik | Otevřít firmu a upravit ji. | Detail má sekce Hlavní údaje a Zařazení, DIČ chybí. Formulář nepustí prázdný Obor. Přes API (například `curl`) jde firma bez Oboru uložit a DIČ se vrací, rozložení není ochrana dat. |
| 25.9 | marketa.manazerova | Otevřít stejnou firmu. | Manažerka bez přiřazeného rozložení vidí výchozí nebo vestavěné rozložení. |
| 25.10 | alena.adminova | Přenos při konverzi, Obor leadu na Obor firmy. Jako Ondřej konvertovat lead s Oborem, jehož volba u firmy není aktivní. | Konverze projde, dialog ukáže, že Obor firmy hodnotu nepřijal, hodnota zůstane na leadu. |

## 26. Import, sloučení a historie vlastních polí

Mapování vlastních polí v importu, přehled porušení pravidel, výběr záznamu v editoru pravidel, sloučení vlastních polí a historie změn hodnot (ADR-204 až ADR-209). Předpoklad: pole Obor u firmy a Datum narození (osobní údaj) u kontaktu z oddílu 24, aktivní pravidlo Obor je prázdné na Založení u firem a import s falešným zdrojem HubSpot z oddílu 16.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 26.1 | alena.adminova | Nastavení, Import dat, HubSpot, oddíl Vlastní pole, Přidat mapování: Firmy, Odvětví, Obor, hodnotám zdroje přiřadit volby. Uložit. | Mapování verze se zvýší, audit `import.mapping_replaced` s `custom_fields` bez hodnot. Druhé mapování na stejný Obor editor neuloží. |
| 26.2 | alena.adminova | Spustit zkušební běh. | Problémy mají varování u `custom.obor` pro hodnoty bez volby, záznamy jsou založené. Oddíl Porušení validačních pravidel ukáže počet firem bez Oboru. Žádná hodnota ze zdroje není v problémech ani přehledu. |
| 26.3 | alena.adminova | Spustit ostrý běh a otevřít převedenou firmu. | Obor je vyplněný podle mapy hodnot, výchozí hodnota jiného pole se nedoplnila. Úprava firmy bez Oboru se odmítne textem pravidla. |
| 26.4 | alena.adminova | Validační pravidla, Kontakty, Přidat pravidlo: Firma je rovno, napsat část názvu firmy, vybrat ji. Uložit. Otevřít pravidlo znovu. | Pravidlo uloží jen id firmy, editor ukáže název firmy. Firmu mimo rozsah dat editor nenabídne a uložené id takové firmy ukáže jako Nedostupný záznam. |
| 26.5 | marketa.manazerova | Duplicity, shoda dvou kontaktů s Datem narození u obou, u pole zvolit hodnotu nového záznamu, Sloučit. | Karta ukáže hodnoty jen jako vyplněno, přeživší má datum sloučeného kontaktu. |
| 26.6 | ondrej.obchodnik | Upravit Obor firmy dvakrát, na detailu rozbalit Historie změn vlastních polí. | Dvě položky s časem, jménem a změnou stará → nová. Na kontaktu ze 26.5 je položka sloučení duplicit a hodnota Data narození je skrytá. |
| 26.7 | alena.adminova | Žádost o výmaz sloučeného kontaktu ze 26.5, schválit druhým adminem. | Výmaz se přesměruje na přeživší, oba kontakty mají prázdná vlastní pole a historie ukazuje „hodnoty odstraněny výmazem osobních údajů“. |
| 26.8 | alena.adminova | Politiky, Uchování historie vlastních polí na 30 dnů. | Úloha úklidu při dalším běhu smaže starší historii, novější zůstane. |

## 27. Konfigurace mezi prostředími

Balíček konfigurace, náhled rozdílů, konflikty, schválení a historie (ADR-211, ADR-212). Předpoklad: dvě lokální prostředí nebo jedna databáze, ve které se mezi exportem a importem konfigurace ručně změní, dva uživatelé s rolí admin.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 27.1 | alena.adminova | Nastavení, Konfigurace, Stáhnout balíček konfigurace. | Stáhne se soubor JSON s položkami všech druhů, zpráva uvede počet položek a vynechané druhy. Soubor neobsahuje jméno, e-mail ani id žádného uživatele či záznamu. Audit `config.exported`. |
| 27.2 | alena.adminova | Změnit popisek vlastního pole Obor v nastavení. Nahrát balíček z 27.1. | Náhled ukáže Obor jako konflikt Změněno v tomto prostředí od posledního importu s detailem změny popisku. Tlačítko Použít balíček je zakázané. |
| 27.3 | alena.adminova | Zaškrtnout Přepsat změnu u Oboru, vyplnit důvod, Použít balíček. | Import je Použito, Obor má popisek z balíčku. Stejný balíček nahraný znovu je celý Beze změny. |
| 27.4 | alena.adminova | V souboru změnit typ pole Obor na text, nahrát. | API balíček odmítne, protože nesouhlasí otisk. Balíček exportovaný z prostředí, kde má pole jiný typ, ukáže Nepovolená změna a použít nejde. |
| 27.5 | alena.adminova | V prostředí zdroje přidat roli sales oprávnění Nákupní ceny a marže, stáhnout balíček, nahrát v cíli a použít. | Položka role ukáže citlivé oprávnění, import čeká na schválení. Alena ho schválit nemůže, může ho stáhnout. |
| 27.6 | petr.spravce | Otevřít čekající import, Schválit a použít. | Import je Použito, roli sales přibylo oprávnění, alert CrmSensitiveAccessGranted a upozornění adminů po prvním požadavku obchodníka. Audit nese Petra jako aktéra. |
| 27.7 | alena.adminova | Politiky, Schválení importu konfigurace na U každého balíčku se změnou. Nahrát balíček se změnou číselníku a použít. | Import čeká na schválení s důvodem politiky. |
| 27.8 | ondrej.obchodnik | Otevřít /settings/config. | Oddíl Konfigurace v navigaci není, adresa vrátí zprávu o chybějícím oprávnění. |

## 28. Integrace a odchozí webhooky

Integrační klienti, kvóty, odběry, tajemství, doručení a pozastavení (ADR-214 až ADR-219). Předpoklad: lokální Keycloak s důvěrným klientem `zkusebni-integrace` jen s grantem client credentials (docs/provoz/integrace.md), politika Povolené domény webhooků s doménou testovacího příjemce, například webhook.site nebo vlastní server s certifikátem, a klíč WEBHOOK_SECRET_KEYS v lokálním prostředí.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 28.1 | alena.adminova | Nastavení, Integrace, Registrovat klienta `zkusebni-integrace` s oprávněními Čtení firem a Správa vlastních odběrů webhooků, rozsah Záznamy vlastníka klienta, vlastník ondrej.obchodnik. | Klient je v tabulce jako Aktivní, Zatím se nepřihlásil. Citlivá oprávnění se v seznamu nenabízejí. Audit `integration.client_created`. |
| 28.2 | integrátor (curl) | Získat token grantem client credentials a zavolat GET /v1/integration-clients/me a GET /v1/accounts. | 200, odpověď nese hlavičky RateLimit-Policy a RateLimit. Seznam firem obsahuje jen firmy Ondřeje. Detail klienta ukazuje Svázaný po prvním přihlášení. |
| 28.3 | integrátor (curl) | Zavolat GET /v1/settings/policies a POST /v1/leads/{id}/convert. | 403 s typem integration-operation-forbidden, v auditu permission.denied s aktérem client. |
| 28.4 | alena.adminova | Pozastavit klienta. Integrátor zopakuje GET /v1/accounts. | 403 integration-client-suspended. Po Obnovit klienta znovu 200. |
| 28.5 | alena.adminova | V detailu klienta založit odběr na http adresu, pak na doménu mimo politiku, pak na povolenou https adresu s událostí account.created. | První dvě odmítnutí u pole adresy, třetí založí odběr a jednou ukáže tajemství whsec_. Po obnovení stránky tajemství není vidět. |
| 28.6 | ondrej.obchodnik, příjemce | Založit firmu. Na příjemci ověřit hlavičky webhook-id, webhook-timestamp, webhook-signature a podpis tajemstvím z 28.5. | Do několika sekund přijde POST s typem account.created a id firmy bez názvu. Podpis sedí. Historie doručení ukáže Doručeno s HTTP kódem a dobou. |
| 28.7 | petr.svoboda, příjemce | Založit firmu s vlastníkem Petr. | Doručení je Přeskočeno, záznam mimo rozsah dat klienta, příjemce nic nedostane. |
| 28.8 | alena.adminova | Vyměnit tajemství, založit další firmu. | Nové tajemství se ukáže jednou, doručení nese dva podpisy a ověří ho staré i nové tajemství. |
| 28.9 | alena.adminova, příjemce | Příjemce vrací 500. Založit firmu a počkat na opakování. Pak Poslat testovací událost. | Doručení přejde na Opakuje se s rostoucím odstupem, po vyčerpání pokusů Nedoručeno a alert CrmWebhookDeadLetter. Doručit znovu po opravě příjemce doručí. Testovací událost má typ webhook.ping. |
| 28.10 | alena.adminova | Nastavit politiku Automatické pozastavení odběru na 1 hodinu a nechat příjemce hodinu selhávat. | Odběr je Pozastavený automaticky, Ondřej a Alena dostanou upozornění vedoucí na detail odběru, alert CrmWebhookSubscriptionSuspended. Obnovit odběr ho vrátí. |
| 28.11 | ondrej.obchodnik | Otevřít /settings/integrations. | Oddíl Integrace v navigaci není, adresa vrátí zprávu o chybějícím oprávnění. |

## 29. Změny CRM pro Marketing

Účastníci výmazu, potvrzení výmazu, pole spravovaná integrací, synchronizace, aktivita se směrem, jazyk komunikace a stav souhlasu (ADR-232 až ADR-238). Předpoklad: klient `zkusebni-integrace` z kapitoly 28, testovací příjemce webhooků, dva uživatelé s rolí admin. Stav souhlasu potřebuje běžící Marketing nebo jeho náhradu na adrese z `MARKETING_API_URL`, bez ní se ověří jen nedostupný stav.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 29.1 | alena.adminova | Detail klienta `zkusebni-integrace`, zaškrtnout Účastník výmazu osobních údajů bez oprávnění Účast na výmazu. | U pole chyba s názvem oprávnění, Uložit nejde. Po zaškrtnutí oprávnění se uloží, souhrn ukazuje Ano, potvrzuje výmaz. |
| 29.2 | alena.adminova | Založit odběr s událostmi výmazu. Kontakt Petra (mimo rozsah klienta) dát k výmazu. | Příjemce dostane `privacy.erasure_lock_acquired` s record_type erasure_notice a id žádosti, i když kontakt je mimo rozsah klienta. Doručení nenese jméno ani e-mail. |
| 29.3 | integrátor (curl) | GET /v1/erasure-notices/{id} a POST …/confirmation před schválením. | Oznámení locked s id kontaktu. Potvrzení vrací 409. |
| 29.4 | petr.spravce | Schválit žádost, počkat na dokončení. | Příjemce dostane uvolnění zámku a dokončení. Detail žádosti ukáže tabulku Potvrzení výmazu v dalších aplikacích se stavem Čeká na potvrzení a lhůtou za 72 hodin. |
| 29.5 | integrátor (curl) | POST /v1/erasure-notices/{id}/confirmation s počty. | 200, detail žádosti ukáže Potvrzeno s časem a počty. Audit `integration.erasure_confirmed` s aktérem client. Druhé potvrzení 409. |
| 29.6 | alena.adminova | Politika Lhůta potvrzení výmazu na 1 hodinu, nová žádost, schválit, nepotvrdit. | Po hodině a 15 minutách alert CrmErasureParticipantOverdue, seznam žádostí ukáže potvrzení po lhůtě. |
| 29.7 | alena.adminova | Vlastní pole kontaktu Skóre typu číslo se Zapisuje `zkusebni-integrace`. Zkusit zaškrtnout Povinné. | Povinné je zakázané, výchozí hodnota se nenabízí. V tabulce polí vlastnost spravuje integrace. |
| 29.8 | ondrej.obchodnik | Upravit kontakt. | Skóre je ve formuláři jen jako text s vysvětlením, uložení ostatních polí projde. |
| 29.9 | integrátor (curl) | PATCH kontaktu s custom.skore. Pak jiný klient totéž. | Vlastník pole zapíše hodnotu, jiný klient dostane 422 u custom.skore. Historie vlastních polí ukáže zápis klienta. |
| 29.10 | integrátor (curl) | GET /v1/contacts?updated_since=…&sort=updated_at, mezitím Ondřej upraví první kontakt stránky. | Změněný kontakt se objeví znovu na konci procházení s vyšší verzí. |
| 29.11 | ondrej.obchodnik | Zapsat hovor u kontaktu se směrem příchozí od kontaktu. | Průběh ukazuje příchozí od kontaktu. Příjemce s odběrem activity.created dostane událost, GET /v1/activities/{id} vrátí direction inbound. Poznámka volbu směru nemá. |
| 29.12 | ondrej.obchodnik | Kontakt, Upravit, Jazyk komunikace němčina, uložit. Lead s jazykem angličtina konvertovat. | Detail ukazuje němčina (de). Kontakt z konverze má jazyk z leadu. |
| 29.13 | ondrej.obchodnik | Detail kontaktu bez běžícího Marketingu, pak s ním. | Bez Marketingu sekce Souhlasy s marketingem říká Stav souhlasu není dostupný a zbytek stránky funguje. S Marketingem ukáže účely a stavy. Vypnutý modul marketing v Moduly a funkce vede na stejné sdělení. |

## 30. Navazující úpravy po MK1

Prominutí potvrzení výmazu, upozornění adminů, oprávnění jen pro klienty, jazyk komunikace v importu a mapování konverze (ADR-250 až ADR-254). Předpoklad: kapitola 29, žádost z 29.6 s potvrzením po lhůtě.

| # | Uživatel | Kroky | Očekávaný výsledek |
|---|---|---|---|
| 30.1 | alena.adminova | Po lhůtě z 29.6 otevřít zvonek. | Upozornění Integrace nepotvrdila výmaz osobních údajů ve lhůtě, odkaz vede do Soukromí. Petr (druhý admin) ho má také, Ondřej ne. Upozornění přijde jen jednou. |
| 30.2 | petr.spravce | Detail žádosti, řádek `zkusebni-integrace`. | Klient je aktivní, tlačítko Prominout potvrzení chybí. |
| 30.3 | alena.adminova | Integrace, klient `zkusebni-integrace`, Pozastavit s důvodem. | Klient pozastavený, detail žádosti ukáže štítek pozastavený klient. |
| 30.4 | petr.spravce | Prominout potvrzení, bez důvodu zkusit odeslat, pak zvolit Klient je vyřazený a jeho data byla zničena. | Bez důvodu odeslat nejde. Po odeslání stav Prominuto s důvodem, jménem a časem, označení po lhůtě zmizí. Audit `privacy.erasure_confirmation_waived` s id klienta a kódem. Alert CrmErasureParticipantOverdue do 15 minut odezní. |
| 30.5 | ondrej.obchodnik | Totéž přes curl s tokenem Ondřeje. | 403 s auditem odmítnutí. |
| 30.6 | alena.adminova | Role a oprávnění, upravit roli Admin. | Oprávnění Účast integrace na výmazu se nenabízí, uložení role projde. |
| 30.7 | alena.adminova | Import, HubSpot, mapování. Sekce Jazyk komunikace, u kontaktů přidat hodnotu English s kódem english, pak en. | Kód english ukáže chybu a Uložit nejde, s en se uloží. Zkušební běh hlásí u kontaktu s nepřevoditelným jazykem varování Jazyk komunikace ze zdroje nejde převést. Ostrý běh uloží jazyk ostatním kontaktům. |
| 30.8 | alena.adminova | Přenos při konverzi, přidat přenos. | Skóre spravované integrací se nenabízí jako pole leadu ani jako cílové pole. |
| 30.9 | alena.adminova | Druhá žádost s potvrzením po lhůtě u klienta pozastaveného Alenou ve 30.3. Detail klienta v Integracích, pak detail žádosti. | Detail klienta ukazuje Pozastavil: Alena a čas. U žádosti tlačítko Prominout potvrzení chybí a místo něj je vysvětlení, že klienta pozastavila ona. Přes curl s tokenem Aleny 403, v auditu `permission.denied` u žádosti s důvodem `separation_of_duties`. Petr prominout může (ADR-257). |

## Záznam výsledků

| Scénář | Datum | Kdo testoval | Výsledek (prošlo, selhalo, nelze) | Poznámka |
|---|---|---|---|---|
| | | | | |

## Mimo rozsah lokálního prostředí

Podpis přes DocuSign, e-maily M365, produkty a položky z ERP, import dat ze skutečného zdroje a příchozí webhooky lokálně nejdou, důvody jsou v `docs/provoz/lokalni-prostredi.md`. Tamtéž je, jak se lokálně podívat do logů a databáze, protože image API nemá shell (ADR-168).
