# CRM – kontext projektu

Vlastní CRM jako náhrada HubSpotu. Až 100 uživatelů. Tým 3 vývojářů na plný úvazek. Vlastník a architekt: Josef.

## Závazná pravidla

- **Žádný kód bez pokynu.** Kód, migrace, Dockerfile ani manifesty se nepíšou, dokud vlastník výslovně nenapíše „kóduj“. Do té doby jen návrh, ADR a kontrakt.
- Komunikace a dokumentace česky.
- V generovaných textech nepoužívat středníky.
- Žádné obezličky. Řešit příčinu.
- Každé architektonické rozhodnutí je ADR v `docs/adr/adr-register.md`. Změna rozhodnutí znamená nový ADR, který starý nahrazuje. Starý se nemaže.
- Kontrakt API je `docs/api/crm-openapi-v0.7.yaml` (OpenAPI 3.1). Implementace se řídí kontraktem, ne naopak. Změna kontraktu znamená novou verzi souboru a validaci přes `openapi-spec-validator`. Validátor nehlídá nulovatelnost, proto se píše `type: [string, 'null']`, nikdy `nullable`.
- Tajemství nikdy v gitu. Správce klíčů s rotací (ADR-30).

## Platforma

- Node.js 26 v Docker image. Vícestupňový build, běh pod uživatelem bez rootu, souborový systém jen pro čtení, image připnutý přes digest. Před implementací ověřit dostupnost tagu a stav LTS.
- Kubernetes bez Helmu. Kustomize s base a overlay pro každé prostředí, digest v overlay, CI renderuje a validuje každé overlay (ADR-60). Pod Security restricted, NetworkPolicy default deny, HPA, PDB, ExternalSecrets, migrace jako pre-sync hook (ArgoCD), CronJob pro měsíční partition.
- Postgres 16+ (CloudNativePG nebo spravovaný). Redis pro kvóty.
- Keycloak jako OIDC IdP (ADR-23). Realm se spravuje přes Terraform nebo Admin API, Realm Import CR jen pro první vytvoření. Token nese jen role, oprávnění odvozuje CRM podle katalogu v kontraktu (ADR-56).
- Observabilita: metriky pro Prometheus, JSON logy bez osobních údajů, OpenTelemetry. SLO 99,5 %.
- Zálohy: WAL archiv, PITR 30 dní, test obnovy čtvrtletně.

## Architektura

- **Modulární monolit** s registrem modulů (ADR-33). Moduly se přidávají bez výpadku: rolling deploy, jen aditivní online migrace, feature flagy a kill switch (ADR-34), verzované události (ADR-36) podle katalogu v `docs/events` bez osobních údajů, uchování 30 dní (ADR-61).
- Kategorie modulů: doménový, konektor, rozšíření, platforma (ADR-38). Graf závislostí je acyklický a hlídají ho architektonické testy (ADR-37).
- Schéma v Postgresu na modul. Cizí klíče jen do jádra (ADR-35).
- Inbox a outbox, idempotentní handlery, lease přes SKIP LOCKED, dead letter fronta, replay.
- Příchozí webhooky jsou tenké: ověřit podpis, uložit do inboxu, vrátit 202, data dočíst přes API (ADR-25).
- ERP jen přes adaptér nad jeho Open API, s cache 5 až 15 minut. Žádný přímý přístup do databáze ERP (ADR-24). IČO se zadává jen při vytvoření firmy, pak ho spravuje ERP (ADR-55).
- Kvóty: token bucket v Redisu, denní čítače v Postgresu, oddělené pooly realtime a bulk.

## Doménová pravidla

