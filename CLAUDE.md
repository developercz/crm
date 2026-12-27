# CRM – kontext projektu

Vlastní CRM jako náhrada HubSpotu. Až 100 uživatelů. Tým 3 vývojářů na plný úvazek. Vlastník a architekt: Josef.

## Závazná pravidla

- **Žádný kód bez pokynu.** Kód, migrace, Dockerfile ani manifesty se nepíšou, dokud vlastník výslovně nenapíše „kóduj“. Do té doby jen návrh, ADR a kontrakt.
- Komunikace a dokumentace česky.
- V generovaných textech nepoužívat středníky.
- Žádné obezličky. Řešit příčinu.
- Každé architektonické rozhodnutí je ADR v `docs/adr/adr-register.md`. Změna rozhodnutí znamená nový ADR, který starý nahrazuje. Starý se nemaže.
- Kontrakt API je `docs/api/crm-openapi-v1.48.yaml` (OpenAPI 3.1). Implementace se řídí kontraktem, ne naopak. Změna kontraktu znamená novou verzi souboru a validaci přes `openapi-spec-validator`. Validátor nehlídá nulovatelnost, proto se píše `type: [string, 'null']`, nikdy `nullable`.
- Pravidla, která se mohou měnit, se nepíšou natvrdo. Jsou to politiky v `/v1/settings/policies` s výchozí hodnotou, nebo oprávnění přiřazená rolím přes `/v1/settings/roles`. Změna nepůsobí zpětně. Každá politika uvádí v `x-policy-evaluation`, zda se čte aktuální hodnota, nebo `policy_snapshot` podprocesu (ADR-62, ADR-74). Citlivá oprávnění mění jen schválení druhou osobou (ADR-78).
- Tajemství nikdy v gitu. Správce klíčů s rotací (ADR-30).

## Platforma

- Node.js 26 v Docker image. Vícestupňový build, běh pod uživatelem bez rootu, souborový systém jen pro čtení, image připnutý přes digest. Před implementací ověřit dostupnost tagu a stav LTS.
- Kubernetes bez Helmu. Kustomize s base a overlay pro každé prostředí, digest v overlay, CI renderuje a validuje každé overlay (ADR-60), kubeconform běží bez sítě jen nad schématy připnutými v deploy/schemas s otisky SHA-256 a aktualizují se skriptem deploy/update-schemas.py (docs/provoz/schemata-kubernetes.md). Pod Security restricted, NetworkPolicy default deny, HPA, PDB, ExternalSecrets, migrace jako pre-sync hook (ArgoCD). Měsíční partition aktivit zakládá úloha plánovače aplikace pro aktuální měsíc a tři následující, ne CronJob (ADR-140, ADR-145).
- Postgres 16+ (CloudNativePG nebo spravovaný). Redis pro kvóty.
- Keycloak jako OIDC IdP (ADR-23). Realm se spravuje přes Terraform nebo Admin API, Realm Import CR jen pro první vytvoření. Token nese jen role, oprávnění odvozuje CRM podle katalogu v kontraktu (ADR-56). Role uživatelům jen přes Terraform s revizí druhou osobou a nový držitel citlivého oprávnění vyvolá alert critical a upozornění adminů v aplikaci (ADR-90, ADR-165). Citlivé je i crm:processes:queue (práce z fronty role), proto je citlivá role legal a každá role s frontou (ADR-175). Přístupový token platí 5 minut (ADR-152), delší token nebo token bez iat CRM odmítne s 401 (ADR-156). Stav uživatele (aktivní, zakázaný) se přebírá z Keycloaku a kroky neaktivního uživatele se přeřadí eskalací (ADR-138, ADR-150).
- Observabilita: metriky pro Prometheus, JSON logy bez osobních údajů, OpenTelemetry. SLO 99,5 % dostupnosti API za 30 dní, chyba je 5xx kromě vypnutého modulu, nedostupného cizího systému a limitu cizího systému (ADR-164), ruční instrumentace s povoleným seznamem atributů (ADR-161).
- Zálohy: WAL archiv, PITR 30 dní, test obnovy čtvrtletně.

## Architektura

