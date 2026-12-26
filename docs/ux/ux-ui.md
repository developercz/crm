# UX a UI – CRM

Verze 0.1, návrh. Řídí se ADR-71, ADR-85 a ADR-96. Chování obrazovek vychází z kontraktu `docs/api/crm-openapi-v1.21.yaml`. Rozsah je F1 (ADR-52).

Dokument popisuje, jak se CRM ovládá a jak vypadá. Technologii frontendu určuje ADR-111.

## 1. Zásady

1. **Známé ovládání, vlastní vzhled.** Vzory chování odpovídají zavedeným CRM, aby se uživatelé rychle zorientovali (ADR-71). Vizuální styl, barvy, typografie, ikony, ilustrace a texty jsou vlastní. Kód, CSS, ikony, fonty ani grafika cizích produktů se nepřebírají. Jejich názvy a značky se v UI ani v dokumentaci pro uživatele nepoužívají (ADR-85).
2. **Podobnost se posuzuje u celé obrazovky.** Celek nesmí působit jako kopie, i když jednotlivé vzory jsou běžné. Před pilotem obrazovky posoudí právník (ADR-71).
3. **Stav je vidět vždy.** Fáze obchodu, stav leadu, běžící podprocesy, brány, pozastavení a zámek výmazu jsou vidět v záhlaví záznamu, ne až v detailu.
4. **UI nehádá pravidla.** Co je dovolené, rozhoduje API. UI předem skrývá jen akce, ke kterým uživatel nemá oprávnění, a zobrazí důvod odmítnutí z odpovědi API.
5. **Žádný text natvrdo.** Každý text UI má stabilní klíč v balíčku ICU (ADR-96). Konfigurované názvy se zobrazují v jazyce uživatele z polí `_translations`.
6. **Přístupnost.** Cílem je WCAG 2.2 úrovně AA. Vše jde ovládat klávesnicí, fokus je vidět a stav se nesděluje jen barvou. Titulek karty nese nadpis obrazovky. Po přechodu na jinou obrazovku a po zmizení prvku s fokusem, například tlačítka po uzavření obchodu, přejde fokus na nadpis obrazovky. Zavřený dialog vrátí fokus na prvek, který ho otevřel. Povinná pole mají hvězdičku. Výsledek hledání a krok konverze se oznamují čtečce. Lišta se na úzkém okně zalomí, aby stránka při zvětšení na 400 % nepřetékala.

## 2. Názvosloví v UI

Názvy prvků jsou vlastní české (ADR-85). Ostatní jazyky je přebírají z balíčků textů.

| Prvek | Název v UI | Popis |
|---|---|---|
| Horní lišta s hledáním a profilem | Lišta | Globální hledání, rychlé vytvoření, upozornění, profil |
| Přepínání oblastí | Navigace | Firmy, Kontakty, Leady, Obchody, Úkoly, Schvalování, Reporty, Nástěnky, Nastavení |
| Seznam záznamů s uloženým filtrem | Pohled | Například Moje otevřené obchody |
| Záhlaví záznamu s klíčovými údaji | Souhrn | Název, stav, vlastník, částka a hlavní akce |
| Pruh s fázemi obchodu | Pruh fází | Fáze pipeline, aktuální fáze, brány |
| Seznamy navázaných záznamů | Související | Kontakty firmy, obchody, přílohy |
| Časová osa aktivit | Průběh | Aktivity, e-maily, změny stavu |
| Akce v záhlaví nebo na kartě | Rychlá akce | Zapsat hovor, Nový úkol, Pozastavit |
| Tabule fází pipeline | Tabule | Obchody ve sloupcích podle fáze |
| Fronta úkolů z podprocesů | Ke zpracování | Schválení, posouzení smluv, předprodej |
| Sestava nad záznamy s výpočty | Report | Souhrn se seskupením nebo seznam záznamů, uložený s viditelností |
| Podmínka podle souvisejícího záznamu | Filtr přes odkaz | Například obchody aktivních firem, Firma › Stav |
| Přehled složený z uložených reportů | Nástěnka | Díly s grafy, čísly a tabulkami a společný filtr |
| Jeden report na nástěnce | Díl | Report v podobě grafu, čísla s trendem nebo tabulky |

## 3. Rozvržení aplikace

