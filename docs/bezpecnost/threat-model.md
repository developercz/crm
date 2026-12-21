# Threat model CRM (STRIDE)

| Položka | Hodnota |
|---|---|
| Předmět | CRM API (`apps/api`), web (`apps/web`), nasazení (`deploy/`, `Dockerfile`, `Dockerfile.web`) |
| Zdroj | snapshot větve `test/e2e`, commit `555eef2` |
| Kontrakt | `docs/api/crm-openapi-v1.21.yaml` |
| Registr rozhodnutí | `docs/adr/adr-register.md` (ADR-23 až ADR-134) |
| Datum | 2026-12-10 |
| Účel | Obranný threat model vlastního systému pro vlastníka před pilotem F1 |
| Stav | Návrh k revizi vlastníkem |

## 0. Metoda a čtení dokumentu

- Postup STRIDE: Spoofing (S, podvržení identity), Tampering (T, neoprávněná změna), Repudiation (R, popření akce), Information disclosure (I, únik informací), Denial of service (D, odepření služby), Elevation of privilege (E, zvýšení oprávnění).
- Zbytkové riziko je hodnocení po započtení existujících opatření ve snapshotu. Nízké znamená, že opatření je v kódu a chybí jen ověření testem nebo drobnost. Střední znamená, že opatření je částečné, závisí na nastavení mimo repozitář nebo chybí u méně exponované části. Vysoké znamená, že ADR opatření požaduje, kód ho nemá a funkce patří do rozsahu pilotu F1.
- Odkazy na kód mají tvar `cesta:řádek` vůči kořeni repozitáře. Odkazy na kontrakt mají tvar `docs/api/crm-openapi-v1.21.yaml:řádek`.
- Co nejde ověřit ze snapshotu (realm Keycloaku, nastavení úložiště S3, zálohy, cluster), je výslovně označené jako mimo repozitář.
- Dokument popisuje hrozby a nápravu. Postupy zneužití záměrně neobsahuje.

## 1. Rozsah a aktiva

### 1.1 Co je v rozsahu

| Komponenta | Implementace ve snapshotu | Doklad |
|---|---|---|
| Web (SPA) | ano, React, oidc-client-ts, statický nginx | `apps/web/src/auth/auth.ts`, `apps/web/nginx/nginx.conf`, `Dockerfile.web` |
| API (modulární monolit) | ano, Fastify, Kysely, Ajv, oprávnění z kontraktu | `apps/api/src/app.ts`, `apps/api/src/platform/*`, `apps/api/src/modules/index.ts` |
| Postgres | ano, schéma na modul, role `crm_app` | `apps/api/migrations/*`, `apps/api/src/platform/migrate.ts:85` |
| Úložiště S3 | ano, přílohy a deník výmazů | `apps/api/src/platform/storage.ts`, `apps/api/src/modules/attachments/index.ts` |
| Keycloak (OIDC) | jen jako vydavatel tokenů, realm mimo repozitář | `apps/api/src/platform/auth.ts`, `deploy/overlays/prod/kustomization.yaml:17` |
| Outbox, inbox, plánovač | ano, v procesu API | `apps/api/src/platform/events.ts`, `apps/api/src/platform/scheduler.ts` |
| Ingress, NetworkPolicy, ExternalSecrets | ano | `deploy/base/ingress.yaml`, `deploy/base/networkpolicy.yaml`, `deploy/base/externalsecret.yaml` |
| Příchozí webhooky (DocuSign, M365, e-shop, telefonie) | jen v kontraktu, žádný modul je neimplementuje | `docs/api/crm-openapi-v1.21.yaml:5298` až `5481`, `apps/api/src/modules/index.ts:37` až `56` |
| Konektory M365, DocuSign, ERP, e-shop | v kódu nejsou | `apps/api/src/modules/index.ts:37` až `56`, `apps/api/src/modules/activities/index.ts:166` až `178` |
| Redis (kvóty) | v kódu ani v `compose.yaml` není | `compose.yaml`, `apps/api/package.json` |

Mimo rozsah: koncová zařízení uživatelů, cloudová platforma clusteru, konfigurace realmu Keycloaku v Terraformu, nastavení bucketu a záloh Postgresu. Tyto části se v dokumentu objevují jen jako předpoklady s doporučením ověřit.

### 1.2 Aktiva

| ID | Aktivum | Kde leží | Proč je citlivé | Hlavní STRIDE |
|---|---|---|---|---|
| A1 | Osobní údaje kontaktů a leadů (jméno, e-mail, telefon) | Postgres `core`, `leads`, přílohy v S3 | GDPR, výmaz podle ADR-59 | I, T |
| A2 | Metadata a úryvky e-mailů | Postgres `activities` (`subject`, `body_snippet`) | ADR-27, ADR-42, pilot čeká na stanovisko právníka | I |
| A3 | Plné tělo e-mailu | jen ve zdrojové schránce M365, CRM ho neukládá | ADR-27, `crm:mail:body` | I |
| A4 | Smlouvy a jiné přílohy | S3 `attachments/`, metadata v Postgresu | obchodní tajemství, ADR-51, ADR-106 | I, T |
| A5 | Ceny, slevy, marže, nákupní ceny | Postgres `deals`, `processes`, ERP | ADR-53, ADR-81, `crm:products:cost` | I, T |
| A6 | Oprávnění rolí a žádosti o změnu | Postgres `platform.role_permissions`, `access.role_permission_changes` | řídí přístup ke všemu ostatnímu | E, T |
| A7 | Role uživatelů | realm Keycloaku (Terraform), kopie v `platform.users` | zdroj identity a rolí | S, E |
| A8 | Audit | Postgres `platform.audit_events` | průkaznost, ADR-131 | R, T |
| A9 | Deník výmazů | S3 `erasure-journal/` | jediný zdroj pro opakování výmazů po obnově, ADR-133 | T, D |
| A10 | Zálohy Postgresu (WAL, PITR 30 dní) | mimo repozitář | kopie A1 až A8 | I |
| A11 | Tajemství (DB, S3, budoucí tokeny konektorů) | správce klíčů přes ExternalSecrets | kompromitace dává přímý přístup k datům | I, E |
| A12 | Události v outboxu a inboxu | Postgres `platform.outbox`, `platform.inbox` | nesmí nést osobní údaje, ADR-61. `inbox.last_error` od B6 jen typ, kód a id pokusu (ADR-142) | I |
| A13 | Klíče idempotence | Postgres `platform.idempotency_keys` | od B6 jen stav, deklarované hlavičky, odkaz na záznam ve tvaru identifikátorů a kód problému, 24 hodin (ADR-142) | I |
| A14 | Image a závislosti | ghcr.io, `pnpm-lock.yaml` | dodavatelský řetězec | T |

## 2. Diagram toku dat a zóny důvěry

```mermaid
flowchart LR
  subgraph Z0["Zóna 0: internet a zařízení uživatele (nedůvěryhodná)"]
    B["Prohlížeč, SPA, token v sessionStorage"]
  end

  subgraph ZEXT["Zóna X: externí služby (důvěra jen přes podpis a smlouvu)"]
    M365["Microsoft 365 Graph"]
    DS["DocuSign Connect"]
    ERP["ERP Open API"]
    ESHOP["E-shop, Shoptet"]
  end

  subgraph ZAUTH["Zóna A: host auth (ADR-29)"]
    KC["Keycloak realm crm, OIDC, PKCE"]
  end

  subgraph ZEDGE["Zóna 1: okraj clusteru"]
    ING["Ingress nginx, host crm, TLS"]
    INB["Host inbound (ADR-29), v deploy chybí"]
  end

  subgraph ZAPP["Zóna 2: namespace CRM, NetworkPolicy default deny"]
    WEB["crm-web, statický nginx, bez egress"]
    API["crm-api, Fastify, port 8080"]
    MGMT["Management port 9000, metriky a sondy"]
    JOB["crm-api-migrate, PreSync"]
  end

  subgraph ZDATA["Zóna 3: data"]
    PG[("Postgres, role crm_app a vlastník schémat")]
    S3[("Úložiště S3, attachments, uploads, erasure-journal")]
    BK[("Zálohy WAL, PITR 30 dní")]
    RD[("Redis pro kvóty, neimplementováno")]
  end

  B -- "HTTPS, statické soubory a config.json" --> ING
  B -- "HTTPS /v1, Bearer token" --> ING
  B -- "OIDC code a PKCE, tichá obnova" --> KC
  B -- "PUT a GET předpodepsanou URL" --> S3
  ING -- "/" --> WEB
  ING -- "/v1" --> API
  API -- "JWKS" --> KC
  API -- "SQL" --> PG
  API -- "S3 API, statické klíče" --> S3
  JOB -- "DDL a GRANT" --> PG
  PG -. "WAL archiv" .-> BK
  API -. "kvóty, plánováno" .-> RD
  MON["Prometheus, namespace monitoring"] --> MGMT

  M365 -. "notifikace a validationToken, plánováno" .-> INB
  DS -. "Connect HMAC, plánováno" .-> INB
  ESHOP -. "webhook s podpisem, plánováno" .-> INB
  INB -. "/v1/inbound" .-> API
  API -. "Graph, eSignature, ERP API, plánováno, egress allowlist" .-> M365
  API -. "plánováno" .-> DS
  API -. "plánováno" .-> ERP
```