- **Modulární monolit** s registrem modulů (ADR-33). Moduly se přidávají bez výpadku: rolling deploy, jen aditivní online migrace, feature flagy a kill switch (ADR-34, ADR-137, nevypnutelné jsou platform, audit, access, settings, privacy, org, i18n, inbound, core, deals, leads, processes a dedupe podle ADR-151 a ADR-155), verzované události (ADR-36) podle katalogu v `docs/events` bez osobních údajů, uchování 30 dní (ADR-61). Do prvního nasazení producenta se v1 smí měnit (ADR-75). Výmaz běží ve fázích podle registru modulů (ADR-67).
- Oprávnění se vyhodnocují fail-closed. Prázdný seznam oprávnění jen u operací z x-authenticated-only, neznámé rozšíření nebo trasa mimo kontrakt zastaví start. Hlídá to architektonický test (ADR-94).
- Kategorie modulů: doménový, konektor, rozšíření, platforma (ADR-38). Graf závislostí je acyklický podle skutečných importů, obousměrné vazby jen přes porty, volitelný port se nepočítá do závislostí kill switche (ADR-162), modul přistupuje jen do svého schématu. Hlídají to architektonické testy (ADR-37, ADR-139).
- Schéma v Postgresu na modul. Cizí klíče jen do jádra (ADR-35).
- Právní subjekt je dimenze dat. Subjekty vlastní jádro v `core.legal_entities`, firmy, kontakty, leady a obchody nesou `legal_entity_id` (NOT NULL, cizí klíč do jádra). Kontakt a obchod převezmou subjekt firmy, konverze subjekt leadu, ostatní výchozí subjekt. G0 má jediný výchozí subjekt a rozsah dat se podle subjektu zatím neomezuje. Správa subjektů a filtr rozsahu přijdou s G1 (ADR-176).
- Kurzy ČNB stahuje konektor fx s kill switchem jen přes bránu odchozích volání. Přepočet jde přes CZK do měny subjektu, uzavřený obchod kurzem k datu uzavření, otevřený posledním dostupným kurzem, souhrn skupiny v politice group_currency. Chybějící den v historii vrací 404, starší kurz se nedosazuje (ADR-177). Úloha zapisuje běhy do fx.daily_runs na 30 dní, GET /v1/exchange-rate-runs je vidí každý přihlášený a kód chyby jen správce. Dnešní víkend nebo svátek se od 15:30 potvrdí podle kalendáře CZ jako kalendáře zdroje, ukazatel alertu i potvrzení čtou kalendář jednou funkcí a změna kalendáře potvrzené dny nemění (ADR-179). Oddíl Kurzy měn v nastavení vidí každý přihlášený, ruční stažení a doplnění historie jen správce.
- Pracovní kalendáře jsou data v core.work_calendars spravovaná adminem, subjekt má calendar_id, uživatel time_zone. Lhůty podprocesů a první reakce na lead umí pracovní dny nebo hodiny podle politik process_sla_time_basis a lead_first_response_time_basis, výchozí elapsed. Běžící podproces drží snapshot kalendáře (ADR-178).
- Reporty jsou modul reports (rozšíření) nad sémantickou vrstvou. Katalog entit, polí, agregací a filtrů je v x-report-catalog kontraktu, zdroje entit a popisky dodávají moduly, které data vlastní, a reports žádné cizí schéma nečte (ADR-183). Uložené reporty mají viditelnost private, team a company, oprávnění crm:reports:read, crm:reports:write a crm:reports:share nejsou citlivá a uložená definice nesmí filtrovat osobní údaj hodnotou (ADR-184). Vyhodnocení dává filtr rozsahu dat do dotazu, výjimka řešitele se nepropisuje, strop řádků a času jsou politiky report_max_rows a report_statement_timeout_ms, spuštění stojí 5 tokenů kvóty a audituje se bez hodnot, čtecí replika se zapne proměnnou REPORTS_DATABASE_URL (ADR-185). Peněžní agregace přepočítávají každou částku kurzem ČNB k datu přepočtu přes volitelný port platformy currency_conversion, který implementuje fx (ADR-186). Filtr přes odkaz na jednu úroveň (ref_field ve filtru, filter_through v katalogu) je poddotaz nad zdrojem modulu, který odkazovanou entitu vlastní, vždy s jejím rozsahem dat, takže záznam s odkazem mimo rozsah podmínku nesplní nikdy, a osobní údaj přes odkaz jde filtrovat jen jako prázdný nebo vyplněný (ADR-187).
- Graf je součást uložené definice reportu (display), číslo s trendem počítá API proti předchozímu období jediného filtru in_period a grafy kreslí společná SVG komponenta components/chart bez knihovny a bez atributu style pro reporty, nástěnky i kurzy, přístupná jako obrázek s popisem, přepínačem tabulky a ovládáním šipkami (ADR-189). Nástěnky jsou záznam modulu reports se stejnou viditelností a oprávněními jako reporty, každý díl se vyhodnotí zvlášť s rozsahem dat čtenáře za 5 tokenů kvóty, nedostupný report je stav dílu, počet dílů omezuje politika dashboard_max_components a filtr nástěnky se použije podle dashboard_filters v x-report-catalog (ADR-190, ADR-191). Souběh vyhodnocení v podu omezuje brána podle REPORTS_POOL_MAX před transakcí operace, jednomu uživateli o jedno méně, čekání do report_statement_timeout_ms a pak 429 (ADR-191). Filtr na konkrétní firmu, kontakt, lead nebo obchod se vybírá hledáním a ukládá jen id, popisky vrací GET /v1/reports/ref-labels v rozsahu dat (ADR-192).
- Export uloženého reportu do CSV a XLSX vrací soubor přímo v odpovědi bez uložení, s rozsahem dat exportujícího, s oprávněním crm:reports:export a citlivým crm:reports:export_personal pro sloupce s osobními údaji, se stropem řádků report_export_max_rows (nad strop 422, ne zkrácený soubor), s denním stropem report_export_daily_limit_per_user, jedním exportem naráz v podu a auditem report.exported bez hodnot, XLSX zapisuje vlastní modul bez knihovny a CSV je strojové s ochranou proti vzorcům (ADR-193). Report a nástěnka mají vlastníka owner_id (v databázi owned_by), sdílí se odkazem v CRM, report jde zkopírovat jako vlastní a vlastnictví předat s auditem, záznamy zakázaného uživatele najde a předá správce přes owner_inactive (ADR-194). Filtr in_period a období nástěnky přijímají i pevné období od a do v kalendářních dnech (ADR-195).
- Vlastní pole firem, kontaktů, leadů a obchodů jsou hodnoty v JSONB sloupci custom podle metadat v platform.custom_fields, která spravuje modul settings přes funkce platformy s oprávněním crm:settings:fields. Kontrakt určuje tvar custom (CustomValues, CustomValuesInput) a operace se zápisem nesou x-custom-fields, bez kterého aplikace nenaběhne. API hodnoty ověří v transakci zápisu schématem z metadat, neznámé pole vrací 422 a platforma po operaci ověří, že ověření proběhlo (ADR-196). Klíč pole se nemění, typ jen z textu na dlouhý text, archivace a změna metadat nepůsobí zpětně a stropy jsou politiky custom_* (ADR-197). Odkaz na záznam respektuje rozsah dat, výmaz vyprázdní custom kontaktu a leadu a u obchodů odebere pole s příznakem osobního údaje, hodnoty nejsou v událostech ani logu (ADR-198). Web skládá formuláře ze schématu GET /v1/custom-fields/schemas/{entity} do sekce Další údaje a katalog reportů nese vlastní pole pod klíčem cf_<klíč> (ADR-199).
- Validační pravidla firem, kontaktů, leadů a obchodů jsou podmínky jazyka podmínek jako strom JSON ve sdíleném balíčku @crm/conditions, který používá API, web i automatizace (ADR-200). Pole jsou standardní z x-record-fields kontraktu a vlastní pod custom.<klíč>, statická kontrola při uložení a stropy jsou politiky validation_rule_max_nodes a validation_rules_max_active_per_entity. API je vyhodnotí v transakci uživatelského zápisu operací s x-validation-rules (založení, úprava, změna stavu leadu včetně konverze a fáze obchodu) a porušení vrací 422 u error_field s textem pravidla, nepůsobí zpětně a nevyhodnocují se při importu, výmazu, sloučení, konektorech a u záznamů z konverze (ADR-201). Rozložení detailu a formulářů podle role je jen ovládání, pole mimo rozložení API dál vrací a povinnost na rozložení platí jen v UI (ADR-202). Konverze přenese vlastní pole leadu do nové firmy, kontaktu a obchodu podle mapování se shodnými typy a nepřijatou hodnotu vrátí v custom_fields_not_transferred (ADR-203).
- Inbox a outbox, idempotentní handlery, lease přes SKIP LOCKED, dead letter fronta. Událost s položkou dead se neuklízí a přehrává se nástrojem replay-cli s auditem (ADR-135). Cache oprávnění, politik a flagů se zneplatňuje ve všech podech přes pg_notify (ADR-136).
- Příchozí webhooky jsou tenké: ověřit podpis, uložit do inboxu, vrátit 202, data dočíst přes API (ADR-25). Jen přes samostatný host inbound, každá operace bez tokenu musí mít ověřovač podpisu, jinak aplikace nenaběhne (ADR-141).
- ERP jen přes adaptér nad jeho Open API, s cache 5 až 15 minut. Žádný přímý přístup do databáze ERP (ADR-24). IČO se zadává jen při vytvoření firmy, pak ho spravuje ERP (ADR-55).
- Převod dat z HubSpotu, Salesforce a dalších CRM je modul import s adaptéry, zkušebním během a deduplikací (ADR-143). Výchozí rozsah kmenová data, otevřené obchody, aktivity za 24 měsíců (ADR-146). Leady z HubSpotu jsou kontakty ve fázi životního cyklu lead, převedou se jako leady a kontakt z nich nevznikne, ze zkušebního běhu jde jen jeden ostrý běh (ADR-160). Import smí založit obchod ve fázi s branou, s auditem (ADR-147).
- Kvóty: token bucket v Redisu (Valkey) na uživatele, denní čítače v Postgresu, oddělené pooly realtime a bulk, odchozí volání jen přes platformní bránu, při výpadku Redisu příchozí kvóta pokračuje lokálně a odchozí bulk čeká (ADR-163).