```
┌────────────────────────────────────────────────────────────────────┐
│ Lišta: logo │ hledání (Ctrl+K)            │ + Nový │ 🔔 │ profil   │
├────────────┬───────────────────────────────────────────────────────┤
│ Navigace   │ Obsah                                                 │
│ Firmy      │                                                       │
│ Kontakty   │                                                       │
│ Leady      │                                                       │
│ Obchody    │                                                       │
│ Úkoly      │                                                       │
│ Ke zpraco- │                                                       │
│ vání (3)   │                                                       │
│ Nastavení  │                                                       │
└────────────┴───────────────────────────────────────────────────────┘
```

- Navigace je vlevo a dá se sbalit na ikony. Položka Nastavení je vidět jen s `crm:settings:admin` nebo `crm:i18n:translate`.
- Ke zpracování ukazuje počet úkolů, které na uživatele čekají: přidělené fáze, úrovně schválení, fronta jeho role a úrovně bez řešitele pro držitele `crm:processes:manage`.
- Obsah má dvě hlavní šablony, pohled a stránku záznamu.
- Na šířce pod 1024 px se navigace skryje do nabídky. Na telefonu je v F1 jen čtení a rychlé akce. Úplná práce s pipeline a nastavením počítá s počítačem.

## 4. Globální hledání

- Otevírá ho klávesa Ctrl+K nebo Cmd+K a kliknutí do lišty.
- Hledá ve firmách, kontaktech, leadech a obchodech v rozsahu dat uživatele (ADR-28). Výsledky jsou seskupené podle typu, nejvýš pět na typ, a dají se zobrazit všechny.
- Hledá se podle názvu, jména, e-mailu, telefonu a IČO. IČO má přednost, protože jednoznačně určuje firmu (ADR-55).
- Nerozlišuje velikost písmen ani diakritiku. Shoduje se začátek kteréhokoli slova, takže „stast“ najde „Nová Šťastná“. Hledá se od dvou znaků, s krátkou prodlevou po psaní.
- Typ, ke kterému uživatel nemá oprávnění ke čtení, se v nabídce neukáže. Operace je `searchRecords` v kontraktu v1.8 (ADR-112).
- Šipky vybírají výsledek, Enter ho otevře a Esc hledání zavře.
- Výsledek mimo rozsah dat se nezobrazí vůbec, ani jako zamčený záznam.

## 5. Pohledy

Pohled je seznam záznamů jednoho typu s filtrem, řazením a sloupci.

```
┌ Obchody ▾ Moje otevřené obchody ▾ ───────── [Tabule] [Seznam] [+ Nový] ┐
│ Filtr: vlastník = já, stav = open             Hledat v pohledu…        │
├──────────────┬────────────┬──────────┬─────────────┬─────────┬─────────┤
│ Název        │ Firma      │ Fáze     │ Částka      │ Uzavření│ Vlastník│
│ ERP licence  │ Alfa s.r.o.│ Nabídka  │ 125 000 Kč  │ 15. 12. │ J. N.   │
│ ⏸ Servis 26  │ Beta a.s.  │ Jednání  │ 40 000 Kč   │ 31. 1.  │ J. N.   │
└──────────────┴────────────┴──────────┴─────────────┴─────────┴─────────┘
```

- Každá oblast má výchozí pohledy, například Moje otevřené, Moje tým a Nedávno zobrazené. Uživatel si může uložit vlastní pohled, sdílený pohled pro tým spravuje admin.
- Pohled ukládá filtry seznamu a vybraný pohled se pozná podle shody filtrů, takže odkaz s filtry v URL ukáže stejný pohled. Neuložený filtr jde uložit jako nový pohled. V F1 jsou výchozí pohledy u Obchodů a Leadů (ADR-121). Řazení podle sloupce se ukládá do pohledu spolu s filtry (ADR-125).
- Sloupce lze přidat, odebrat, přesunout a měnit jejich šířku. Volba Sloupce nad seznamem nabízí pole záznamu, sloupec s názvem skrýt nejde a pořadí mění šipky, aby šlo ovládat klávesnicí. Šířka se mění tažením okraje záhlaví nebo šipkami na zaměřeném okraji.
- Výběr, pořadí a šířku sloupců si pamatuje prohlížeč pro uživatele a seznam. Uložený pohled nese výběr a pořadí sloupců a při výběru je nastaví, výchozí pohled sloupce nemění. Šířka se do pohledu neukládá (ADR-121). Když se u vybraného uloženého pohledu změní řazení nebo sloupce, nabídne se Uložit změny do pohledu. Mění jen autor soukromého pohledu a u pohledu týmu admin.
- Řazení kliknutím na záhlaví sloupce, druhé kliknutí obrátí směr. Řadit jde podle sloupců z tabulky záznamu, ne podle vlastníka ani firmy (ADR-125).
- Nedávno zobrazené jsou v nabídce hledání při prázdném dotazu a ukazují posledních 20 otevřených záznamů. Pamatuje si je jen prohlížeč po dobu relace, stejně jako přihlášení, a odhlášením se smažou (ADR-125, ADR-130).
- Hromadné akce v F1: změna vlastníka a export do CSV. Hromadná změna fáze v F1 není, protože každý přechod kontroluje brány.
- Stránkování je kurzorové podle API. Seznam načítá další stránku při posunu na konec.
- Ikony stavu v řádku: ⏸ pozastaveno, 🔒 zámek výmazu, ⚠ nesplněná brána nebo zneplatněné schválení. Každá ikona má textový popis pro čtečky a tooltip.