- **Lead:** new, contacted, qualified, disqualified, converted. Konverze je konečná. Diskvalifikovaný lze znovu otevřít (ADR-31, ADR-44).
- **Obchod:** stav open, won, lost se odvozuje jen z příznaku fáze (ADR-45). Pravděpodobnost se bere z fáze a ukládá do historie při každém přechodu (ADR-40). Návrat do dřívější fáze je povolen (ADR-39). Znovuotevření jen s oprávněním `crm:deals:reopen`, bez časového limitu, s auditem (ADR-41).
- Při uzavření se zapisuje skutečná částka a datum (ADR-46). Důvody diskvalifikace a prohry jsou číselníky (ADR-47).
- Pozastavení obchodu je příznak on_hold s datem obnovení, forecast omitted (ADR-48).
- **Procesy obchodu (modul D8):** předprodej, schválení slevy a právní kontrola běží vedle hlavní pipeline jako podprocesy a fáze pipeline je vynucují jako brány (ADR-49). Žádný BPMN engine. Pipeline a definice podprocesů spravuje admin přes API (ADR-54).
- Schválení slevy na více úrovních podle procenta, částky a marže (ADR-50). Změna částky nebo položek schválení zneplatní.
- Obchod má položky s produkty z ERP. S položkami je částka jejich součtem (ADR-53).
- E-podpis přes DocuSign Connect (HMAC, JSON SIM). Rozhoduje stav celé obálky. Smlouvy jsou přílohy v CRM, samostatný DMS není (ADR-51).
- Forecast kategorie: pipeline, best_case, commit, omitted, closed. Historie obchodu je vstup pro snímky forecastu (ADR-32).

## E-mail a soukromí

- Microsoft 365 v F1, Google Workspace v F2. Ukládají se jen metadata a úryvek. Plné tělo jen na vyžádání s logováním přístupu (ADR-27). M365 přes aplikační oprávnění Graph omezená na skupinu schránek, odběry s clientState a notifikacemi životního cyklu (ADR-57).
- Náhled metadat e-mailů podřízených je přepínatelný na úrovni firmy nebo týmu, výchozí stav vypnuto, změna se projeví do 60 sekund (ADR-42).
- **Pilot blokuje stanovisko interního právníka** k náhledu metadat e-mailů podřízených.
- Výmaz osobních údajů je anonymizace se schválením druhou osobou. Výmazy se po obnově ze zálohy znovu aplikují (ADR-59).
- Hierarchie a týmy jsou v CRM s platností od a do (ADR-58).

## Plán (ADR-52)

- **F1 zhruba 5,5 měsíce:** jádro, firmy, kontakty, leady, obchody a pipeline, aktivity, úkoly, přílohy, deduplikace, audit, M365 e-mail, procesy obchodu, brány, schvalování slev, předprodej, pozastavení, DocuSign, čtení produktů a cen z ERP. Pilot pro 10 uživatelů.
- **F2:** Google Workspace, forecast, pět reportů, e-shop (Shoptet a další).
- **F3:** zbytek ERP, telefonie (PBX push, generický kontrakt), BI export, kalendář, rozšíření na 100 uživatelů.
- Tým: Dev A backend a jádro, Dev B integrace a konektory, Dev C frontend.

## Otevřené body mimo tým

- Stanovisko právníka (blokuje pilot).
- Specifikace a sandbox ERP (blokuje čtení cen v F1).
- Vývojový účet DocuSign a nastavení Connect s HMAC.
- Registrace addonu Shoptet v partnerské sekci (ADR-43, týden 1).
- Ověření Google OAuth pro omezené scope Gmailu (podat v F1).
- Výrobce PBX zatím neurčen.
- Admin consent v Entra ID a omezení aplikace na skupinu schránek v Exchange Online (ADR-57).
- Stanovisko právníka k výjimkám z výmazu osobních údajů (ADR-59).

## Struktura

```
docs/adr/adr-register.md      registr rozhodnutí ADR-23 až ADR-61
docs/api/crm-openapi-v0.7.yaml platný kontrakt (v0.2 až v0.6 jsou historické)
docs/events/README.md          katalog událostí a pravidla (ADR-61)
docs/events/schemas/           schémata událostí JSON Schema 2020-12
```

Repozitář: `git@github.com:developercz/crm.git`