## Doménová pravidla

- **Lead:** new, contacted, qualified, disqualified, converted. Konverze je konečná. Diskvalifikovaný lze znovu otevřít s oprávněním `crm:leads:reopen` (ADR-31, ADR-44, ADR-69). Při konverzi se synchronně přenášejí všechny podprocesy, aktivní i ukončené (ADR-66, ADR-73).
- **Obchod:** stav open, won, lost se odvozuje jen z příznaku fáze (ADR-45). Pravděpodobnost se bere z fáze a ukládá do historie při každém přechodu (ADR-40). Návrat do dřívější fáze je povolen (ADR-39). Znovuotevření jen s oprávněním `crm:deals:reopen`, bez časového limitu, s auditem a vypínačem v politice deal_reopen_enabled (ADR-41, ADR-62). Znovuotevření vynuluje uzavírací údaje na obchodu (ADR-84). Přechod mezi won a lost je znovuotevření a nové uzavření (ADR-69).
- Při uzavření se zapisuje skutečná částka a datum (ADR-46). Při výhře se skutečná částka rovná částce obchodu, jinou zapíše jen oprava s `crm:deals:close_edit` (ADR-91). Důvody diskvalifikace a prohry jsou číselníky (ADR-47).
- Pozastavení obchodu je příznak on_hold s datem obnovení, forecast omitted (ADR-48). Uzavřený obchod nelze pozastavit, konec lhůty řídí politika deal_hold_expiry_action (ADR-69). Pozastavení lze prodloužit (ADR-84).
- **Procesy obchodu (modul D8):** předprodej, schválení slevy a právní kontrola běží vedle hlavní pipeline jako podprocesy a fáze pipeline je vynucují jako brány (ADR-49). Brána platí pro svou fázi i všechny pozdější včetně výhry a obchod vzniká jen v otevřené fázi bez bran (ADR-72). Pipeline se mění jen přes /pipeline do fáze bez bran a prohra brány nemá (ADR-87). Žádný BPMN engine. Pipeline a definice podprocesů spravuje admin přes API (ADR-54).
- Schválení slevy na více úrovních podle procenta, částky a marže (ADR-50). Změna částky nebo položek schválení synchronně zneplatní a brána snapshot ověřuje synchronně (ADR-65, ADR-72). Obchod, který schválení nevyžaduje, bránu splní. Pravidla podle marže zapíná feature flag margin_rules, až poběží nákupní ceny z ERP. Sleva se měří proti ceníkové ceně z ERP, obchod bez položek má list_amount (ADR-64). Chybějící nákupní cena podmínku marže splní (ADR-81). Prahy částek jsou po měnách, bez přepočtu kurzem (ADR-77). Měny nové částky obchodu určuje politika allowed_currencies (výchozí CZK a EUR) a Money.currency je kód ISO 4217. Odebraná měna nepůsobí zpětně, odmítne se jen nová hodnota v ní. Přidat do politiky jde jen CZK a měny posledního lístku ČNB. Pravidlo slev bez prahu v měně obchodu má podmínku částky splněnou pro každou kladnou slevu (ADR-181).
- Schvalovatel se určuje při přidělení úrovně, nesmí být vlastník obchodu ani žadatel a nedostupného řeší eskalace v hierarchii podle politiky approver_unavailable_action. Přeřazení s citlivým oprávněním `crm:processes:manage` jen v hierarchii vlastníka a každá úroveň má jiného schvalovatele (ADR-76, ADR-86). Vlastník rodiče nikdy není řešitelem předprodeje ani právní kontroly (ADR-97). Přidělený řešitel vidí mimo svůj rozsah dat jen detail podprocesu, rodiče a posuzovanou přílohu, s auditem (ADR-92, ADR-99). Členem fronty role je jen držitel role s crm:processes:write i crm:processes:queue. Řešitel fáze s frontou role musí mít tuto roli, jinak roli z resolver_roles definice. Detail obchodu, leadu a podprocesu nese access a web řešiteli mimo rozsah dat ukáže jen to, co výjimka otevírá (ADR-175).
- Obchod má položky s produkty z ERP. S položkami je částka jejich součtem (ADR-53).
- E-podpis přes DocuSign Connect (HMAC, JSON SIM). Rozhoduje stav celé obálky. Smlouvy jsou přílohy v CRM, samostatný DMS není (ADR-51). Nová verze smlouvy vrátí právní kontrolu do první ruční fáze a odvolá obálku (ADR-80, ADR-88). Pilot používá demo prostředí DocuSign a právní kontrolu bez fáze podpisu (ADR-144).
- Forecast kategorie: pipeline, best_case, commit, omitted, closed. Historie obchodu je vstup pro snímky forecastu (ADR-32).