## 6. Stránka záznamu

Společná šablona pro firmu, kontakt, lead a obchod.

```
┌ Souhrn ─────────────────────────────────────────────────────────────┐
│ Obchod  ERP licence                               [Upravit] [⋯]     │
│ Alfa s.r.o. · vlastník J. Novák · 125 000 Kč · uzavření 15. 12.     │
│ Rychlé akce: [Zapsat hovor] [Nový úkol] [Pozastavit] [Spustit…]     │
├ Pruh fází ──────────────────────────────────────────────────────────┤
│ ✓ Kvalifikace ▸ ✓ Analýza ▸ ● Nabídka ▸ ○ Jednání 🔒 ▸ ○ Uzavření    │
├───────────────────────────────────────┬─────────────────────────────┤
│ Karty: Podrobnosti | Položky |        │ Podprocesy                  │
│        Související | Historie         │  Předprodej · dokončen ✓    │
│                                       │  Schválení slevy · čeká     │
│ (obsah karty)                         │   úroveň 1: P. Svoboda      │
│                                       │  Právní kontrola · Podpis   │
│                                       ├─────────────────────────────┤
│                                       │ Průběh                      │
│                                       │  dnes 10:12 e-mail          │
│                                       │  včera hovor 12 min         │
└───────────────────────────────────────┴─────────────────────────────┘
```

- **Souhrn** obsahuje název, typ záznamu, klíčová pole, hlavní akce a rychlé akce. Akce bez oprávnění se nezobrazí. Akce, kterou aktuální stav nedovoluje, je neaktivní a tooltip říká proč.
- **Karty** jsou Podrobnosti, Související a Historie. Obchod má navíc Položky. Poslední otevřená karta se pamatuje pro daný typ záznamu.
- **Pravý panel** ukazuje podprocesy a průběh. Na užší obrazovce se přesune pod karty.
- **Úpravy** probíhají přímo v poli (inline). Ukládá se jedním tlačítkem pro celý formulář, ne po polích, protože PATCH nese If-Match celého záznamu.
- **Pole, která spravuje jiný systém,** jsou jen pro čtení se štítkem zdroje. Je to IČO a DIČ po spárování s ERP (ADR-55) a ceníková cena položky.
- **Skrytá pole** bez oprávnění se nezobrazují vůbec. Marže a nákupní ceny bez `crm:products:cost` nejsou vidět ani jako prázdné pole (ADR-64, ADR-81).

### 6.1 Firma

- **Souhrn:** název, IČO, stav spárování s ERP, vlastník.
- **Související:** kontakty, obchody, leady z konverze, přílohy, vazby na příbuzné firmy (ADR-79).
- **IČO** se zadává jen při vytvoření. Formulář na to upozorní textem u pole (ADR-55).

### 6.2 Kontakt