Plná čára znamená tok, který snapshot implementuje. Čárkovaná čára znamená tok, který požaduje ADR nebo kontrakt, ale snapshot ho nemá.

### 2.1 Hranice důvěry

| ID | Hranice | Co ji chrání ve snapshotu | Doklad |
|---|---|---|---|
| TB1 | Prohlížeč a ingress | TLS na ingressu, bezpečnostní hlavičky webu, Bearer token | `deploy/base/ingress.yaml:11` až `14`, `deploy/overlays/prod/web/security.conf:3` až `8` |
| TB2 | Ingress a API | ověření JWT u každé operace, oprávnění z kontraktu | `apps/api/src/app.ts:144` až `148`, `apps/api/src/platform/auth.ts:18` až `33` |
| TB3 | API a Postgres | role `crm_app` bez práv ke schématu, audit jen pro přidávání | `apps/api/src/platform/migrate.ts:85` až `106` |
| TB4 | API a S3 | statické klíče ze správce tajemství, jeden bucket | `deploy/base/externalsecret.yaml:19` až `26`, `apps/api/src/platform/config.ts:53` až `60` |
| TB5 | Prohlížeč a S3 | předpodepsané URL s krátkou platností a podepsaným SHA-256 | `apps/api/src/platform/storage.ts:36` až `45` |
| TB6 | Externí služby a inbound | podpis, clientState, kontrola času podle kontraktu, ve snapshotu neimplementováno | `docs/api/crm-openapi-v1.21.yaml:5298` až `5481` |
| TB7 | API a externí služby | egress allowlist podle ADR-29, ve snapshotu jen DNS, Postgres, Keycloak a úložiště | `deploy/base/networkpolicy.yaml:31` až `55` |
| TB8 | Keycloak a CRM | role jen z tokenu, přiřazení přes Terraform s revizí (ADR-90), mimo repozitář | `apps/api/src/platform/auth.ts:29` až `30` |
| TB9 | Provoz a zálohy | runbook obnovy, deník výmazů | `docs/provoz/obnova-ze-zalohy.md` |

## 3. Tabulka hrozeb