## E-mail a soukromí

- Microsoft 365 v F1, Google Workspace v F2. Ukládají se jen metadata a úryvek. Plné tělo jen na vyžádání s logováním přístupu (ADR-27). M365 přes aplikační oprávnění Graph omezená na skupinu schránek, odběry s clientState a notifikacemi životního cyklu (ADR-57).
- Náhled metadat e-mailů podřízených je přepínatelný na úrovni firmy nebo týmu, výchozí stav vypnuto, změna se projeví do 60 sekund (ADR-42).
- **Pilot blokuje stanovisko interního právníka** k náhledu metadat e-mailů podřízených.
- Výmaz osobních údajů je anonymizace se schválením druhou osobou. Výmazy se po obnově ze zálohy znovu aplikují (ADR-59). Modul vlastnící subjekt anonymizuje jako poslední (ADR-67). Subjekt je během žádosti zamčený, sloučený záznam se přesměruje na přeživší a fáze má lhůtu (ADR-83). Výmaz zahrne i lead nebo kontakt z konverze a vybrané propojené záznamy a žádost lze stáhnout (ADR-89). Odložená příchozí data se po výmazu zahodí a záznam smí být jen v jedné žádosti (ADR-98). Technická úložiště (inbox, idempotence) neobsahují osobní údaje (ADR-142). Deník výmazů je v samostatném bucketu (ADR-148). Po anonymizaci API odmítne s 409 subject-anonymized každý zápis, který by ke kontaktu nebo leadu připojil nové údaje, čtení, audit a výmaz zůstávají (ADR-170). Výmaz zruší aktivní podprocesy zahrnutého leadu s důvodem erased a zrušení vazby se zamčeným nebo anonymizovaným záznamem nepřijme volný text, jen kód důvodu nebo nic (ADR-171).
- Každé odmítnutí 403 se audituje (ADR-149).
- Sloučení duplicit řídí ADR-68 a ADR-82, vazby záznamů bez sloučení ADR-79. Zápis ke sloučenému záznamu vrací 409 conflict a nepřesměruje se, data ze zdroje jdou k přeživšímu (ADR-172).
- Hierarchie a týmy jsou v CRM s platností od a do (ADR-58, ADR-70).