- **Souhrn:** jméno, firma, e-mail, telefon, zdroj.
- **Související:** obchody, kde je kontakt hlavním kontaktem, v rozsahu dat uživatele (ADR-120). Pohled Kontakty ukazuje firmu kontaktu ve sloupci.
- **Průběh** ukazuje metadata a úryvky e-mailů z M365. Plné tělo e-mailu se otevře jen s `crm:mail:body` a otevření se zapíše do auditu (ADR-27).
- Aktivita v Průběhu ukazuje své přílohy se stažením. Při zápisu hovoru, schůzky nebo poznámky jde přidat soubory, nahrají se po uložení aktivity jako její přílohy (ADR-51, ADR-106).
- K poznámce jde nahrát hlasovou poznámku z mikrofonu, přehrát si ji před uložením a zahodit. U aktivity se přehraje po stisku Přehrát. Je to vlastní diktát, ne záznam hovoru (ADR-169).
- **Zámek výmazu:** kontakt s běžící žádostí o výmaz má v souhrnu pruh se zámkem a všechny akce jsou neaktivní (ADR-83, ADR-89).

### 6.3 Lead

- **Stavy** new, contacted, qualified, disqualified a converted jsou v souhrnu jako pruh stavů ve stejném stylu jako pruh fází obchodu.
- **Diskvalifikace** otevře dialog s povinným důvodem z číselníku.
- **Znovuotevření** je vidět jen s `crm:leads:reopen`.
- **Konverze** je průvodce o třech krocích:
  1. Firma: existující, nebo nová.
  2. Kontakt: existující, nebo nový.
  3. Obchod: založit, nebo ne, a pipeline.

  Poslední krok ukáže, které podprocesy se přenesou a které se zruší (ADR-66, ADR-73). Kroky bez oprávnění k vytvoření nabídnou jen výběr existujícího záznamu.
- **Duplicity:** při založení leadu se zobrazí upozornění na možné duplicity jen u záznamů v rozsahu dat uživatele (ADR-83).

### 6.4 Obchod

**Pruh fází**
- Ukazuje fáze pipeline v pořadí. Dokončené mají ✓, aktuální ●, budoucí ○.
- Fáze, na kterou se vztahuje nesplněná brána, má 🔒. Tooltip uvádí, co chybí, například „Chybí schválení slevy“.
  Stav bran dává operace getDealGates bez vedlejších účinků (ADR-119). Bez přístupu k ní pruh označí fáze s branou podle konfigurace pipeline.
- Kliknutí na fázi nabídne přechod.
  - **Výhra** otevře dialog s datem uzavření. Skutečnou částku převezme z částky obchodu a ukáže ji jen pro kontrolu (ADR-91).
  - **Prohra** otevře dialog s povinným důvodem a datem.
  - **Znovuotevření** vyžaduje důvod a je vidět jen s `crm:deals:reopen` a se zapnutou politikou `deal_reopen_enabled`.
- Neúspěšný přechod (409) ukáže seznam nesplněných bran z odpovědi a u každé odkaz na podproces, který ji splní.
- Návrat do dřívější fáze je povolený bez kontroly bran (ADR-87).

**Další akce**
- **Tabule** zobrazí obchody pipeline ve sloupcích podle fáze. Přetažení karty je stejný přechod jako kliknutí v pruhu fází a stejně se kontroluje. Odmítnuté přetažení vrátí kartu zpět a zobrazí důvod.
- **Pozastavení** je rychlá akce s datem obnovení a důvodem. Pozastavený obchod má v souhrnu pruh s datem obnovení a akcí Prodloužit (ADR-84).
- **Položky** jsou tabulka produktů z ERP. Ukazuje ceníkovou cenu, jednotkovou cenu, slevu a součet. Přepsání ceny je dostupné jen s politikou `line_item_price_override` allowed. Změna položek upozorní, že zneplatní schválení slevy, a vyžaduje potvrzení.
- **Změna pipeline** je akce v menu ⋯. Nabídne jen otevřené fáze cílové pipeline bez bran (ADR-87).
- **Nedostupné ERP** (503): tabulka položek zůstane v režimu čtení a ukáže čas posledních načtených dat.

## 7. Podprocesy a Ke zpracování

**Ke zpracování** je společná fronta pro předprodej, schválení slevy a právní kontrolu.

```
┌ Ke zpracování ─────────────── [Moje] [Moje role] [Bez řešitele] ┐
│ Typ             │ Záznam        │ Fáze / úroveň │ Lhůta         │
│ Schválení slevy │ ERP licence   │ úroveň 1      │ zbývá 4 h     │
│ Právní kontrola │ Servis 26     │ Posouzení     │ ⚠ po lhůtě    │
└─────────────────┴───────────────┴───────────────┴───────────────┘
```