| ID | Komponenta | STRIDE | Scénář | Existující opatření | Zbytkové riziko | Doporučení |
|---|---|---|---|---|---|---|
| T01 | API, ověření tokenu | S | Útočník pošle podvržený, prošlý nebo cizí token (jiný vydavatel, jiné publikum, slabý algoritmus). | `jwtVerify` s `issuer`, `audience` a výčtem `RS256`, `ES256`, `sub` musí být UUID (`apps/api/src/platform/auth.ts:18` až `28`). Ověření běží u každé operace (`apps/api/src/app.ts:144`). | nízké | Ověřovat i `azp` proti seznamu povolených klientů, aby token jiného klienta realmu s publikem `crm-api` neprošel. Krátká platnost access tokenu v realmu. Testy pro `alg` mimo výčet, chybějící `aud`, cizí `iss` a prošlé `exp`. |
| T02 | Keycloak, role | E | Někdo přiřadí uživateli roli `admin` nebo jinou roli přímo v administraci Keycloaku a obejde revizi. | Role se berou jen z `realm_access.roles` a filtrují na známé role (`apps/api/src/platform/auth.ts:29` až `30`). ADR-90 vyžaduje Terraform s revizí druhou osobou. Nový držitel citlivého oprávnění vyvolá audit a událost (`apps/api/src/platform/users.ts:39` až `49`). | střední | Dokončit otevřený bod ADR-90 (ochrana větve Terraformu). Zakázat ruční přiřazení v produkčním realmu a sledovat admin události Keycloaku. Doplnit alert podle O4. |
| T03 | API, vyhodnocení oprávnění | E | Po odebrání oprávnění roli nebo role uživateli zůstává přístup ještě po dobu cache a platnosti tokenu. | Cache oprávnění rolí 60 sekund (`apps/api/src/platform/permissions.ts:40`, `deploy/base/kustomization.yaml:25`). Role se čtou z každého tokenu. | střední | Zneplatnění cache ve všech podech přes `pg_notify` do několika sekund, 60 s zůstává jen jako pojistka (ADR-136, hotovo v B2, O3). Krátká platnost access tokenu. Test, že odebrané citlivé oprávnění přestane platit do stanovené doby. |
| T04 | API, registr uživatelů | E, R | Odchozí zaměstnanec zůstane v `platform.users` jako aktivní. Je dál vybírán jako schvalovatel nebo člen fronty role a ztráta jeho citlivých oprávnění se nikdy nezapíše. | Registr se aktualizuje při přihlášení (`apps/api/src/platform/users.ts:22` až `52`). | střední | Doplnit deaktivaci uživatele (synchronizace z událostí Keycloaku nebo lhůta podle `last_seen_at`) a zápis ztráty citlivých oprávnění při deaktivaci (O5). Hotovo v B4 (ADR-138, ADR-150, ADR-152): úloha `platform.user_status_sync` převezme stav z Keycloaku, přihlášení ho nepřepíše, přidělené kroky se přeřadí, ztrátu přístupu nese `user.status_changed` a audit `user.deactivated`. Zbývá: role účtu služby `view-users` čte celý adresář realmu, zmírnění oddělený klient, rotace tajemství a Admin API jen z interní sítě. |
| T05 | Modul access, citlivá oprávnění | E | Jeden admin si přidělí citlivé oprávnění (`crm:audit:read`, `crm:privacy:approve`, `crm:mail:body` a další). | Citlivá část změny vytvoří žádost a necitlivá se použije hned (`apps/api/src/modules/access/index.ts:158` až `191`). Schvaluje jiný uživatel (`:220`). Roli admin nelze odebrat `crm:settings:admin` (`:150`, `:228`). Jedna žádost na roli (`:176` až `178`). Expirace po 7 dnech (`:112` až `124`). Seznam citlivých oprávnění jen v kontraktu (`docs/api/crm-openapi-v1.21.yaml:112` až `150`). | nízké | Kontrolovat `expires_at` i při rozhodnutí (O8). Pravidelná revize auditu `settings.role_change_*` druhou osobou. Jistota, že jedna osoba nemá v realmu dva účty s rolí admin, patří do ADR-90. |
| T06 | Modul settings, politiky a necitlivá oprávnění | T, E | Jeden admin bez druhé osoby vypne bezpečnostně významnou politiku (`signature_requires_reviewed_version`, `approval_invalidation_effect`, `deal_reopen_enabled`) nebo přidělí necitlivé oprávnění, které mění obchodní kontrolu. | Změna politik vyžaduje If-Match a důvod, audituje se a publikuje událost (`apps/api/src/modules/settings/index.ts:113` až `149`). Necitlivá změna oprávnění se audituje s důvodem (`apps/api/src/modules/access/index.ts:87`). | střední | Rozhodnout ADR, které politiky jsou bezpečnostně významné, a pro ně buď schválení druhou osobou, nebo alert správcům. Přehled změn nastavení za období pro druhou osobu. |
| T07 | Rozsah dat, čtení (IDOR) | I | Přihlášený uživatel čte firmu, kontakt, lead, obchod nebo přílohu mimo svůj rozsah podle id. | `visibleOwners` podle role (`apps/api/src/platform/permissions.ts:92`), detail mimo rozsah vrací 404 (`apps/api/src/modules/core/accounts.ts:42`, `apps/api/src/modules/core/contacts.ts:54`, `apps/api/src/modules/leads/index.ts:81`, `apps/api/src/modules/attachments/index.ts:70` až `77`). Seznamy filtrují vlastníky (`apps/api/src/modules/core/accounts.ts:101`). | nízké | Automatický test matice role krát operace krát záznam mimo rozsah pro všechny operace GET a změnové operace. Vědomě přijatý únik názvu firmy podle ADR-113 uvést v dokumentaci pro právníka. |
| T08 | Rozsah dat, navazování (ADR-127) | T, I | Uživatel naváže svůj záznam na cizí firmu nebo kontakt a tím zapisuje do cizího průběhu nebo zjišťuje existenci záznamů. | `ownerInScope` při založení i změně obchodu (`apps/api/src/modules/deals/deals.ts:206`, `:209`, `:331`), úkolu (`apps/api/src/modules/tasks/index.ts:53` až `61`), kontaktu (`apps/api/src/modules/core/contacts.ts:70`, `:154`), aktivity (`apps/api/src/modules/activities/index.ts:123` až `130`) a přílohy (`apps/api/src/modules/attachments/index.ts:159` až `160`). | nízké | Test pro každou vazbu, že záznam mimo rozsah vrací stejnou chybu jako neexistující. |
| T09 | Vlastník záznamu | T, R | Uživatel nastaví `owner_id` na libovolné UUID, třeba neexistujícího nebo neaktivního uživatele. Záznam zmizí z rozsahu všech kromě rolí s rozsahem vše, nebo se přesune k uživateli mimo tým bez jeho vědomí. | Změna se audituje se jménem pole. Kontrakt hlídá jen formát UUID (`docs/api/crm-openapi-v1.21.yaml:387` až `391`). | střední | Ověřit, že nový vlastník je známý aktivní uživatel s oprávněním ke čtení daného typu. Rozhodnout politikou, komu smí role záznam předat (O7). Ověření známého aktivního uživatele je hotové v B4 (ADR-138), test `apps/api/test/owner-validation.test.ts`. Oprávnění nového vlastníka ke čtení typu a politika předání zůstávají otevřené. |
| T10 | Výjimka z rozsahu pro řešitele (ADR-92, ADR-99) | I | Řešitel nebo fronta role získá přes výjimku přístup i k seznamům nebo jiným podzdrojům. | Výjimka platí jen u operací s `x-scope-exception` a každé použití se audituje (`apps/api/src/app.ts:192` až `209`). Detail podprocesu kombinuje rozsah, roli a výjimku (`apps/api/src/modules/processes/instances.ts:186`). | nízké | Test, že seznamové operace výjimku nepoužijí a že po ukončení přidělení přístup zanikne. |
| T11 | Náhled metadat e-mailů podřízených (ADR-42, ADR-109) | I | Manažer vidí e-mailové aktivity podřízených, i když to firma nebo tým nepovolily. Admin sám přepne náhled bez druhé osoby. | Výchozí stav vypnuto, tým má přednost před firmou (`apps/api/src/modules/settings/index.ts:60` až `65`). Seznam aktivit vynechá e-maily skrytých autorů (`apps/api/src/modules/activities/index.ts:56` až `61`, `:107`). Změna nastavení vyžaduje If-Match a audituje se (`apps/api/src/modules/settings/index.ts:157` až `188`). | střední | Pilot blokuje stanovisko právníka. Zvážit schválení druhou osobou pro zapnutí náhledu a upozornění dotčeným uživatelům. Test, že detail aktivity, hledání ani přílohy aktivit nevrací e-maily skrytých autorů. |
| T12 | Plné tělo e-mailu (ADR-27) | I, R | Uživatel bez oprávnění zkouší číst plná těla e-mailů a pokus nezanechá auditní stopu. Po nasazení konektoru může tělo uniknout mimo zapnuté případy. | `crm:mail:body` není přiřazeno žádné roli (`docs/api/crm-openapi-v1.21.yaml:139`). Operace vrací 503 a audituje pokusy, které projdou kontrolou oprávnění (`apps/api/src/modules/activities/index.ts:167` až `178`). | střední | Auditovat i odmítnutí z vrstvy oprávnění (O6). Před nasazením konektoru navrhnout mechanismus explicitně zapnutých případů z ADR-27, `Cache-Control: no-store` a test, že tělo nikde neuloží (log, událost, idempotence). |
| T13 | Maržová data (ADR-81) | I, T | Obchodník bez `crm:products:cost` odvodí marži z pravidel, úrovní schválení nebo chyb brány. Maržové pravidlo s podmínkou slevy se tiše nepoužije a obchod projde s nižší úrovní schválení. | Pravidla bez oprávnění skrývají `max_margin_percent` a nesou příznak (`apps/api/src/modules/processes/discounts.ts:23` až `34`). Úrovně nezobrazí `triggered_by` (`:222` až `233`). Zadání marže bez oprávnění vrací 403 (`:89`, `:115`). Pravidla s marží jsou do zapnutí funkčního flagu `margin_rules` neaktivní (funkce `evaluate` v `apps/api/src/modules/processes/discounts.ts`, kontrakt v1.24 `DiscountRule` a `x-feature-catalog`, ADR-137). UI u nich ukazuje štítek „Neaktivní, dokud není zapnuta funkce Pravidla podle marže“ (`apps/web/src/features/settings/DiscountRulesPage.tsx`). Zapnutí flagu API odmítne, dokud nákupní ceny nedodává zapnutý modul (ADR-155). Průchod branou s aktivním maržovým pravidlem bez `crm:products:cost` se audituje (ADR-93). Nákupní ceny se zatím neukládají (`apps/api/src/modules/deals/deals.ts:62`). | nízké | Označení pravidel s marží v UI a blokace zapnutí bez nákupních cen jsou hotové (B3, ADR-155). Před napojením ERP test na odvození marže opakovanou změnou ceny (zbytkové riziko přijaté ADR-81). |
| T14 | If-Match a souběh | T | Dva uživatelé mění stejný záznam a jedna změna tiše přepíše druhou. | `requireVersion` vrací 412 při neshodě a 422 bez hlavičky (`apps/api/src/platform/http.ts:15` až `18`). Handlery čtou řádek `FOR UPDATE` (například `apps/api/src/modules/access/index.ts:151` až `152`, `apps/api/src/modules/privacy/index.ts:403` až `404`). Povinnost hlavičky se ověřuje z kontraktu (`apps/api/src/app.ts:157` až `162`). | nízké | Architektonický test, že každá operace s parametrem `IfMatch` v kontraktu volá `requireVersion` (P6). |
| T15 | Idempotence | T, I | Opakovaný požadavek s jiným tělem pod stejným klíčem. Uložená odpověď s osobními údaji přežije výmaz. Opakování vrátí uloženou odpověď i po odebrání oprávnění. | Rezervace klíče ve stejné transakci, otisk požadavku, 422 při jiném těle a 409 při běžícím požadavku (`apps/api/src/platform/idempotency.ts`, `apps/api/src/app.ts`, funkce `handle`). Klíč je vázaný na uživatele a operaci. Úklid po 24 hodinách (`apps/api/src/platform/scheduler.ts`). Od B6 (ADR-142) se tělo odpovědi neukládá, jen stav a odkaz na záznam ve tvaru identifikátorů a kódů, jiný tvar zápis odmítne. Opakování ověří oprávnění čtecí operace a čte aktuální stav v rozsahu dat uživatele, záznam mimo rozsah vrátí 404. Úplnost opakování hlídá `checkReplays` při startu a architektonický test. Řádky starých podů s tělem do vydání 2 (`docs/provoz/technicka-uloziste.md`). | nízké | Vydání 2 B6 (omezení CHECK). Otisk požadavku `request_hash` 24 hodin, otevřený bod B6-O2. Vlastní čtení 11 operací bez čtecí operace v kontraktu je kód s vlastní kontrolou rozsahu, testy v `apps/api/test/idempotency.test.ts`. |
| T16 | Příchozí webhooky, podpis a replay | S, T, R | Kdokoli z internetu pošle podvrženou notifikaci DocuSign, Graph nebo e-shopu, nebo zopakuje starou. Stav obálky nebo synchronizace e-mailů se tím změní. | Kontrakt požaduje HMAC nad tělem (`docs/api/crm-openapi-v1.21.yaml:5307`), kontrolu času a `X-Event-Id` (`:5415`), clientState v konstantním čase (`:1598`), uložení do inboxu a dočtení dat přes API (ADR-25). Ve snapshotu žádný modul tyto operace neimplementuje a společná obsluha požadavku vždy vyžaduje token (`apps/api/src/app.ts:144`). | vysoké | Navrhnout samostatnou vstupní cestu pro inbound mimo OIDC: surové tělo pro HMAC, ověření podpisu před parsováním, okno času a evidence `X-Event-Id` nebo otisku těla, odpověď 202. Dostupnost jen z hosta inbound. Bez tohoto návrhu hrozí, že se při implementaci ověření tokenu u inbound jen vypne (O1, O2). |
| T17 | Graph validationToken a clientState | S, I | Ověření odběru odráží `validationToken` zpět jako text. Bez omezení délky a typu může odpověď nést obsah od útočníka. Notifikace s cizím clientState se zpracuje. | Kontrakt: odpověď `text/plain` do 10 sekund, položky s neplatným clientState se zahodí a auditují (`docs/api/crm-openapi-v1.21.yaml:5349` až `5351`). Implementace chybí. | střední | Při implementaci vracet jen `text/plain` s `X-Content-Type-Options: nosniff`, omezit délku, odpovídat jen na hostu inbound, clientState ukládat šifrovaně podle ADR-30 a porovnávat v konstantním čase. Test pro neplatný clientState a pro notifikace životního cyklu. |
| T18 | Nahrání přílohy | T, D | Uživatel nahraje jiný obsah, než deklaroval, přepíše potvrzenou verzi, nahraje škodlivý soubor nebo zaplní úložiště nepotvrzenými nahráními. | Nahrání jde na dočasný klíč `uploads/<id>` (`apps/api/src/modules/attachments/index.ts:173` až `174`). URL podepisuje typ, velikost a SHA-256 (`apps/api/src/platform/storage.ts:36` až `41`). Potvrzení kopíruje a porovná velikost a SHA-256 spočítané úložištěm, fail-closed (`apps/api/src/modules/attachments/index.ts:199` až `210`). Úklid dočasných klíčů (`:96` až `120`). Zamčený rodič vrací 409 (`:162`, `:197`). Velikost do 100 MiB (`docs/api/crm-openapi-v1.21.yaml:2100`). | střední | Omezit `mime` na seznam povolených typů (O15). Antivirová kontrola před stavem `available`. Kvóta nepotvrzených nahrání na uživatele. |
| T19 | Stažení přílohy | I | Předpodepsaná URL unikne (historie prohlížeče, sdílení) nebo se soubor vykreslí jako HTML na původu úložiště. | URL platí 5 minut a každé vydání se audituje (`apps/api/src/modules/attachments/index.ts:250` až `256`). `Content-Disposition: attachment` (`apps/api/src/platform/storage.ts:43` až `44`). `Referrer-Policy: no-referrer` (`deploy/overlays/prod/web/security.conf:6`). Nové okno bez `opener` (`apps/web/src/features/attachments/Attachments.tsx:50` až `51`). Anonymizovaná příloha vrací 409 (`apps/api/src/modules/attachments/index.ts:252`). | nízké | Přidat `ResponseContentType: application/octet-stream` do URL ke stažení (O15). Ověřit, že zvolené úložiště parametr `response-content-disposition` respektuje (P2). |
| T20 | Web, XSS | I, E | Uložený text (název, poznámka, překlad) se vykreslí jako skript a ukradne token ze `sessionStorage`. | React escapuje výstup, v `apps/web/src` není `dangerouslySetInnerHTML` ani `innerHTML`. CSP `script-src 'self'`, `object-src 'none'`, `base-uri 'self'` (`deploy/overlays/prod/web/security.conf:3`). `style-src` bez `'unsafe-inline'`, styly, které React Aria vkládá za běhu, povoluje jen otisk SHA-256 jejich obsahu. Build ukázky s produkčními hlavičkami ověřuje, že prohlížeč nic nezablokoval a otisky odpovídají nainstalované verzi (`apps/web/e2e/csp.spec.ts`, CSP-K1). Odkazy `mailto:` a `tel:` mají pevný prefix (`apps/web/src/features/contacts/ContactPage.tsx:90` až `91`). | nízké | Test CSP v prohlížeči (Playwright) a test, že překlady z API se vykreslují jako text. Při každé nové knihovně pro formátovaný text revize. |
| T21 | Web a API, CSRF | T | Cizí stránka přiměje prohlížeč přihlášeného uživatele odeslat změnu na API. | API přijímá jen Bearer token v hlavičce, ne cookie (`apps/web/src/api/client.ts:109`). Přihlášení přes authorization code s PKCE a state (`apps/web/src/auth/auth.ts:14` až `24`). UI a API na stejném původu bez CORS (ADR-116). | nízké | Nezavádět cookie session do API. Test, že API neodpovídá s hlavičkami CORS pro cizí původ. |
| T22 | Hlavičky a clickjacking | T, I | Stránka CRM se vloží do cizího rámce nebo prohlížeč odhadne typ odpovědi API. | Web: `frame-ancestors 'none'`, HSTS, `nosniff`, COOP (`deploy/overlays/prod/web/security.conf:3` až `8`). Odpovědi `/v1` jdou přímo z API a vlastní bezpečnostní hlavičky nenastavují. | nízké | Nastavit `X-Content-Type-Options: nosniff` a `Cache-Control: no-store` u odpovědí API s osobními údaji a ověřit HSTS na ingressu (P5). |
| T23 | Logy API, webu a ingressu | I | Osobní údaje z URL, těla nebo chyby databáze skončí v logu. | Logger zapisuje jen šablonu trasy a stav (`apps/api/src/app.ts:57` až `65`). Chyba databáze jen se SQLSTATE a jmény objektů (`apps/api/src/app.ts:42` až `48`). Přístupový log ingressu vypnutý (`deploy/base/ingress.yaml:9`). Log nginx bez IP, user agenta a dotazu (`apps/web/nginx/nginx.conf:26` až `27`). Id od klienta jen jako `client_request_id` (`apps/api/src/app.ts:73` až `76`). | nízké | Ostatní chyby se logují se zprávou (`apps/api/src/app.ts:49`). Zprávy knihoven (S3, Ajv, oidc) ověřit testem na obsah a podle výsledku omezit na typ a kód. |
| T24 | Události (ADR-61) | I | Událost v outboxu nese jméno nebo e-mail a zůstane 30 dní po výmazu. | Události nesou identifikátory, například `activity.created` bez předmětu (`apps/api/src/modules/activities/index.ts:153` až `154`). Validace proti katalogu ve dev a staging (`deploy/overlays/staging/kustomization.yaml:22`), v prod vypnutá (`deploy/overlays/prod/kustomization.yaml:22`). | nízké | Test v CI, že schémata v `docs/events/schemas` nepovolují další vlastnosti a že všechny testy běží s validací událostí. |
| T25 | Audit, obsah | I | Volný text důvodu v auditu nese jméno subjektu a přežije výmaz. | Audit nese jen názvy polí (`apps/api/src/platform/audit.ts:16`). Výmaz maže důvody u záznamů subjektu (`clearAuditReasons` v `apps/api/src/platform/audit.ts`), u kontaktů a leadů modul `audit` ve vlastní fázi před vlastníky subjektu (ADR-89, B9). Test `apps/api/test/erasure-audit.test.ts` ověřuje, že při zahájení fáze vlastníků už důvody nejsou a že zmizely i u obchodu z konverze a jeho podprocesu (ADR-128). Čtení auditu jen s `crm:audit:read` a samo se audituje (`apps/api/src/modules/audit/index.ts:53`). | nízké | – |
| T26 | Audit, integrita a průkaznost | R, T | Kompromitovaný pod API maže nebo mění auditní stopu. Odmítnuté pokusy a útoky hrubou silou nezanechají stopu ani metriku. | Role API nemá UPDATE a DELETE na `platform.audit_events` kromě sloupce `reason` (`apps/api/src/platform/migrate.ts:104` až `106`). Id korelace volí server (`apps/api/src/app.ts:68`). | střední | Auditovat odmítnutí 403 a metriky 401 a 403 (O6, O11). Omezit UPDATE `reason` na cestu výmazu (například funkce s `SECURITY DEFINER`). Export auditu mimo databázi s ochranou proti přepisu. |
| T27 | Výmaz osobních údajů | T, R, E | Jedna osoba sama vymaže údaje, výmaz proběhne jen částečně nebo se na zamčený záznam mezitím zapíšou nová data. | Schvaluje jiný uživatel (`apps/api/src/modules/privacy/index.ts:407`). Zámek záznamů, záznam jen v jedné žádosti (`:388` až `395`). Fáze s lhůtou, idempotentní obsluhy v transakci (`apps/api/src/platform/erasure.ts:17` až `55`, `apps/api/src/modules/privacy/index.ts:235` až `253`). Registr hlídá obsluhu výmazu u modulů s osobními údaji (`apps/api/src/platform/modules.ts:91` až `93`). Deduplikace během zámku kandidáty k zahrnutým záznamům neukládá, odloží shodu jen s identifikátory a po dokončeném výmazu ji zahodí (`apps/api/src/modules/dedupe/index.ts`, ADR-89, ADR-98, B9). | nízké | Doplnit výmaz uložených odpovědí idempotence (O9). Test celého výmazu včetně příloh aktivit, úkolů a komentářů podprocesů podle ADR-128. |
| T28 | Výmaz po obnově ze zálohy (ADR-59, ADR-133) | T, I | Po obnově k času před výmazem se osobní údaje vrátí, protože deník chybí, je neúplný nebo ho někdo upravil. | Dokončený výmaz zapíše odběratel do `erasure-journal/` (`apps/api/src/modules/privacy/index.ts:304` až `312`). Příkaz `reapply-erasures` uplatní deník v pořadí a s auditem (`apps/api/src/platform/erasure.ts:96` až `124`). Runbook `docs/provoz/obnova-ze-zalohy.md`. | střední | Oddělit přístup k deníku od klíčů API a zapnout Object Lock (O12). Ověřit schéma položek deníku při čtení. Pravidelné porovnání dokončených žádostí s deníkem. Alert `CrmInboxDeadLetterErasure` se severity critical hlásí odběratele `privacy.*` a `erasure:*` v dead letter a položku lze přehrát i po 30 dnech nástrojem replay-cli (B1, ADR-135, P3). Test obnovy podle runbooku. |
| T29 | Zálohy Postgresu | I | Záloha nebo WAL archiv unikne a nese všechna osobní data za 30 dní včetně vymazaných. | ADR-59 přijímá 30 dní PITR. Nastavení záloh není v repozitáři. | střední | Šifrování záloh klíčem ve správci klíčů, oddělený přístup, auditované čtení záloh, čtvrtletní test obnovy včetně kroku `reapply-erasures` (P8). |
| T30 | Tajemství | I, E | Únik klíčů S3 nebo databáze dává přímý přístup k datům mimo kontrolu oprávnění CRM. Budoucí tokeny konektorů leží nešifrované. | Tajemství jen přes ExternalSecrets (`deploy/base/externalsecret.yaml`), oddělené `crm/api` a `crm/migrate` (ADR-131). `config.json` bez tajemství (`deploy/overlays/prod/web/config.json`). Žádný token službového účtu v podech (`deploy/base/deployment.yaml:23`). | střední | Krátkodobé přihlašovací údaje k úložišti místo statických klíčů, rotace podle ADR-30. Šifrování tokenů konektorů přes správce klíčů zatím není v kódu (O14). |
| T31 | Databázová role API (ADR-131) | E, T | Chyba nebo kompromitace API změní schéma nebo historii migrací. | Role `crm_app` bez DDL, bez TRUNCATE a TRIGGER, migrace jen pro čtení (`apps/api/src/platform/migrate.ts:95` až `106`). Job nastavuje `APP_DB_ROLE` (`deploy/base/migrate-job.yaml:36` až `37`). | nízké | Bez proměnné `APP_DB_ROLE` migrace práva tiše nenastaví (`apps/api/src/migrate-cli.ts:12` až `14`). Změnit na chybu (O13). |
| T32 | Dodavatelský řetězec | T | Podvržená závislost nebo image se dostane do produkce. | `pnpm install --frozen-lockfile` (`Dockerfile:10`, `Dockerfile.web:12`, `.github/workflows/ci.yml:41`). Základní image přes digest (`Dockerfile:3`, `Dockerfile.web:3` až `4`). Actions připnuté na SHA. SBOM, provenance a podpis cosign (`.github/workflows/release.yml:79` až `95`), ověření podpisu před povýšením (`:165`). CI odmítne image bez digestu (`deploy/check-pod-security.py:50` až `52`). | střední | pnpm se instaluje přes `npm install -g` bez ověření integrity (`Dockerfile:7`, `Dockerfile.web:8`). V CI chybí kontrola zranitelností závislostí a image. Ověření podpisu při přijetí do clusteru je podle ADR-117 navazující krok. Ochrana main podle ADR-126 je otevřená (O16). |
| T33 | DoS a limity | D | Přihlášený uživatel nebo skript zahltí API drahými dotazy, hledáním nebo seznamy. Neomezené nahrávání zaplní úložiště. | Limit těla 1 MiB (`apps/api/src/app.ts:70`). `limit` do 200 a `q` do 200 znaků (`docs/api/crm-openapi-v1.21.yaml:219` až `230`). HPA a limity paměti (`deploy/base/deployment.yaml:70` až `72`). | střední | Kvóty z CLAUDE.md (Redis, token bucket) v kódu nejsou (O10). Doplnit limit na uživatele a na IP na ingressu. Seznam příloh načítá všechny verze do paměti (`apps/api/src/modules/attachments/index.ts:240` až `244`) a stránkuje až potom. |
| T34 | Zneužití admina | E, I, R | Admin využije rozsah vše, čtení auditu a správu nastavení k nahlížení do dat, změně hierarchie (rozsah týmu, schvalovatelé, náhled e-mailů) nebo k potichu provedeným změnám pravidel. | Citlivá oprávnění a výmaz schvaluje druhá osoba (T05, T27). Čtení auditu se audituje (`apps/api/src/modules/audit/index.ts:53`). Změny nastavení nesou `changed_by` a audit. | střední | Oddělit role: správa nastavení, audit a soukromí ne v jedné roli. Pravidelná revize auditu druhou osobou. Alert na změny hierarchie, náhledu e-mailů a bezpečnostně významných politik. Zvážit schválení druhou osobou pro zpětné změny hierarchie podle ADR-58. |
| T35 | Síťové zóny (ADR-29) | S, I, D | Příchozí webhooky jdou přes host crm a sdílí s UI stejné cesty a limity. API nemá egress allowlist k externím službám a NetworkPolicy neumí povolit cíl podle jména. | Default deny a výslovná povolení (`deploy/base/networkpolicy.yaml:1` až `73`). Web bez egress (`:73`). Keycloak na vlastním hostu (`deploy/overlays/prod/kustomization.yaml:17`). | střední | Doplnit Ingress hosta inbound jen s cestami `/v1/inbound/*` a odebrat je z hosta crm (O2). Pro egress k M365, DocuSign a ERP zvolit řešení s allowlistem podle FQDN (egress gateway nebo CNI s FQDN politikou). |
| T36 | Management port | I | Metriky nebo sondy prozradí interní údaje nebo jsou dostupné z internetu. | Port 9000 jen z namespace `monitoring` (`deploy/base/networkpolicy.yaml:26` až `30`). Ingress vede jen na port `http` (`deploy/base/ingress.yaml:22`). Metriky nesou jen operationId a počty. | nízké | Test, že `/metrics` není dostupné přes ingress. |
| T37 | Konfigurace webu | S | Změna `config.json` přesměruje přihlášení na podvržené IdP. | `config.json` jen z ConfigMap overlay, image ho maže (`Dockerfile.web:18`). Ověřuje se při každém načtení. CSP omezuje `connect-src`, `frame-src` a `form-action` na známý Keycloak (`deploy/overlays/prod/web/security.conf:3`). | nízké | Změny overlay jen přes PR s revizí (ADR-126). |
| T38 | Úložiště S3, veřejná adresa a CORS | I, T | Úložiště musí být dostupné z prohlížečů. Chybná politika bucketu nebo CORS povolí výpis objektů, anonymní čtení nebo nahrání z cizího původu. | Bucket na prostředí, šifrování na straně úložiště (ADR-106). Konfigurace bucketu není v repozitáři. | střední | Před pilotem ověřit: zákaz anonymního přístupu a výpisu, CORS jen pro adresu CRM a metody PUT a GET, verzování nebo Object Lock pro `erasure-journal/` (P9). |
| T39 | Externí služby (M365, DocuSign, ERP, e-shop) | I, T, E | Aplikace Graph s aplikačními oprávněními bez omezení na skupinu schránek čte všechny schránky firmy. Podvržená odpověď ERP změní ceny a tím schválení slev. Únik tokenu konektoru dává přístup do externího systému. | ADR-57 požaduje omezení aplikace na skupinu schránek v Exchange Online (otevřený bod). ADR-24 povoluje ERP jen přes adaptér s cache. ADR-51 rozhoduje podle stavu obálky načteného přes API. V kódu nic z toho není. | vysoké | Před pilotem: application access policy v Exchange Online a její ověření, nejmenší rozsah oprávnění u DocuSign a ERP, tokeny šifrované podle ADR-30, ověření TLS a odpovědí adaptéru schématem, cache jen v Postgresu bez kopie mimo výmaz. |
| T40 | Feature flagy a kill switch (ADR-137) | D, R, T | Držitel `crm:settings:admin` vypne modul a znemožní práci všem uživatelům, nebo zapnutím `margin_rules` změní úrovně schválení slev. Vypnutí audit, oprávnění nebo výmazu by zakrylo stopy nebo zastavilo zákonné povinnosti. | `crm:settings:admin` je citlivé oprávnění (ADR-78). Změna vyžaduje důvod, zapisuje audit a publikuje `settings.feature_flag_changed` (`apps/api/src/modules/settings/index.ts`). Moduly platform, audit, access, settings, privacy, org, i18n, inbound, core, deals, leads, processes a dedupe vypnout nejde, seznam je konstanta v kódu (`apps/api/src/platform/features.ts`, ADR-151, ADR-155). Modul se zapnutými závislými moduly vypnout nejde a příchozí webhook se uloží i při vypnutém konektoru, takže vypnutím nevznikne ztráta dat. Obsluha výmazu běží i u vypnutého modulu (ADR-83). Handlery vypnutého modulu nic neztratí a do dead letter se nedostanou. 503 se vrací až po ověření tokenu a oprávnění. | nízké | Alert na `settings.feature_flag_changed` s vypnutím modulu. Provozní pravidlo, že kill switch je dočasný, protože nepublikované události vypnutého modulu se neuklízí, ale po 30 dnech už k nim nemusí existovat PITR. |
| T41 | Replay a uzavření dead letter (ADR-135, ADR-158) | S, R, T, I | Operátor s přístupem k nasazení přehraje nebo uzavře položku pod cizím id uživatele CRM, uzavřením skryje alert u položky, kterou šlo přehrát, přehraje ji během rolling deploy, kdy staré pody doručí událost všem odběratelům, nebo výstup nástroje prozradí osobní údaje z textu výjimky. Neidempotentní odběratel zopakuje vedlejší účinek. | `replay-cli` není operace API (`apps/api/src/replay-cli.ts`). Operátor musí být aktivní uživatel s `crm:settings:admin`, jinak nástroj nic nezmění a audituje odmítnutí (ADR-149). Každé přehrání má audit `platform.dead_letter_replayed` a každé uzavření `platform.dead_letter_closed` s uživatelem, kódem příčiny a důvodem. Uzavření přehratelnou položku odmítne a uzavřený řádek zůstává v databázi. Výstup nese jen identifikátory, typy, počty a kódy, `last_error` jen ve tvaru kódu, jinak `unclassified`. Doručení jen zvoleným odběratelům přes `redelivery_handlers`. Postup zakazuje replay během nasazení (`docs/provoz/dead-letter-replay.md`). Job běží pod rolí API bez práva měnit schéma a audit jen přidává (ADR-131). | nízké | Identitu operátora nevaže na Keycloak, kryje ji jen přístup k nasazení a audit Kubernetes, kdo Job vytvořil. Idempotenci odběratele replay neověřuje, vyžaduje ji katalog událostí. |
| T42 | Import dat z jiných CRM (ADR-143, ADR-146, ADR-147, C6) | S, T, R, I, D, E | Únik tokenu HubSpot z gitu, logu nebo odpovědi API otevře čtení celého CRM zákazníka. Podvržená odpověď zdroje nebo útočník s `crm:settings:admin` založí obchody ve fázi s branou a obejde schválení slevy. Ostrý běh bez kontroly založí tisíce chybných záznamů nebo duplicit. Problémy běhu, audit nebo událost obsahují jména, e-maily a telefony. Import po výmazu osobu ze zdroje znovu obnoví. Dlouhý běh vyčerpá limity zdroje, které používají jiné integrace zákazníka. | Token jen ze správce klíčů přes ExternalSecret v komponentě `deploy/components/import-hubspot`, v konfiguraci jen v paměti procesu, do odpovědí ani chyb se nedostane, chyby zdroje jsou jen kódy (`apps/api/src/modules/import/adapters/hubspot.ts`). Všechny operace vyžadují citlivé `crm:settings:admin` a odmítnutí se audituje (ADR-149). Ostrý běh jen z dokončeného zkušebního běhu se stejnou verzí mapování, nejvýš jeden aktivní běh, nemapovaná fáze nebo vlastník ostrý běh zastaví (ADR-143). Zápis jde přes funkce domén se stejnými pravidly jako API včetně aktivního vlastníka (ADR-138), obchod ve fázi s branou se audituje s odkazem na běh a brány platí od dalšího přechodu (ADR-147). Problémy nesou jen klíč textu, pole a id ve zdroji, audit jen názvy polí a odkaz na běh, událost `import.run_completed` jen počty. Původ zůstává i po výmazu a další běh osobu nezaloží, výmaz smaže problémy s id osoby. Adaptér nechává rezervu limitu podle hlaviček X-HubSpot-RateLimit-*, denní limit běh zastaví. Kill switch modul zastaví bez nasazení (ADR-137). | střední | Egress allowlist podle FQDN na `api.hubapi.com` (D4, T35). Rotace tokenu podle `docs/provoz/import-dat.md`. Stanovisko právníka k uchování původního id po výmazu (R3). Kontrola u každého ostrého běhu, že zkušební běh neukázal neočekávané problémy, a revize mapování fází s branou druhou osobou zvážit v ADR. |