## Uživatelské rozhraní (ADR-71, ADR-85, ADR-96)

- Ovládání má být co nejpodobnější Salesforce, aby si uživatelé zvykli snadno. Přebírají se zavedené vzory chování: stránka záznamu se souvisejícími seznamy, seznamy s uloženými filtry, pruh fází obchodu, kanban pipeline, globální hledání, rychlé akce, klávesové zkratky a pořadí kroků v běžných úlohách.
- Kvůli autorským právům a ochranným známkám nesmí být rozhraní stejné. Vlastní vizuální styl, barvy, typografie, ikony, ilustrace a texty. Nepřebírat kód, CSS, ikony, fonty, obrázky ani grafiku Salesforce včetně Lightning Design System. Nepoužívat jejich názvy a značky (Salesforce, Lightning, Chatter, Einstein, Trailhead) v UI ani v dokumentaci pro uživatele. Výjimkou je název zdrojového systému (HubSpot, Salesforce) jen jako název zdroje importu dat (ADR-160).
- Názvy prvků jsou vlastní české. Podobnost se posuzuje u celku obrazovky, ne jen u jednotlivých prvků. Celek nesmí působit jako kopie.
- Jazykové verze se přidávají za běhu bez nasazení (ADR-96). Výchozí jazyk firmy je politika default_locale (cs-CZ), uživatel si volí vlastní. Texty UI jsou balíčky ICU se stabilními klíči, nikdy text natvrdo v kódu. Konfigurované názvy mají překlady v polích _translations. Pravidla podobnosti a značek platí ve všech jazycích. Dokumentace projektu zůstává česky.

## Plán (ADR-52)

- **F1 zhruba 5,5 měsíce:** jádro, firmy, kontakty, leady, obchody a pipeline, aktivity, úkoly, přílohy, deduplikace, audit, M365 e-mail, procesy obchodu, brány, schvalování slev, předprodej, pozastavení, DocuSign, čtení produktů a cen z ERP. Pilot pro 10 uživatelů.
- **F2:** Google Workspace, forecast, pět reportů, e-shop (Shoptet a další).
- **F3:** zbytek ERP, telefonie (PBX push, generický kontrakt), BI export, kalendář, rozšíření na 100 uživatelů.
- Import dat z HubSpotu a Salesforce patří do F1 (ADR-143). Stav a zbývající práce jsou v `docs/plan/plan-do-pilotu.md` a `docs/plan/backlog-po-revizi.md`.
- Tým: Dev A backend a jádro, Dev B integrace a konektory, Dev C frontend.

## Otevřené body mimo tým