**Fronta**
- **Moje** jsou úkoly přidělené uživateli. **Moje role** jsou úkoly ve frontě jeho role. **Bez řešitele** vidí jen držitel `crm:processes:manage` (ADR-76, ADR-97).
- Fronty Moje a Moje role ukazují i úkoly, jejichž záznam je mimo rozsah dat uživatele, jinak by přidělený řešitel svůj úkol nenašel. Fronta je parametr `queue` u `listProcesses` v kontraktu v1.11 (ADR-115).
- Úkol mimo rozsah dat uživatele lze otevřít jen jako detail podprocesu, rodiče a posuzovanou přílohu. Ostatní karty jsou skryté a UI upozorní, že přístup se zapisuje do auditu (ADR-99).

**Detail podprocesu**
- Má lineární průběh fází, řešitele, lhůtu, historii a akce.
- Akce jsou Posunout dál, Zamítnout (jen ve fázi s can_reject, s povinným komentářem), Zrušit a Přeřadit.
- Přeřazení nabídne jen uživatele, kteří splňují pravidla ADR-86 a ADR-97.

**Schválení slevy**
- Ukazuje úrovně pod sebou se stavem čeká, přiděleno, schváleno a zamítnuto.
- Ukazuje i snapshot částky a slevy, se kterými se žádalo.
- Schvalovatel má velká tlačítka Schválit a Zamítnout, zamítnutí vyžaduje komentář.
- Vlastník obchodu ani žadatel tlačítka nevidí.
- Bez `crm:products:cost` není vidět, kterou podmínkou úroveň vznikla (ADR-81).

**Právní kontrola**
- Ukazuje posuzovanou verzi smlouvy s náhledem, stav obálky DocuSign a akce:
  - **Odeslat k podpisu:** jen ve fázi podpisu.
  - **Nahrát novou verzi:** vrátí proces do posouzení a odvolá obálku podle politiky (ADR-80, ADR-88).
- Stav obálky se aktualizuje bez obnovení stránky.

## 7a. Reporty a nástěnky (ADR-183 až ADR-192)

- **Seznam reportů** je pohled s výchozími pohledy Všechny, Moje, Týmu a Firmy a filtrem druhu záznamů. Nový report zakládá držitel `crm:reports:write`, role jen pro čtení uložené reporty spouští.
- **Editor** má definici vlevo a náhled vpravo: druh záznamů a podoba (souhrn se seskupením, seznam záznamů), sloupce, nejvýš dvě úrovně seskupení s obdobím, výpočty, filtry včetně filtru přes odkaz, relativní období, řazení, limit řádků a měna výpočtů. Chyby se ukazují u polí stejně jako odpověď 422 z API.
- **Filtr přes odkaz** nabízí pole souvisejícího záznamu ve skupině Přes odkaz, například Firma › Stav. Počítá jen se souvisejícími záznamy, které uživatel smí vidět (ADR-187). Osobní údaj souvisejícího záznamu jde filtrovat jen jako prázdný nebo vyplněný.
- **Náhled** se spouští tlačítkem, protože spuštění stojí kvótu. Uložený report se spustí při otevření a znovu tlačítkem, vždy s rozsahem dat a oprávněními přihlášeného.
- **Uložení** volí viditelnost podle oprávnění (Jen já, Můj tým, Celá firma). Uložený report viditelnost nemění, jinou dostane uložením jako nový. Konflikt verzí řeší dialog 412 (sekce 9).
- **Výsledek** je tabulka se souhrny a mezisoučty, s informací o měně a přepočtu, předběžném kurzu, stropu řádků a času výpočtu. Export (R5) přibude do lišty výsledku.
- **Zobrazení** je součást uloženého reportu (ADR-189): tabulka, sloupcový graf (i skládaný), čárový graf v čase, koláč, prstenec nebo číslo s trendem proti předchozímu období. Editor nabízí jen podoby, které tvar souhrnu dovolí. Lišta výsledku má přepínač Graf a Tabulka. Graf je přístupný obrázek s popisem, prochází se šipkami a informaci nenese jen barva (legenda, vzory, značky, hodnoty). Koláč s více než osmi skupinami ukáže hlášku a tabulku.
- **Výběr záznamu ve filtru** nabízí u odkazu na firmu, kontakt, lead a obchod hledání v rozsahu dat (ADR-192). Uloží se jen záznam, ne jeho název, a záznam, který uživatel už nevidí, se ukáže jako Nedostupný záznam.
- **Nástěnka** skládá díly z uložených reportů v mřížce, se stejnou viditelností jako report (ADR-190). Filtr nástěnky (období, tým, vlastník, subjekt, záznam) zúží každý díl, kde to dává smysl, a platí až tlačítkem. Díly se počítají při otevření a tlačítkem Obnovit, každý s rozsahem dat čtenáře. Nedostupný report je stav dílu, ne chyba stránky.