### 3.1 Souhrn podle rizika

| Zbytkové riziko | Počet | Hrozby |
|---|---|---|
| vysoké | 2 | T16, T39 |
| střední | 19 | T02, T03, T04, T06, T09, T11, T12, T17, T18, T26, T28, T29, T30, T32, T33, T34, T35, T38, T42 |
| nízké | 21 | T01, T05, T07, T08, T10, T13, T14, T15, T19, T20, T21, T22, T23, T24, T25, T27, T31, T36, T37, T40, T41 |
| celkem | 42 | |

Obě vysoká rizika vycházejí z toho, že pilot F1 podle ADR-52 obsahuje M365 a DocuSign, ale snapshot nemá žádnou část vstupní ani výstupní integrace. Riziko je tedy hlavně v návrhu, který teprve vznikne.

## 4. Mezery

### 4.1 Ověřená zjištění

Každé zjištění je ověřené čtením kódu ve snapshotu `555eef2`.

| ID | Zjištění | Požadavek | Místo v kódu | Hrozba |
|---|---|---|---|---|
| O1 | Společná obsluha požadavku volá ověření tokenu u každé operace a nemá větev pro operace inbound (`security: []`). Žádný modul neimplementuje `receiveDocusignConnect`, `receiveGraphNotifications`, `receiveGraphLifecycle`, `receiveEshopWebhook` ani `receiveTelephonyWebhook`. Fastify parsuje JSON, surové tělo pro HMAC se nikde nezachytává. | ADR-25, ADR-51, ADR-57, kontrakt `docs/api/crm-openapi-v1.21.yaml:5298` až `5481` | `apps/api/src/app.ts:144`, `apps/api/src/platform/contract.ts:177`, `apps/api/src/modules/index.ts:37` až `56` | T16, T17 |
| O2 | Ingress má jen host crm. Host inbound chybí a cesty `/v1/inbound/*` by šly přes host crm. | ADR-29, kontrakt `servers` u inbound (`docs/api/crm-openapi-v1.21.yaml:5303` až `5305`) | `deploy/base/ingress.yaml:15` až `26` | T16, T35 |
| O3 | `PermissionService.invalidate()` nikdo nevolá. Změna oprávnění role se v ostatních podech projeví až po vypršení cache. Vyřešeno v B2 (ADR-136): změna oprávnění rolí a politik pošle v transakci `pg_notify` a posluchač v každém podu cache zahodí, ověřuje `apps/api/test/settings-invalidation.test.ts`. | ADR-101 (událost má zneplatnit cache) | `apps/api/src/platform/permissions.ts:40`, `:67`, `apps/api/src/main.ts:41` | T03 |
| O4 | Změna citlivých oprávnění uživatele zapíše audit a událost, ale nespustí alert ani neupozorní adminy. Modul upozornění `user.sensitive_access_changed` neodebírá a metrika pro alert neexistuje. | ADR-90 | `apps/api/src/platform/users.ts:39` až `49`, `apps/api/src/modules/notifications/index.ts:13`, `:71`, `apps/api/src/platform/metrics.ts:26` až `66` | T02, T05 |
| O5 | Uživatel v `platform.users` je vždy `active: true` a nic ho nedeaktivuje. Ztráta citlivých oprávnění se zjistí jen při dalším přihlášení. Vyřešeno v B4 (ADR-138, ADR-150): stav převezme z Keycloaku úloha `platform.user_status_sync` (`apps/api/src/platform/user-status.ts`), `touch()` při konfliktu `active` nemění, kroky neaktivního uživatele přeřadí handler `processes.inactive_user`. Ověřuje `apps/api/test/user-status.test.ts` a `apps/api/test/inactive-reassign.test.ts`. Přístup zakázaného uživatele ukončí přístupový token na 5 minut (ADR-152), delší token nebo token bez iat CRM odmítne s 401, s metrikou `crm_auth_token_lifetime_rejected_total` a auditem `auth.token_rejected` (ADR-156). | ADR-90, ADR-76 (fronty a schvalovatelé z aktivních uživatelů) | `apps/api/src/platform/users.ts:34`, `:36`, `:67` až `70` | T04 |
| O6 | Odmítnutí z vrstvy oprávnění (403) se neaudituje. U `getEmailBody` kontrakt požaduje audit i odmítnutých pokusů, handler ale audituje jen pokusy, které kontrolou oprávnění prošly. | kontrakt `docs/api/crm-openapi-v1.21.yaml:3564`, ADR-27 | `apps/api/src/app.ts:148`, `apps/api/src/platform/permissions.ts:82` až `88`, `apps/api/src/modules/activities/index.ts:167` až `178` | T12, T26 |
| O7 | `owner_id` se při založení ani změně firmy, kontaktu, obchodu a leadu neověřuje proti známým aktivním uživatelům. Vyřešeno v B4 (ADR-138): `requireActiveUsers` v `apps/api/src/platform/users.ts` vrací 422 pro `owner_id` i `assignee_id` úkolu a konverze s neaktivním vlastníkem leadu vrací 422. | ADR-104 a ADR-127 (rozsah dat podle vlastníka), opatření úplně chybí | `apps/api/src/modules/core/accounts.ts:130`, `apps/api/src/modules/core/contacts.ts:156`, `apps/api/src/modules/deals/deals.ts:336`, `apps/api/src/modules/leads/index.ts:266` | T09 |
| O8 | Rozhodnutí o žádosti o citlivé oprávnění kontroluje jen stav `pending`, ne `expires_at`. Prošlou žádost lze schválit, dokud ji úloha (každých 300 s) nepřepne. | ADR-78 (žádost vyprší po 7 dnech) | `apps/api/src/modules/access/index.ts:219`, `:112` až `124` | T05 |
| O9 | Uložené odpovědi idempotence nesou celé tělo odpovědi včetně osobních údajů 24 hodin a výmaz je nečistí. | ADR-142, vyřešeno v B6 vydání 1: tělo se neukládá a opakování vrátí aktuální, tedy anonymizovaný stav (test `apps/api/test/privacy.test.ts`). Vydání 2 vyprázdní řádky starých podů a omezení CHECK zápis těla zakáže | `apps/api/src/platform/idempotency.ts`, `apps/api/src/app.ts`, `apps/api/migrations/platform/0013_idempotency_ref.sql` | T15, T27 |
| O10 | Kvóty a omezení rychlosti nejsou. Redis není v kódu, v `compose.yaml` ani v manifestech. | CLAUDE.md (Kvóty: token bucket v Redisu), bez samostatného ADR | `apps/api/src/app.ts:56` až `71`, `compose.yaml`, `deploy/base/ingress.yaml:5` až `9` | T33 |
| O11 | Metriky požadavků se zapisují až po úspěšném návratu obsluhy. Odpovědi 401, 403, 404, 412 a 422 vyhozené výjimkou v metrikách nejsou, takže nejde alertovat na nárůst odmítnutí. | CLAUDE.md (observabilita, SLO), opatření chybí | `apps/api/src/app.ts:124` až `126` | T26, T33 |
| O12 | Deník výmazů je ve stejném bucketu jako přílohy a API k němu má stejné statické klíče s právem zápisu a mazání. Položky deníku se čtou bez ověření schématu. | ADR-133 (deník mimo dosah běžných změn, Object Lock v produkci) | `deploy/base/externalsecret.yaml:19` až `26`, `apps/api/src/platform/config.ts:53` až `60`, `apps/api/src/platform/storage.ts:61` až `63`, `apps/api/src/platform/erasure.ts:105` až `107` | T28 |
| O13 | Bez proměnné `APP_DB_ROLE` migrace práva role API nenastaví a jen to vypíše. Manifest proměnnou nastavuje, chyba hrozí při ručním spuštění. | ADR-131 | `apps/api/src/migrate-cli.ts:12` až `14`, `deploy/base/migrate-job.yaml:36` až `37` | T31 |
| O14 | Šifrování tokenů přes správce klíčů s rotací v kódu není. Klíče k úložišti jsou statické. | ADR-30 | `apps/api/src/platform/config.ts:58` až `59`, `deploy/base/externalsecret.yaml:19` až `26` | T30, T39 |
| O15 | Pole `mime` je libovolný řetězec bez seznamu povolených typů. URL ke stažení nepřepisuje typ obsahu, úložiště vrátí typ zadaný klientem. | ADR-106 (opatření proti vykreslení obsahu chybí) | `docs/api/crm-openapi-v1.21.yaml:2099`, `apps/api/src/platform/storage.ts:42` až `45` | T18, T19 |
| O16 | pnpm se v obou image instaluje přes `npm install -g` bez ověření integrity. CI nekontroluje zranitelnosti závislostí ani image. Ochrana větve main a ověření podpisu v clusteru nejsou zapnuté. | ADR-117, ADR-126 | `Dockerfile:7`, `Dockerfile.web:8`, `.github/workflows/ci.yml`, `.github/workflows/release.yml` | T32 |
| O17 | Pravidlo slevy s maržovou podmínkou se do zapnutí `margin_rules` vynechá celé, i s podmínkou procenta nebo částky. Vytvoření takového pravidla API nevaruje. Chování je popsané v kontraktu, jde o riziko chybné konfigurace. Částečně vyřešeno v B3: UI pravidlo označí jako neaktivní a flag se zapíná v nastavení s varováním. | ADR-50, ADR-81 | `apps/api/src/modules/processes/discounts.ts:160`, `docs/api/crm-openapi-v1.21.yaml:1181` | T13 |