- Stanovisko právníka (blokuje pilot).
- Specifikace a sandbox ERP (blokuje čtení cen v F1).
- Vývojový účet DocuSign v demo prostředí a nastavení Connect s HMAC, tajemství pod `crm/docusign` a zapnutí komponentou `deploy/components/docusign` až s konektorem C3. Před pilotem admin nastaví definici právní kontroly bez fáze podpisu podle `docs/provoz/definice/pravni-kontrola-pilot.json` s frontou role legal ve fázi Posouzení i Podpis mimo CRM (`docs/provoz/docusign-pilot.md`, ADR-174). Uloží i definici předprodeje podle `docs/provoz/definice/predprodej-pilot.json` s rolemi řešitelů admin, manager a sales (ADR-175).
- Registrace addonu Shoptet v partnerské sekci (ADR-43, týden 1).
- Ověření Google OAuth pro omezené scope Gmailu (podat v F1).
- Výrobce PBX zatím neurčen.
- Admin consent v Entra ID a omezení aplikace na skupinu schránek v Exchange Online (ADR-57).
- Stanovisko právníka k výjimkám z výmazu osobních údajů (ADR-59).
- Kontrola podobnosti UI se Salesforce právníkem před pilotem (ADR-71).
- Ochrana hlavní větve a povinná revize druhou osobou v repozitáři Terraformu pro realm Keycloaku, protože přes něj se přiřazují role (ADR-90).
- Veřejný klient crm-web v realmu Keycloaku s PKCE a přesměrováním na /auth/callback adresy CRM každého prostředí, nastavený přes Terraform (ADR-111, ADR-116).
- CORS úložiště příloh pro adresu CRM, protože prohlížeč nahrává a stahuje přímo předpodepsanou URL (ADR-106, ADR-116).
- Prostředí staging a prod v GitHubu s povinným schválením povýšení, přístup clusteru k balíčkům v ghcr.io a aplikace ArgoCD pro každé overlay (ADR-117).
- GitHub App pro zakládání PR s digesty a potom ochrana hlavní větve s povinnou revizí a kontrolami CI (ADR-126).
- Volba úložiště příloh s rozhraním S3 (spravované S3, Ceph RGW, SeaweedFS) a jeho adresa dostupná z prohlížečů kvůli předpodepsaným URL (ADR-106). Úložiště musí podporovat kontrolní součty SHA-256 u PutObject a CopyObject, jinak nahrání neprojde (ADR-129). Samostatný bucket deníku výmazů bez pravidla mazání a bez CORS, v produkci s Object Lock nebo verzováním, klíč zapisovače bez mazání v crm/erasure-journal-writer a klíč čtenáře v crm/erasure-journal-reader, práva ověřit ve staging. Postup převodu starého prefixu erasure-journal/ z bucketu příloh je v `docs/provoz/obnova-ze-zalohy.md` (ADR-133, ADR-148).
- Databázové role v Postgresu: vlastník schémat pro migrace a crm_app pro API, tajemství crm/migrate a crm/api ve správci klíčů (ADR-131).
- Egress allowlist podle FQDN pro integrace, volba podle síťového řešení clusteru (zadání C1).
- Ověřit, zda Prometheus v clusteru načítá pravidla PrometheusRule, jinak alerty neplatí.
- Stanovisko právníka k vlastním polím firmy s příznakem osobního údaje (zejména OSVČ), protože firma není subjekt výmazu a tato pole výmaz kontaktu nemaže (ADR-198).
- Stanovisko právníka k uchování původního id po výmazu a k anonymizaci názvu obchodu (ADR-142, ADR-143).
- Účty jen pro čtení v HubSpotu a v Salesforce pro import (ADR-143). Starší soukromou aplikaci HubSpot nejde od 26. 10. 2026 založit, token vydá aplikace se statickým tokenem a distribucí private na nové vývojářské platformě, uložit pod `crm/import-hubspot` a zapnout komponentou `deploy/components/import-hubspot`. V Salesforce nejde od Spring '26 bez žádosti na podporu založit propojenou aplikaci, použije se aplikace pro externí klienty (External Client App) s tokem JWT bearer a certifikátem a integrační uživatel jen pro čtení s oprávněním View Setup and Configuration kvůli limitům API. Id klienta, uživatelské jméno a soukromý klíč uložit pod `crm/import-salesforce`, adresu My Domain do overlay a zapnout komponentou `deploy/components/import-salesforce` (`docs/provoz/import-dat.md`).
- Důvěrný klient crm-user-status v realmu jen s rolí view-users a jeho tajemství crm/keycloak-sync ve správci klíčů v každém prostředí, přístupový token 5 minut a ukončení relací při zakázání uživatele, vše přes Terraform (ADR-138, ADR-152). KEYCLOAK_URL na interní adresu Keycloaku propuštěnou NetworkPolicy a pevný hostname realmu ověřit ve staging. Postup v `docs/provoz/stav-uzivatelu.md`.
- Pilot potřebuje aspoň dva uživatele s rolí admin, protože výmaz i změnu citlivých oprávnění schvaluje druhá osoba (ADR-59, ADR-78).
- Pilot potřebuje aspoň jednoho aktivního uživatele s rolí legal (posuzovatel smluv), který nevlastní obchody pilotu, přiřazeného přes Terraform s revizí druhou osobou. Jinak právní kontrola zůstane bez řešitele (ADR-90, ADR-174). Přiřazení role legal vyvolá alert CrmSensitiveAccessGranted, postup v `docs/provoz/citliva-opravneni.md`.
- Egress na www.cnb.cz:443 pro konektor kurzů a po nasazení doplnění historie kurzů adminem podle `docs/provoz/kurzy.md` (ADR-177).
- Čtecí replika pro reporty až podle měření z provozu: replika, vlastnost reports_database_url pod crm/api ve správci klíčů a komponenta `deploy/components/reports-replica`, postup v `docs/provoz/reporty.md` (ADR-185).
- Valkey 9.2 pro kvóty v každém prostředí od provozu v namespace `crm-redis` nebo jako spravovaná služba: bez persistence, TLS, uživatel ACL `crm-api` s příkazy podle `docs/provoz/kvoty.md`, Pod Security restricted s uid 999, tajemství `crm/redis` (url, ca) ve správci klíčů (ADR-163). Zastavení Redisu ve staging bez 5xx a s alertem `CrmQuotaBackendDown` ověřit před pilotem.