## 8. Formuláře a dialogy

- Povinná pole mají hvězdičku a text „povinné“ pro čtečky.
- Validace probíhá v prohlížeči podle schématu z kontraktu. Chyby 422 z API se zobrazí u příslušných polí podle `errors[].field`, ostatní nahoře ve formuláři.
- Destruktivní a nevratné akce mají potvrzovací dialog s popisem důsledku a s tlačítkem pojmenovaným podle akce, ne „OK“. Jsou to archivace, zrušení podprocesu a schválení výmazu.
- Dialog se zavírá Esc, fokus zůstává uvnitř dialogu a po zavření se vrátí na prvek, který dialog otevřel.

## 9. Chyby, konflikty a prázdné stavy

| Situace | Chování UI |
|---|---|
| 401 | Tiché obnovení tokenu. Když se nepodaří, přihlášení s návratem na stejnou stránku a s uchovanou rozepsanou změnou. |
| 403 | Text „Na tuto akci nemáte oprávnění“ a název chybějícího oprávnění pro admina. |
| 404 | „Záznam neexistuje nebo k němu nemáte přístup.“ UI nerozlišuje, které z toho platí (ADR-28). |
| 409 | Důvod z odpovědi a nabídka dalšího kroku, například otevřít nesplněnou bránu. |
| 412 | Dialog „Záznam mezitím změnil jiný uživatel“ s porovnáním změněných polí a volbami Načíst znovu a Přepsat mými hodnotami. Přepsání pošle novou změnu s novou verzí. |
| 422 | Chyby u polí. |
| 503 z ERP nebo DocuSign | Pruh „Služba je dočasně nedostupná“, data jen pro čtení, opakování na tlačítko. |

- **Prázdný stav** pohledu má krátký text a jednu hlavní akci, například „Zatím žádné obchody. Vytvořit obchod“.
- **Načítání** ukazuje kostru obsahu, ne točící se kolečko přes celou stránku.
- **Opakované odeslání:** každá akce měnící data posílá Idempotency-Key, takže dvojklik ani opakované odeslání po výpadku sítě nic nezdvojí.

## 10. Upozornění

- **Zvonek v liště** ukazuje upozornění z podprocesů, SLA, nerozhodnutých žádostí, zneplatnění schválení a změn citlivých oprávnění.
- **Odkaz:** každé upozornění vede na záznam, kterého se týká.
- **Přečtení:** upozornění se označí jako přečtené otevřením. Všechna najednou lze označit jedním tlačítkem.
- **E-mailové kopie** upozornění se v F1 posílají jen u SLA a schvalování. Píšou se v jazyce příjemce.
- **Zdroj:** upozornění vznikají z událostí podprocesů, schvalování, výmazu a změn rolí. Počet nepřečtených se obnovuje jednou za minutu. E-mailové kopie navážou na odesílání pošty přes M365 (ADR-57, ADR-122).

## 11. Klávesové zkratky

Zkratky odpovídají běžným vzorům (ADR-85). Přehled otevře klávesa ?.

| Zkratka | Akce |
|---|---|
| Ctrl+K nebo Cmd+K | Globální hledání |
| / | Hledat v aktuálním pohledu |
| N | Nový záznam v aktuální oblasti |
| E | Upravit otevřený záznam |
| Ctrl+S nebo Cmd+S | Uložit formulář |
| Esc | Zavřít dialog nebo zrušit úpravu |
| J a K | Další a předchozí řádek v pohledu |
| Enter | Otevřít vybraný řádek |
| G potom O | Přejít na Obchody |
| G potom L | Přejít na Leady |
| G potom Z | Přejít na Ke zpracování |
| ? | Přehled zkratek |

Zkratky jedním písmenem nefungují, když je fokus v textovém poli. Uživatel je může vypnout v nastavení profilu kvůli čtečkám obrazovky.