### 4.2 Podezření k ověření testem nebo kontrolou mimo repozitář

| ID | Podezření | Proč | Jak ověřit | Hrozba |
|---|---|---|---|---|
| P1 | API v produkci nemusí dosáhnout na JWKS, nebo na něj jde přes veřejnou adresu. | JWKS se odvozuje z veřejného `OIDC_ISSUER` (`apps/api/src/platform/config.ts:44`, `deploy/overlays/prod/kustomization.yaml:17`), NetworkPolicy povoluje jen namespace `keycloak` na portu 8443 (`deploy/base/networkpolicy.yaml:45` až `49`). | Test ve staging: start API, první ověření tokenu a rotace klíče realmu. Případně nastavit `OIDC_JWKS_URL` na interní službu. | T01 |
| P2 | Zvolené úložiště nemusí respektovat `response-content-disposition`. | Chování S3 kompatibilních úložišť se liší, ADR-106 úložiště ještě nevybral. | Test: nahrát soubor s typem `text/html` a ověřit hlavičky odpovědi předpodepsané URL. | T19 |
| P3 | Dokončený výmaz může chybět v deníku. | Zápis dělá asynchronní odběratel (`apps/api/src/modules/privacy/index.ts:304` až `312`). Po 5 neúspěších jde položka do dead letter (`apps/api/src/platform/events.ts`). Metrika `crm_inbox_dead{handler}` a alert `CrmInboxDeadLetterErasure` jsou v B1 (`deploy/base/prometheusrule.yaml`), událost se neuklízí a přehraje ji replay-cli (ADR-135). | Ve staging test s nedostupným úložištěm: alert se spustí, po obnově úložiště replay podle `docs/provoz/dead-letter-replay.md` zapíše deník. | T28 |
| P4 | Nastavení realmu: platnost access tokenu, rotace refresh tokenu, omezení publika `crm-api` na klienta `crm-web`, ochrana proti hádání hesel a MFA. | Realm je mimo repozitář (ADR-23, ADR-111). | Revize Terraformu realmu a test chování tokenů. | T01, T03, T20 |
| P5 | HSTS a další hlavičky u odpovědí `/v1` závisí na nastavení ingress-nginx. | API vlastní bezpečnostní hlavičky nenastavuje. | Kontrola hlaviček odpovědi `/v1` ve staging. | T22 |
| P6 | Ne každá operace s If-Match musí volat `requireVersion`. | Kontrola je v handlerech, ne centrálně. | Architektonický test nad kontraktem a handlery nebo integrační test 412 pro každou takovou operaci. | T14 |
| P7 | Po obnově k času, kdy žádost o výmaz běžela, zůstanou záznamy zamčené a žádost v mezistavu. | `reapply-erasures` neupravuje stav žádostí (`apps/api/src/platform/erasure.ts:111` až `122`). | Test obnovy podle runbooku s žádostí ve stavu `processing`. | T28 |
| P8 | Zálohy nemusí být šifrované a přístup k nim oddělený. | Nastavení záloh není v repozitáři. | Revize nastavení CloudNativePG nebo poskytovatele. | T29 |
| P9 | Bucket může povolovat výpis nebo anonymní přístup a CORS může být širší než adresa CRM. | Nastavení bucketu není v repozitáři (otevřený bod v CLAUDE.md). | Kontrola politiky bucketu a CORS ve staging a prod. | T38 |
| P10 | Přílohy u obchodů a firem s osobními údaji subjektu výmaz nezahrne. | Výmaz maže přílohy kontaktu, leadu a jejich aktivit (`apps/api/src/modules/attachments/index.ts:132` až `150`), což odpovídá ADR-107. | Stanovisko právníka k výjimkám z výmazu (ADR-59). | T27 |
| P11 | E-mailové aktivity skrytých autorů mohou prosakovat přes jiné cesty než seznam aktivit (detail záznamu, hledání, přílohy aktivit). | Filtr je ve `listActivities` (`apps/api/src/modules/activities/index.ts:107`), přílohy aktivit se řídí autorem (`apps/api/src/modules/attachments/index.ts:59` až `60`). | Integrační test s manažerem a podřízeným z týmu s vypnutým náhledem. | T11 |