## Vývoj (ADR-103)

- Monorepo pnpm 12, Node.js 26 LTS. Node 26 nemá corepack, pnpm se instaluje skriptem `tools/ci/install-pnpm.sh`, který ověří otisk podle `packageManager` a lockfilu (ADR-166).
- API v `apps/api`: Fastify, Kysely, Ajv. Trasy, validace a oprávnění se berou z kontraktu, trasa mimo kontrakt zastaví start (ADR-94).
- Modul se registruje v `apps/api/src/modules/index.ts` a migrace má v `apps/api/migrations/<modul>`. Migrace jsou jen aditivní, hlídá to test. Výjimky jsou jen přestavba aktivit na partition podle ADR-140 a uvolnění kontroly měny obchodu podle ADR-182.
- Sondy a metriky běží na portu 9000 mimo API.
- Ukázka UI bez backendu a přihlášení nad testovacími daty: `pnpm --filter @crm/web demo`, otevře `http://localhost:5173/demo.html`. Do produkčního buildu se nedostane.
- Celé CRM lokálně s Keycloakem a testovacími daty pro ruční průchod UI spustí `tools/local/up.sh` (Docker Desktop), postup v `docs/provoz/lokalni-prostredi.md` a scénáře v `docs/plan/testovaci-scenare-ui.md`.
- Frontend v `apps/web` (ADR-111). Typy dat se generují z kontraktu (`pnpm --filter @crm/web gen:api`), ručně se nepíšou. Konfigurace prostředí je v `/config.json`, API na stejném původu pod `/v1`. Vývoj: `pnpm --filter @crm/web dev` s API na portu 8080.
- Příkazy: `pnpm install`, `pnpm -r typecheck`, `pnpm -r test`, `pnpm -r build`. Integrační testy potřebují `TEST_DATABASE_URL` na Postgres 16, pro přílohy `TEST_S3_ENDPOINT` na S3Mock a pro kvóty `TEST_REDIS_URL` na Valkey (bez něj testy kvót selžou), lokálně `docker compose up -d`. Testy v prohlížeči nad ukázkou: `pnpm --filter @crm/web e2e`, prohlížeč nainstaluje `pnpm --filter @crm/web exec playwright install chromium` (ADR-134).
- Kód v TypeScriptu bez středníků na konci řádků.
- Měření výkonu reportů, nástěnky se šesti díly a exportu běží jen lokálně příkazem `pnpm --filter @crm/api perf:reports`, ne v CI, výsledky jsou v `docs/data/vykon-reportu.md`. Měření dopadu validačních pravidel na zápis obchodu běží stejným příkazem (apps/api/perf/validation-rules.perf.ts).
- Jazyk podmínek je balíček packages/conditions (@crm/conditions). API ho používá sestavený (pnpm -r build sestaví nejdřív jeho dist), typová kontrola a testy API a celý web ho čtou ze zdrojového TypeScriptu přes podmínku exportu crm-source. Rozložení a okamžitá zpětná vazba pravidel ve webu jsou v apps/web/src/features/layouts, editory v apps/web/src/features/settings (ValidationRulesPage, PageLayoutsPage, ConversionMappingPage) s pravidly v ruleEditorModel.ts a layoutEditorModel.ts se stejnými cestami chyb jako API.
- Reporty ve webu jsou v `apps/web/src/features/reports` (ADR-188). Pravidla editoru a převod na ReportDefinition jsou v `model.ts` se stejnými cestami chyb jako API, náhled se spouští tlačítkem kvůli kvótě.
- Vlastní pole ve webu jsou v `apps/web/src/features/customFields`, pravidla editoru v `apps/web/src/features/settings/customFieldRules.ts` se stejnými cestami chyb jako API (custom.<klíč>).
- Oddíly nastavení a jejich oprávnění jsou v `apps/web/src/features/settings/sections.ts`, podle nich se řídí navigace nastavení i položka Nastavení v hlavní navigaci.
- Výchozí rozsah dat rolí je v ADR-104. Role legal pro posuzovatele smluv má rozsah vlastní a jen oprávnění pro frontu právní kontroly včetně citlivého crm:processes:queue (ADR-174, ADR-175). Lhůta první reakce na lead v politice lead_first_response_hours (ADR-105).
- Nový text UI se přidá jako klíč do `i18n/messages/cs-CZ.json`. Ostatní jazyky překládá držitel crm:i18n:translate přes API (ADR-108).
- Chybové texty API se v kódu nepíšou. Chyba nese `msg('api.<modul>.<klíč>', parametry)` a text je v `i18n/messages/cs-CZ.json`, přeloží se podle jazyka uživatele (ADR-110). Texty pro uživatele neobsahují odkazy na ADR ani interní značky, hlídá to test katalogu textů. Ukázka a testy webu skládají chyby jen z katalogu přes `apps/web/test/problem.ts`. Seznam v parametrech `msg` se předává jako pole, překlad ho vyjmenuje podle jazyka uživatele.
- Čísla, částky, procenta, data, časy a seznamy se ve webu formátují jen přes `useI18n()` z `apps/web/src/i18n/format.ts` podle jazyka uživatele, vstup čísel a částek čte `parseDecimal` podle jazyka. Kalendářní den se neposouvá podle pásma, okamžik se zobrazuje a pole data a času se čtou v efektivním pásmu uživatele z `/v1/users/me` (vlastní pásmo, jinak pásmo subjektu, jinak `company_timezone`). Firemní den a denní lhůty zůstávají v `company_timezone` (ADR-180). Ruční formátování hlídá test `apps/web/test/noManualFormat.test.ts`.
- Výmaz osobních údajů: modul s osobními údaji má v registru `erasurePhase` a idempotentní obsluhu `erase` (ADR-107).