## 12. Nastavení

Nastavení je samostatná oblast s vlastní navigací. Každá sekce ukazuje, kdo a kdy ji naposledy změnil. Každá změna vyžaduje důvod, protože se zapisuje do auditu.

**Obchody a procesy**
- **Pipeline:** editor fází s přetahováním pořadí, příznaky výhra a prohra a branami. Editor hned hlídá pravidla ADR-72 a ADR-87, tedy první otevřenou fázi bez bran a fázi prohry bez bran.
- **Definice podprocesů:** fáze, řešitel, lhůta a způsob dokončení. Uložení vytvoří novou verzi a editor upozorní, že běžící procesy zůstávají na staré (ADR-54).
- **Pravidla slev:** tabulka úrovní s podmínkami a schvalovateli. Prahy částek mají sloupec pro každou měnu (ADR-77). Skrytá maržová podmínka se zobrazí jako „Podmínka marže, skryto“ (ADR-81).
- **Číselníky:** důvody diskvalifikace a prohry s překlady.

**Oprávnění a organizace**
- **Politiky:** seznam s aktuální a výchozí hodnotou, popisem chování každé hodnoty a štítkem, zda se čte aktuálně, nebo ze snapshotu podprocesu (ADR-74).
- **Role a oprávnění:** matice rolí a oprávnění. Citlivá oprávnění mají štítek a změna vytvoří žádost ke schválení druhou osobou (ADR-78). Čekající žádosti jsou nahoře.
- **Organizace:** týmy a organizační přiřazení s platností od a do. Časová osa ukazuje historii nadřízených.

**Ostatní**
- **Jazyky:** seznam jazyků s pokrytím překladů. Editor textů UI má hledání podle klíče a textu, zobrazení chybějících překladů a kontrolu proměnných ICU při uložení (ADR-96).
- **Schránky a náhled e-mailů:** zapnutí synchronizace M365 a nastavení náhledu metadat podřízených (ADR-42, ADR-57).
- **Soukromí:** žádosti o výmaz se stavem a rozsahem zahrnutých záznamů. Schvalovatel vidí celý rozsah před rozhodnutím a žadatel nevidí tlačítko Schválit (ADR-59, ADR-89).

## 13. Jazyky a formáty

- **Jazyk uživatele** se volí v profilu. Výchozí je jazyk firmy z politiky `default_locale` (ADR-96).
- **Změna jazyka** se projeví bez odhlášení.
- **Formát dat, čísel a měn** se řídí jazykem uživatele přes Intl. Časové údaje se zobrazují v efektivním pásmu uživatele (vlastní pásmo z profilu, jinak pásmo právního subjektu, ADR-180) a pásmo je uvedené u lhůt.

### 13.1 Formátování podle jazyka (G6)

