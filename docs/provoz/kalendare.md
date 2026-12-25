# Pracovní kalendáře a lhůty v pracovním čase

Správa kalendářů, časové pásmo uživatele a zapnutí lhůt v pracovním čase. Řídí se ADR-178.

## Kalendáře

Kalendáře spravuje držitel `crm:settings:admin` v nastavení na obrazovce Pracovní kalendáře nebo přes `/v1/settings/calendars`. Kalendář má pracovní dny v týdnu, pracovní dobu (jen pro lhůty v pracovních hodinách) a pravidla svátků:

- každoroční datum (měsíc a den),
- posun od velikonoční neděle ve dnech (Velký pátek −2, Velikonoční pondělí 1, Boží tělo 60),
- n-tý nebo poslední den v týdnu v měsíci (například první pondělí v květnu),
- jednorázové datum,
- volitelně roky platnosti a náhradní den svátku na víkend: sobota na pátek a neděle na pondělí (USA), nebo nejbližší další pracovní den, který není svátkem (Spojené království).

Migrace zakládá kalendáře `CZ`, `DE`, `PL`, `ES`, `IT`, `US` (federální svátky), `GB-ENG` (Anglie a Wales), `GB-SCT` a `GB-NIR`. Německo a Španělsko mají jen celostátní svátky. Svátky spolkové země, regionu, státu USA nebo firemní dny admin přidá novým kalendářem, který rozšiřuje celostátní (pole Rozšiřuje kalendář), například `DE-BY` nad `DE` s Třemi králi, Božím tělem a Všemi svatými. Rozšíření je jen jednoúrovňové.

Výchozí právní subjekt má kalendář `CZ`. Kalendář subjektu ani rozšiřovaný kalendář nejde archivovat. Změnu kalendáře subjektu přinese správa subjektů (G1).

Kalendář `CZ` používá i konektor kurzů pro dny vyhlášení ČNB (`docs/provoz/kurzy.md`): podle něj od 15:30 potvrdí dnešní víkend nebo svátek bez vyhlášení a počítá chybějící lístky pro alert (ADR-179). Proto má obsahovat jen státní svátky a firemní dny patří do kalendáře, který ho rozšiřuje. Den přidaný do `CZ` omylem by konektor potvrdil starším lístkem, pokud ČNB do 15:30 nic nevyhlásí. Už potvrzené dny úprava kalendáře nemění.

Po úpravě pravidel zkontrolovat výsledek v náhledu Svátky v roce (`GET /v1/settings/calendars/{id}/days?year=RRRR`), hlavně náhradní dny. Změna platí pro lhůty spočítané po ní. Uložené lhůty se nepřepočítají a běžící podproces počítá dál podle snapshotu kalendáře ze spuštění.

## Zapnutí lhůt v pracovním čase

Výchozí stav po nasazení je beze změny: lhůty se počítají ve skutečných hodinách. Admin zapne pracovní čas politikami v nastavení:

- `process_sla_time_basis` pro `sla_hours` fází předprodeje a právní kontroly a úrovní schválení slevy. Čte se při spuštění podprocesu a ukládá do jeho snapshotu.
- `lead_first_response_time_basis` pro lhůtu první reakce na lead. Čte se při založení leadu.

Hodnoty: `elapsed` (skutečný čas), `working_days` (hodiny běží jen v pracovní dny, celých 24 hodin) a `working_hours` (hodiny běží jen v pracovní době). Při přechodu na `working_hours` je potřeba přepočítat `sla_hours` v definicích a `lead_first_response_hours`: 24 hodin pracovní doby 8 až 17 jsou necelé tři pracovní dny.

Pracovní den a pracovní doba se vyhodnotí v pásmu přiděleného řešitele, schvalovatele nebo vlastníka leadu, ve frontě role a bez volby pásma v pásmu právního subjektu. Uživatel si pásmo nastaví v nabídce profilu Časové pásmo, bez volby platí pásmo subjektu.

Pozastavení obchodu, připomínka konce pozastavení, lhůta žádosti o výmaz a denní kvóty se v pracovním čase nepočítají (ADR-178 bod 5).