## Struktura

```
docs/adr/adr-register.md      registr rozhodnutí ADR-23 až ADR-203 a historický ADR-11
docs/api/crm-openapi-v1.48.yaml platný kontrakt (v0.2 až v1.47 jsou historické)
packages/conditions/           jazyk podmínek validačních pravidel a automatizace sdílený API a webem (ADR-200)
docs/events/README.md          katalog událostí a pravidla (ADR-61, ADR-67, ADR-75, ADR-95)
docs/events/schemas/           schémata událostí JSON Schema 2020-12
docs/ux/ux-ui.md               popis UX a UI (ADR-71, ADR-85, ADR-96)
docs/ux/obrazovky.md           katalog obrazovek podle implementace
docs/architektura/             registr modulů podle kódu
docs/data/                     datový model podle migrací
docs/bezpecnost/               threat model
docs/provoz/schemas/           schéma položky deníku výmazů, kopíruje ho image (ADR-148)
docs/plan/                     plán do pilotu, backlog po revizi a implementační zadání v zadani/
docs/provoz/                   provozní postupy, například obnova ze zálohy a deník výmazů (ADR-133, ADR-148), zneplatnění cache (ADR-136) a stav uživatelů z Keycloaku (ADR-138), dead letter a replay-cli (ADR-135, ADR-158), import dat z HubSpotu a Salesforce (ADR-143, ADR-160), DocuSign a definice právní kontroly bez podpisu pro pilot (ADR-144), kvóty a požadavky na Redis (ADR-163), sken zranitelností a výjimky VEX (ADR-166), kurzy ČNB a běhy denní úlohy (ADR-177, ADR-179) a pracovní kalendáře (ADR-178), reporty, nástěnky, limity, souběh vyhodnocení a čtecí replika (ADR-185, ADR-191), export a předání reportů (ADR-193, ADR-194) a schémata Kubernetes pro kontrolu manifestů v CI
i18n/messages/                 texty UI a chyb API zdrojového jazyka cs-CZ dodávané nasazením (ADR-108, ADR-110)
apps/api/                      API (Fastify), migrace a testy
apps/web/                      frontend (React, Vite, React Aria), ADR-111
tools/api-types/               generátor typů z kontraktu pro frontend
tools/ci/                      ověřená instalace pnpm pro CI a image (B11)
security/                      verze Grype a Syft, jejich ověřená instalace, sken s prahem a výjimky VEX (ADR-166)
tools/local/                   lokální prostředí: compose profil local, realm, seed a ověřovací průchod v prohlížeči
deploy/                        Kustomize base, overlay dev, staging, prod a komponenty (zdroj importu, konektor DocuSign, čtecí replika reportů), připnutá schémata pro kubeconform v deploy/schemas, kontrola Pod Security, digestů, prostředí DocuSign a strany API pro kvóty
Dockerfile, Dockerfile.web     image API a image webu (ADR-116)
.github/workflows/ci.yml       CI: typy, testy, kontrakt, manifesty, image a sken zranitelností, změna jen dokumentace přeskočí build a testy (ADR-153), definice podprocesů v docs/provoz/definice se počítají jako kód (ADR-173), testy webu ve vlastní úloze (ADR-154)
.github/workflows/release.yml  release: sken, podepsané image s attestací SBOM, digest do overlay dev přes PR, povýšení (ADR-117, ADR-166)
.github/workflows/security.yml denní sken zranitelností vydaných image a lockfilu, nález jako issue (ADR-166)
```

Repozitář: `git@github.com:developercz/crm.git`