- **Jediné místo.** Čísla, částky, procenta, data, časy, seznamy, velikosti souborů a délky nahrávek formátuje jen `apps/web/src/i18n/format.ts` přes Intl podle jazyka uživatele. Komponenty berou funkce z `useI18n()` (`number`, `percent`, `money`, `date`, `dateTime`, `time`, `weekday`, `month`, `list`, `fileSize`, `duration`). Architektonický test `apps/web/test/noManualFormat.test.ts` zakazuje ve zdrojích webu ruční formátování (`toFixed`, `toLocaleString`, formátovače Intl mimo modul, místní gettery data, ruční skládání data, `toISOString().slice(0, 10)`, `join(', ')`, ruční procento, `replace(',', '.')`, pevný jazyk jako trik na formát). Výjimka platí jen pro jmenovaný soubor a vzor s důvodem a test hlídá, že se ještě používá.
- **Měny** nabízí výběr podle politiky `allowed_currencies` v jejím pořadí s názvem měny v jazyce uživatele (`currencyName`). Výchozí měna nového obchodu je měna výchozího subjektu, pokud je povolená. Uložená měna, kterou admin z politiky odebral, zůstává v úpravě obchodu v nabídce s upozorněním, novou částku v ní API nepřijme (ADR-181).
- **Částky** jsou v API řetězce a formátují se jako řetězec bez převodu na Number, takže se neztratí přesnost. Symbol a pořadí měny určuje jazyk (1 234,50 Kč, 1.234,50 €, £1,234.50, $1,234.50).
- **Procenta** v textech ICU mají tvar `{value, number, ::percent .##}`, aby se sleva 12,5 % nezaokrouhlila na 13 %. Mezeru před znakem % dává jazyk (cs, de, es ano, pl, it, en ne).
- **Seznamy** se vyjmenují podle jazyka (cs „a, b a c“, en-US „a, b, and c“). Totéž platí pro seznamy v chybách API, které parametr předávají jako pole a překlad ho vyjmenuje v jazyce uživatele.
- **Kalendářní den** bez času (RRRR-MM-DD) se nikdy neposouvá podle pásma, formátuje se jako týž den všude. **Okamžik** (datum s časem) se zobrazuje v efektivním pásmu uživatele `effective_time_zone` z `/v1/users/me` (ADR-180): vlastní `time_zone`, jinak pásmo právního subjektu (dnes výchozího), jinak `company_timezone`. Změna pásma v profilu se projeví hned. Firemní den pro denní lhůty a kvóty zůstává v `company_timezone`.
- **Vstup data a času.** Pole `datetime-local` se čte i plní ve stejném pásmu, ve kterém web časy zobrazuje, ne v pásmu prohlížeče. Neexistující čas při přechodu na letní čas se posune dopředu (02:30 je 03:30), dvojznačný čas při návratu na zimní čas je první výskyt. Dnešek (výchozí datum uzavření, filtr auditu, rok kalendáře) se bere v pásmu zobrazení.
- **Vstup čísel a částek** čte jedna funkce `parseDecimal` (a `parseAmount` pro tvar Money) podle jazyka. Desetinný oddělovač je jediný podle jazyka (čárka v cs, de, pl, es, it, tečka v en), takže 12.5 v češtině neprojde místo tiché záměny. Oddělovač tisíců jazyka a mezery jsou volitelné, skupiny za nimi musí mít tři číslice (1.5 v němčině není 15). Hodnota se do pole vrací bez oddělovačů tisíců (`decimalInput`).
- **Rozvržení** musí unést o 40 % delší texty, než mají české. Texty se nezkracují ořezem bez tooltipu.
- **Chybějící překlad** se zobrazí ve fallback jazyce, nikdy jako klíč.
- Jazyky psané zprava doleva F1 nepodporuje. Rozvržení se ale staví na logických vlastnostech CSS, aby se daly doplnit.

## 14. Vizuální styl

Vizuální styl je vlastní a navrhne ho grafik. Tato pravidla platí pro návrh:

- **Design tokens:** barvy, typografie, mezery, zaoblení a stíny se definují jako tokeny. Komponenty nepoužívají pevné hodnoty.
- **Barva:** primární barva značky CRM a sémantické barvy pro úspěch, varování, chybu a informaci. Kontrast textu aspoň 4,5 : 1, u velkého textu a ikon 3 : 1.
- **Písmo:** písmo s licencí pro webové použití a s plnou podporou češtiny. Číslice v tabulkách jsou tabulární.
- **Hustota:** výchozí kompaktní hustota pro práci se seznamy a pohodlná hustota jako volba v profilu.
- **Ikony:** vlastní, nebo z knihovny s otevřenou licencí. Každá ikona bez textu má popisek pro čtečky.
- **Režimy:** světlý režim v F1 a tmavý režim připravený tokeny pro pozdější fázi.

## 15. Měření a pilot

- **Hlavní úlohy pilotu,** které se měří časem a počtem kroků:
  1. založení leadu
  2. konverze
  3. posun obchodu do výhry přes brány
  4. schválení slevy
  5. odeslání smlouvy k podpisu
- **Testy použitelnosti** s pěti uživateli pilotu před spuštěním a po čtyřech týdnech.
- **Přístupnost** se kontroluje automaticky v CI a ručně s klávesnicí a čtečkou obrazovky u hlavních úloh. V CI ji ověřují testy v jsdom a testy hlavních úloh ve skutečném prohlížeči s kontrolou WCAG 2.2 AA včetně kontrastu a reflow při 320 CSS px (ADR-134).
- **Právník** posoudí podobnost obrazovek před pilotem (ADR-71).

## 16. Otevřené otázky

- Vizuální návrh a logo od grafika.
- Rozsah mobilního použití po F1.
- Zda sdílené pohledy pro tým smí vytvářet i manažer, nebo jen admin.
