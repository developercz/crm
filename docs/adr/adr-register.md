# Registr architektonických rozhodnutí (ADR) – CRM

Stav: schváleno uživatelem. Změna ADR vyžaduje nový záznam, který nahrazuje starý.

| ID | Oblast | Rozhodnutí | Stav |
|---|---|---|---|
| ADR-23 | Identita | Keycloak jako OIDC identity provider. Správa realmu přes Terraform nebo Admin API. Realm Import CR jen pro počáteční vytvoření. | schváleno |
| ADR-24 | Integrace | ERP přes adaptér podle jeho OpenAPI. Přímý přístup do databáze ERP se nepoužívá. | schváleno |
| ADR-25 | Integrace | Jednotný kontrakt pro příchozí webhooky. Tenký webhook: uložit do inboxu, odpovědět 202, data stáhnout přes API. | schváleno |
| ADR-26 | Plán | F1 na 4 měsíce, F2 a F3 jako plánované fáze. | nahrazeno ADR-52 |
| ADR-27 | E-mail | Výchozí ukládání e-mailů jen jako metadata a úryvek. Plné tělo jen pro explicitně zapnuté případy s logováním přístupu. | schváleno, pilot čeká na stanovisko právníka |
| ADR-28 | Oprávnění | Role, rozsah dat a výjimky sdílení. Hierarchie v CRM. Náhled metadat e-mailů podřízených je přepínatelný (viz ADR-42). | schváleno, detail závisí na stanovisku právníka |
| ADR-29 | Síť | Tři hosty (crm, inbound, auth) a egress allowlist. | schváleno |
| ADR-30 | Bezpečnost | Šifrování tokenů přes správce klíčů s rotací. | schváleno |
| ADR-31 | Lead | Stavový model leadu s pevnými přechody. | schváleno |
| ADR-32 | Obchod | Historie změn obchodu jako vstup pro forecast ve F2. | schváleno |
| ADR-33 | Architektura | Modulární monolit s registrem modulů. Runtime pluginy a mikroslužby zamítnuty pro v1. | schváleno |
| ADR-34 | Architektura | Feature flagy pro aktivaci modulů, kill switch bez nasazení. | schváleno |
| ADR-35 | Architektura | Schéma v Postgresu na modul, cizí klíče jen do jádra. | schváleno |
| ADR-36 | Architektura | Verzované události se schématem v registru. | schváleno |
| ADR-37 | Architektura | Architektonické testy vynucující hranice a závislosti. | schváleno |
| ADR-38 | Architektura | Kategorie modulů: doménový, konektor, rozšíření, platforma. | schváleno |
| ADR-39 | Obchod | Návrat do dřívější fáze je povolen. | schváleno |
| ADR-40 | Obchod | Pravděpodobnost je odvozena z fáze. Historie uchovává hodnotu platnou při každém přechodu. | schváleno |
| ADR-41 | Obchod | Znovuotevření uzavřeného obchodu je povoleno oprávněným rolím bez časového limitu. Každý krok se loguje. Admin může funkci vypnout. | schváleno |
| ADR-42 | Oprávnění | Náhled metadat e-mailů podřízeného je přepínatelný na úrovni firmy nebo týmu. Výchozí stav vypnuto. Změny se auditují a projeví se do 60 sekund. | schváleno |
| ADR-43 | Integrace | Registrace addonu v Shoptet partnerské sekci začíná v týdnu 1 jako nezávislý krok. | schváleno |
| ADR-44 | Lead | Přidán stav „kontaktován“ (contacted). Přechod nastane explicitně nebo prvním zaznamenaným kontaktem. Stavový model: new, contacted, qualified, disqualified, converted. Konverze zůstává konečná. | schváleno |
| ADR-45 | Obchod | Stav obchodu open, won, lost je odvozen pouze z příznaku is_won a is_lost fáze. Samostatné stavové pole a endpoint /status se ruší. Uzavření a znovuotevření jsou změnou fáze. | schváleno |
| ADR-46 | Obchod | Kategorie forecastu obsahuje „omitted“ (vynechat). Při uzavření obchodu se zapisuje skutečná částka a datum uzavření. Důvod ztráty je povinný u prohraného obchodu. | schváleno |
| ADR-47 | Číselníky | Důvody diskvalifikace leadu a důvody prohry obchodu jsou konfigurovatelné číselníky spravované adminem. Kód je neměnný, položku lze jen deaktivovat. Výchozí hodnoty podle Dynamics 365 (lead: lost, cannot_contact, no_longer_interested, cancelled, obchod: cancelled, out_sold, price, no_decision). Volný text je jen doplňková poznámka. | schváleno |
| ADR-48 | Obchod | Pozastavení obchodu jako příznak on_hold s datem obnovení, nezávislý na fázi. Pozastavený obchod spadá automaticky do kategorie forecastu omitted. Každá změna se audituje. | schváleno |
| ADR-49 | Obchod | Hlavní obchodní pipeline zůstává jediným zdrojem stavu, pravděpodobnosti a forecastu (ADR-45 platí). Předprodej, schválení slevy a právní kontrola jsou podprocesy s vlastními fázemi, řešiteli a SLA. Mohou běžet souběžně. Pipeline je vynucuje jako brány při přechodu fáze, porušení vrací 409. Předprodej lze připojit k leadu i k obchodu a při konverzi se přenáší s historií. Vlastní jednoduchý model procesů, BPMN engine zamítnut pro v1. Nový doménový modul D8 Procesy obchodu. | schváleno |
| ADR-50 | Obchod | Schválení slevy na více úrovních. Pravidla kombinují procento slevy, absolutní částku slevy a marži. Schvalovatel se určuje z hierarchie platné k datu. Úrovně jdou za sebou. Změna částky nebo slevy po schválení schválení zruší. Pravidla podle procenta a částky platí od začátku F1. Pravidla podle marže se zapnou feature flagem, jakmile poběží čtení nákupních cen z ERP (ADR-53). | schváleno |
| ADR-51 | Integrace | Elektronický podpis přes DocuSign jako konektorový modul. Stav obálky se přijímá přes DocuSign Connect (JSON SIM, HMAC v hlavičce X-DocuSign-Signature-1) podle ADR-25 a promítá do procesu právní kontroly. Rozhoduje jen stav celé obálky completed, ne podpis jednotlivce. Samostatný DMS se nepoužívá. Smlouvy jsou přílohy v CRM ve verzích, podepsaná verze se po completed stáhne z DocuSign a uloží jako nová příloha. | schváleno |
| ADR-52 | Plán | Nahrazuje ADR-26. F1 se prodlužuje o 6 týdnů na zhruba 5,5 měsíce a obsahuje procesy obchodu (D8), brány, víceúrovňové schvalování slev, předprodej, pozastavení obchodu, konektor DocuSign a čtení nákupních cen z ERP. F2 a F3 se posouvají o stejnou dobu. | schváleno |
| ADR-53 | Obchod | Obchod má položky (produkt, množství, jednotková cena, sleva). Produkt je externí objekt z ERP podle ADR-24, nákupní cena se čte z ERP přes adaptér s cache. Pokud má obchod položky, částka obchodu je jejich součet a nedá se zadat ručně. Marže se počítá ze součtu nákupních cen. Úzká část adaptéru ERP (produkty a ceny) se přesouvá do F1, zbytek ERP zůstává v F3. | schváleno |
| ADR-54 | Obchod | Pipeline a definice podprocesů D8 spravuje admin přes API, ne jen počáteční data. Fázi s obchody nelze odebrat, jen archivovat. U fáze s obchody nelze měnit is_won ani is_lost, protože by se změnil odvozený stav existujících obchodů (ADR-45). Změna pravděpodobnosti nebo kategorie forecastu se nepromítá zpětně do historie (ADR-40). Definice podprocesu je verzovaná a běžící instance dobíhají podle verze platné při spuštění. Každá změna se audituje. | schváleno |
| ADR-55 | Integrace | IČO firmy se v CRM zadává jen při vytvoření, protože bez něj nefunguje deduplikace ani spárování s ERP. Po vytvoření ho přes CRM nelze změnit. DIČ spravuje jen ERP. Po spárování nese firma erp_id a IČO i DIČ přebírá z ERP podle ADR-24. | schváleno |
| ADR-56 | Oprávnění | Token z Keycloaku nese jen role (ADR-23). Jemná oprávnění odvozuje CRM z rolí podle katalogu v kontraktu (x-permission-catalog), každá operace uvádí vyžadovaná oprávnění v x-required-permissions. Přiřazení oprávnění rolím mění admin a změny se auditují. Rozsah dat (vlastní, tým, vše) zůstává v ADR-28. Oprávnění crm:mail:body není ve výchozím stavu přiřazeno žádné roli (ADR-27). Scopes v tokenu zamítnuty, protože by změna oprávnění vyžadovala úpravu realmu a nový token. | schváleno |
