# Kurzy ČNB a přepočet měn

Stahování kurzovního lístku ČNB, doplnění historie a postup při alertu. Řídí se ADR-177 a ADR-179, kalendáře dnů vyhlášení ADR-178.

## Jak to funguje

Konektor `fx` (vypínatelný kill switchem `module.fx`, ADR-137) stahuje textový výstup kurzovního lístku devizového trhu ČNB jen přes bránu odchozích volání se systémem `cnb` (ADR-163):

- `denni_kurz.txt?date=DD.MM.RRRR` vrací lístek platný k požadovanému dni. První řádek je datum vyhlášení a pořadové číslo (`18.12.2026 #243`), druhý záhlaví `země|měna|množství|kód|kurz`, dál řádek na měnu s desetinnou čárkou. Kurz platí za množství jednotek (například `Filipíny|peso|100|PHP|35,674`). Pro víkend, svátek a den před vyhlášením ČNB vrátí poslední vyhlášený lístek s jeho datem.
- `rok.txt?rok=RRRR` má záhlaví `Datum|1 AUD|100 HUF|...` a řádek na den vyhlášení. Záhlaví se opakuje před dnem, kdy se změnil seznam měn.

Formát a adresy jsou ověřené 24. 12. 2026 podle stránky ČNB Kurzy devizového trhu na www stránkách ČNB. ČNB vyhlašuje kurzy v české pracovní dny kolem 14:30. Výchozí adresa je `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/`, přepíše ji proměnná `FX_CNB_BASE_URL` (https, končí lomítkem). Limit jednoho volání je `FX_REQUEST_TIMEOUT_MS`, výchozí 15000.

Úloha `fx.cnb_daily` běží každých 30 minut v jedné replice pod lease. Jde od dneška (před 14:30 od včerejška) zpět po poslední potvrzený den. Jeden požadavek na den D vrátí lístek L a potvrdí všechny dny od L do D, takže víkend nebo svátek stojí jediný požadavek. Dnešek se potvrdí dnešním lístkem, nebo od 15:30 bez vyhlášení, když je podle kalendáře `CZ` nepracovní (víkend, státní svátek) a od posledního lístku ani od posledního potvrzeného dne nechybí žádný český pracovní den (ADR-179). Dostane pak lístek posledního pracovního dne bez příznaku `provisional`. Pracovní den bez dnešního lístku zůstane nepotvrzený i po 15:30 a další běh to zkusí znovu. Potvrzení vyžaduje odpověď ČNB, bez spojení den zůstane předběžný. Kalendář `CZ` je kalendář zdroje, ne kalendář subjektu, protože ČNB vyhlašuje podle českých pracovních dnů. Prázdná databáze začne jen posledním lístkem. Úloha stáhne nejvýš 40 lístků za běh, delší výpadek doplní admin.

Ukládá se každá měna z lístku do `fx.rates`, den vyhlášení do `fx.lists` a potvrzený kalendářní den s platným lístkem do `fx.days`. Den potvrzený bez vyhlášení nese verzi kalendáře `CZ` v `calendar_version`. Uložení je idempotentní a opravený kurz se přepíše.

Potvrzený den se nemění ani po pozdější úpravě kalendáře `CZ`, úloha ho znovu nevyhodnocuje. Lístek, který ČNB k potvrzenému dni přesto vyhlásí (mimořádně, nebo protože kalendář den chybně vede jako svátek), platí přednostně: vyhlášený do 15:30 vezme úloha běžnou cestou, pozdější zapíše ruční stažení toho dne nebo běh, který lístek dostane.

Každý dokončený běh úlohy se zapíše do `fx.daily_runs` s výsledkem (`completed`, `up_to_date`, `deferred`, `failed`), časem, dnem a počtem měn nejnovějšího lístku, počty lístků a potvrzených dnů a kódem chyby (`unavailable`, `timeout`, `http_status`, `invalid_response`, `internal`) bez textu odpovědi. Běhy starší 30 dní úloha maže. `GET /v1/exchange-rate-runs` vrací posledních 20 běhů každému přihlášenému, kód chyby jen správci s `crm:settings:admin`.

## Obrazovka v aplikaci

Nastavení, oddíl Kurzy měn, vidí každý přihlášený se zapnutým konektorem. Ukazuje stav (zdroj, zapnutí konektoru, den posledního lístku, předběžný nebo potvrzený kurz pro dnešek a poslední automatický běh s výsledkem, časem a lístkem), kurzy k vybranému dni, vývoj kurzu jedné měny za období nejvýš rok s grafem a tabulkou a přepočet částky k datu s použitým kurzem. Správce s `crm:settings:admin` tam navíc vidí příčinu selhaného automatického běhu, poslední ruční stažení, ruční stažení a doplnění historie se stavem úlohy a historii stažení. S vypnutým konektorem vidí oddíl jen správce, se stavem Vypnuté a odkazem na Moduly a funkce.

## Pravidla přepočtu