## 5. Doporučené bezpečnostní testy před pilotem

Testy jsou seřazené podle priority. Kde je to možné, patří do `apps/api/test` jako integrační testy pod rolí s produkčními právy (ADR-131).

### 5.1 Blokující pro pilot

1. Návrhová revize vstupní cesty inbound před implementací konektorů a k ní testy: neplatný podpis 401, prošlé okno času 401, opakované `X-Event-Id` 202 s `duplicate true`, neplatný clientState se zahodí a audituje, `validationToken` vrací jen `text/plain` s omezenou délkou, inbound cesty nejsou dostupné přes host crm (O1, O2, T16, T17).
2. Ověření application access policy v Exchange Online: aplikace nečte schránku mimo pilotní skupinu (T39).
3. Matice oprávnění: pro každou operaci kontraktu a každou roli ověřit 403 bez oprávnění a 404 pro záznam mimo rozsah dat. Rozšířit stávající `apps/api/test/architecture.test.ts` a `apps/api/test/related-scope.test.ts` (T07, T08).
4. Citlivá oprávnění: žadatel nesmí schválit, prošlou žádost nelze schválit (O8), odebrané citlivé oprávnění přestane platit v ostatních podech do stanovené doby (O3), změna vyvolá upozornění adminů a alert (O4).
5. Výmaz: celý průběh přes všechny fáze včetně příloh, úkolů, komentářů podprocesů a důvodů v auditu, kontrola, že v databázi ani v `platform.idempotency_keys` a `platform.inbox` nezůstane jméno, e-mail ani telefon subjektu (O9, T27).
6. Obnova ze zálohy podle `docs/provoz/obnova-ze-zalohy.md` ve staging: obnova k času před výmazem, `reapply-erasures`, kontrola auditu `privacy.erasure_reapplied`, simulace chybějícího deníku (T28, P3, P7).
7. Kontrola nastavení úložiště: bez anonymního přístupu a výpisu, CORS jen pro adresu CRM, Object Lock nebo verzování pro `erasure-journal/`, oddělený přístup k deníku (P9, O12).

### 5.2 Před pilotem doporučené

8. Token: odmítnutí tokenu s jiným `iss`, `aud`, algoritmem, prošlým `exp`, `sub` mimo UUID a s platností nad 300 s nebo bez `iat` (ADR-156, pokryto v `apps/api/test/keycloak.test.ts`). Ověření dostupnosti JWKS ve staging (T01, P1).
9. Přílohy: neshoda SHA-256 nebo velikosti vede na `rejected` a smazání souborů, nahrání po potvrzení nepřepíše trvalý klíč, stažení anonymizované přílohy vrací 409, hlavičky stažení u zvoleného úložiště (T18, T19, P2).
10. If-Match: pro každou operaci s `IfMatch` test 412 a 422 bez hlavičky (P6).
11. Idempotence: stejný klíč s jiným tělem 422, souběžné požadavky 409, opakování po chybě znovu provede akci (T15).
12. Logy: test, který projde chybové cesty API (validace, chyba databáze, chyba úložiště) a ověří, že log neobsahuje hodnoty z požadavku (T23).
13. Web v prohlížeči (Playwright, ADR-134): CSP blokuje inline skript, uložený text s HTML se vykreslí jako text, token je jen v `sessionStorage`, Nedávno zobrazené se smaže při odhlášení (T20, ADR-130).
14. Hlavičky: kontrola HSTS, `nosniff` a `Cache-Control` u odpovědí `/v1` a webu ve staging (P5, T22).
15. Náhled e-mailů podřízených: manažer z týmu s vypnutým náhledem nevidí e-mailové aktivity podřízených v seznamu, detailu ani přes přílohy aktivit (P11).
16. Vlastník záznamu: pokus nastavit `owner_id` na neexistujícího uživatele (O7). Pokryto v `apps/api/test/owner-validation.test.ts`.
17. Zátěž: test s limitem 200 položek, hledáním a seznamem příloh s mnoha verzemi, ověření chování HPA a limitů paměti (T33).

### 5.3 Průběžně

18. Kontrola zranitelností závislostí a image v CI a pravidelná aktualizace (O16).
19. Ověření podpisu image při přijetí do clusteru podle ADR-117.
20. Čtvrtletní test obnovy včetně výmazů (CLAUDE.md, ADR-133).
21. Pravidelná revize auditu změn oprávnění, politik, hierarchie a náhledu e-mailů druhou osobou (T06, T34).

## 6. Předpoklady a otevřené otázky

- Realm Keycloaku, Terraform, nastavení úložiště, záloh a clusteru nebyly k dispozici. Hodnocení T02, T29, T38 a T39 na nich závisí.
- Hodnocení vychází ze snapshotu větve `test/e2e`. Konektory, Redis a inbound v něm nejsou, takže jejich hrozby jsou hodnocené podle ADR a kontraktu.
- Stanovisko právníka k náhledu metadat e-mailů (ADR-42) a k výjimkám z výmazu (ADR-59) může změnit hodnocení T11 a P10.
- Nové ADR by měly rozhodnout: návrh vstupní cesty inbound (O1), seznam bezpečnostně významných politik se schválením druhou osobou (T06), deaktivaci uživatelů (O5) a ochranu deníku výmazů klíči oddělenými od API (O12).