- Kurz k datu: potvrzený den má svůj lístek (víkend a svátek lístek posledního pracovního dne). Den po posledním potvrzeném dni dostane poslední dostupný lístek a `provisional: true`. Dnešní víkend nebo svátek je předběžný do 15:30, potom ho úloha potvrdí. Nepotvrzený den uvnitř stažené historie vrací 404 `exchange-rate-missing`, starší lístek se nedosadí.
- Přepočet z měny A do B jde vždy přes CZK a zaokrouhluje se na setiny matematicky.
- Reporty a forecast přepočítají obchod do měny jeho právního subjektu, uzavřený kurzem k datu uzavření, otevřený kurzem posledního dostupného dne. Souhrn za skupinu je v měně z politiky `group_currency`. Prahy slev se nepřepočítávají (ADR-77).
- Měny obchodů určuje politika `allowed_currencies` (výchozí CZK a EUR). Další měnu přidejte až po doplnění jejích prahů v pravidlech slev, jinak každá sleva v ní vyžaduje schválení. Přidat do ní nebo nastavit jako `group_currency` jde jen CZK a měny posledního staženého lístku, s vypnutým konektorem nebo bez staženého lístku jen CZK (ADR-181). Po prvním nasazení proto nejdřív stáhněte lístek, teprve potom přidávejte měny. Měna, která z lístku ČNB později zmizí, v politice zůstane a nové kurzy k ní nebudou, přepočet pak vrátí 404.

## Nasazení

1. **Egress.** Pod API potřebuje odchozí HTTPS na `www.cnb.cz:443`. NetworkPolicy cíl podle jména povolit neumí, egress allowlist podle FQDN je otevřený bod provozu (zadání 0.6). Do jeho vyřešení musí provoz cíl propustit ručně. Tajemství konektor nepotřebuje.
2. **Doplnění historie.** Po prvním nasazení admin doplní kurzy za období, které reporty potřebují (například dva roky zpět, podle rozsahu importu ADR-146):

   ```
   POST /v1/settings/exchange-rates/fetches
   Idempotency-Key: <uuid>
   { "from": "2025-01-01", "to": "2026-12-24" }
   ```

   V aplikaci totéž udělá správce v Nastavení, oddíl Kurzy měn, část Ruční stažení kurzů: v Doplnění historie zadá Od a Do, klikne na Doplnit kurzy a období potvrdí v dialogu. Obrazovka ukazuje stav úlohy (čeká ve frontě, probíhá, dokončeno s počty lístků, kurzů a potvrzených dnů, nebo selhalo s příčinou) a historii posledních 20 stažení. Tlačítko Stáhnout dnešní lístek založí stažení za dnešek. Den, ke kterému kurz chybí, nabídne správci u tabulky kurzů i u přepočtu tlačítko Doplnit kurzy k tomuto dni, které období předvyplní.

   Stažení zpracuje úloha `fx.fetches` z ročních souborů ČNB mimo požadavek. Stav a počty ukáže `GET /v1/settings/exchange-rates/fetches/{id}` (`completed`, nebo `failed` s kódem `unavailable`, `timeout`, `http_status`, `invalid_response`). Opakování stejného období nic nezdvojí. Založení i dokončení se audituje (`fx.fetch_requested`, `fx.fetch_completed`, `fx.fetch_failed`).
3. **Pravidla alertů.** Pravidlo `CrmFxRatesMissing` je v PrometheusRule `crm-api`. Platí jen tam, kde Prometheus PrometheusRule načítá (otevřený bod v CLAUDE.md).

## Metriky a alert

- `crm_fx_rates_missing_working_days`: počet českých pracovních dnů od posledního uloženého lístku nebo posledního potvrzeného dne (pozdějšího z nich), za které lístek chybí. Svátky a víkendy bere z kalendáře `CZ` (ADR-178) stejnou funkcí jako potvrzení dneška (ADR-179), dnešek se počítá až po 15:30. Potvrzený den po úpravě kalendáře znovu nezapočte. Bez lístku hlásí strop 30.
- `crm_fx_last_rate_age_seconds`: stáří posledního lístku od jeho vyhlášení ve 14:30, bez lístku 0.
- `crm_module_enabled{module="fx"}`: 1 se zapnutým konektorem.
- `crm_outbound_requests_total{system="cnb"}` a další metriky brány odchozích volání (`docs/provoz/kvoty.md`).

**CrmFxRatesMissing** (warning): lístek chybí aspoň jeden pracovní den déle než dvě hodiny a konektor je zapnutý. Postup:

1. Výsledek posledních běhů ukáže správci Nastavení, oddíl Kurzy měn (Poslední automatický běh), nebo `GET /v1/exchange-rate-runs` s kódem chyby. Podrobnosti jsou v logu podu pod `chyba úlohy plánovače` s úlohou `fx.cnb_daily`. Kód `internal` znamená chybu mimo ČNB (databáze, ztráta lease), příčina je jen v logu. Chyba `ČNB: unavailable` nebo `ČNB: timeout` znamená nedostupnou síť, zkontrolovat egress na `www.cnb.cz`. `ČNB: http_status` nebo `invalid_response` znamená změnu výstupu ČNB, ověřit adresu a formát podle stránky ČNB a případně opravit parser v `apps/api/src/modules/fx/cnb.ts`.
2. Zkontrolovat, zda ČNB lístek opravdu vyhlásila. Mimořádný den bez vyhlášení (firemní den v kalendáři `CZ` není den bez vyhlášení) ukazatel zvýší. Kalendář `CZ` má obsahovat jen státní svátky, firemní dny patří do kalendáře, který ho rozšiřuje.
3. Po opravě úloha díru doplní sama do 40 lístků. Delší výpadek doplnit ručním stažením podle bodu 2 nasazení, přes API nebo v Nastavení, oddíl Kurzy měn. Stav kurzů tam ukáže den posledního lístku, zda je kurz pro dnešek předběžný, a výsledek posledního automatického běhu.
4. Vypnutí konektoru kill switchem alert ztiší, přepočet pak vrací 503 `module-disabled`.
