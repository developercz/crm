# Zadání pro vývojový tým: integrace a import (C1, C6, C7, C8)

| Položka | Hodnota |
|---|---|
| Úkoly | C1, C6, C7 a C8 z `docs/plan/backlog-po-revizi.md`, sekce 3 |
| Zdroj kódu | commit 555eef2, cesty jsou relativní ke kořeni repozitáře a čísla řádků platí pro tento commit |
| Rozhodnutí | `docs/adr/adr-register.md`, hlavně ADR-25, ADR-29, ADR-38, ADR-51, ADR-63, ADR-68, ADR-141, ADR-143 a ADR-144 |
| Podklady | `docs/bezpecnost/threat-model.md`, `docs/architektura/registr-modulu.md` |
| Kontrakt | změny míří do `docs/api/crm-openapi-v1.22.yaml`, výchozí stav je v1.21 |
| Datum | 2026-12-12 |
| Stav | návrh k revizi vlastníkem |

Zadání popisuje, co a kde se má změnit. Kód, migrace ani manifesty se podle CLAUDE.md nepíšou, dokud vlastník nenapíše „kóduj“. Odhady jsou v člověkodnech (MD) a jsou to odhady.

## 0. Společná pravidla zadání

### 0.1 Značky v textu

- **[OVĚŘIT]** údaj o externím API, který je potřeba před implementací ověřit v aktuální dokumentaci výrobce. Nepíše se podle něj kód, dokud není ověřený.
- **[POTVRDIT]** předpoklad, který vlastník zatím nerozhodl. Zadání uvádí navrženou výchozí hodnotu.
- **[ADR]** bod, který podle pravidla v CLAUDE.md vyžaduje nový ADR, protože mění nebo doplňuje schválené rozhodnutí.

### 0.2 Kontrakt v1.22

Všechny čtyři úkoly mění jeden nový soubor `docs/api/crm-openapi-v1.22.yaml`. v1.21 zůstává jako historický. Soubor projde `openapi-spec-validator`, nulovatelnost se píše jako `type: [string, 'null']`, nikdy `nullable`. `info.description` dostane řádek „Verze 1.22“ s odkazy na ADR-141, ADR-143 a ADR-144. `apps/api/src/platform/config.ts:45` má výchozí cestu na v1.21, změní se na v1.22 spolu s testy kontraktu (`apps/api/test/contract.test.ts`).

### 0.3 Katalog událostí

Nové události se přidají do `docs/events/README.md` jako katalog verze 0.8 se záznamem v changelogu a schématem v `docs/events/schemas/`. Producent zatím není nasazený, takže stav katalogu zůstává návrh (ADR-75).

### 0.4 Nesoulady zjištěné při přípravě zadání

Tyto body vycházejí přímo z kódu a ADR a zadání s nimi počítá:

| # | Nesoulad | Doklad | Kde se řeší |
|---|---|---|---|
| N-a | Kontrakt má u inbound operací server `https://inbound.example.cz/api`, takže cesta by byla `/api/v1/inbound/...`. ADR-141 určuje host inbound jen s cestou `/v1/inbound`. | `docs/api/crm-openapi-v1.21.yaml:5303-5305` a obdobně u dalších čtyř operací | C1, kontrakt v1.22 |
| N-b | Společná obsluha požadavku vždy ověřuje token a pro operace se `security: []` nemá větev. Příznak `inbound` se počítá, ale nikde nepoužívá. | `apps/api/src/app.ts:144-148`, `apps/api/src/platform/contract.ts:16`, `:177` | C1 |
| N-c | Tabulka `platform.inbox` je inbox odběratelů outboxu s klíčem `(handler, event_id)`, ne inbox příchozích webhooků. | `apps/api/migrations/platform/0001_init.sql:24-33` | C1 zavádí samostatnou tabulku |
| N-d | Deduplikace hledá shody jen podle událostí `account.created`, `contact.created` a `lead.created`. ADR-143 zakazuje události jednotlivých záznamů z importu, takže by import do fronty deduplikace nic neposlal. | `apps/api/src/modules/dedupe/index.ts:105-123` | C6 |
| N-e | Obchod lze založit jen v otevřené fázi bez bran (ADR-72). Otevřené obchody ze zdroje v pozdějších fázích tak nejde založit v odpovídající fázi. | `apps/api/src/modules/deals/deals.ts:200-203` | C6, [ADR] |
| N-f | Plánovač spouští celou úlohu v jedné transakci s transakčním zámkem. Dlouhý běh importu po stránkách s průběžným potvrzováním v něm nejde. | `apps/api/src/platform/scheduler.ts:57-75` | C6 |
| N-g | Definice podprocesu je jedna na typ (`type ... UNIQUE`) a druhá vrací 409. ADR-144 předpokládá v jednom prostředí definici právní kontroly bez podpisu pro skutečné obchody a fázi podpisu pro testovací obchody. | `apps/api/migrations/processes/0001_processes.sql:7`, `apps/api/src/modules/processes/definitions.ts:132` | C8, [ADR] |
| N-h | Úložiště nemá zápis binárního objektu ze serveru se SHA-256, jen předpodepsané URL pro prohlížeč a malé texty. | `apps/api/src/platform/storage.ts:7-19` | C6 a C7, jen při volbě příloh |
| N-i | Obchod připouští jen měny CZK a EUR a telefon kontaktu jen ve tvaru E.164. | `apps/api/migrations/deals/0001_pipelines_deals.sql:37`, `apps/api/migrations/core/0002_contacts.sql:8` | C6 a C7, mapování |

### 0.5 Pořadí a závislosti

1. C1 nemá externí blokaci a jde hned (backlog sekce 4). C3 (DocuSign) a C2 (M365) na něm stojí.
2. C8 lze souběžně s C1. Část konfigurace prostředí DocuSign sdílí s C1 (klíč HMAC pro Connect).
3. C6 potřebuje B14 (tabulka klíčů konektorů u aktivit podle ADR-140) a dvě úpravy platformy od Dev A (zápis záznamů bez událostí a běh dlouhé úlohy, kapitola C6.3). Ostrý běh do produkce potřebuje B3 (kill switch podle ADR-137), aby šlo import zastavit bez nasazení.
4. C7 stojí na rámci z C6. Položky obchodu (OpportunityLineItem) potřebují C4 (adaptér ERP).

### 0.6 Společný externí předpoklad: egress podle jména

NetworkPolicy neumí povolit cíl podle jména domény (threat model T35). C6, C7 i C8 potřebují odchozí HTTPS k veřejným službám (HubSpot, Salesforce, DocuSign). ADR-29 vyžaduje egress allowlist. Provoz musí zvolit řešení s allowlistem podle FQDN (egress gateway, proxy nebo CNI s FQDN politikou). Zadání proto uvádí jen seznam cílů a v `deploy/base/networkpolicy.yaml` počítá s jedním pravidlem egress ke zvolenému řešení. Volba řešení není v žádném ADR [ADR].

Seznam cílů egress pro allowlist (doplněno s G2): `api.hubapi.com` (C6), přihlašovací hostitel a My Domain organizace Salesforce (C7), hostitel OAuth a REST API DocuSign (C8) a `www.cnb.cz` pro kurzovní lístek ČNB (konektor fx, ADR-177, `docs/provoz/kurzy.md`).

---

## C1. Host inbound, ověřovače podpisů, inbox příchozích událostí

### C1.1 Cíl a ADR

Bezpečná vstupní cesta pro příchozí webhooky podle ADR-141, která implementuje ADR-25 (tenký webhook: ověřit, uložit, 202, data dočíst přes API) a ADR-29 (samostatný host inbound). Řeší nálezy O1 a O2 a hrozby T16, T17 a T35 z threat modelu.

Povinné vlastnosti podle ADR-141:

- Ingress má samostatný host inbound jen s cestou `/v1/inbound`. Host crm cesty `/v1/inbound` nepropouští.
- Operace se `security: []` nevyžadují token. Každá musí mít ověřovač podpisu podle zdroje (HMAC DocuSign, clientState a validationToken Graph, podpis e-shopu a telefonie), jinak se aplikace nespustí.
- Ověřovač pracuje se surovým tělem požadavku.
- Ověřená událost se uloží do inboxu příchozích událostí s otiskem těla pro rozpoznání duplicity a odpověď je 202.
- Neověřené požadavky se počítají v metrice a neukládají.

### C1.2 Současný stav

| Oblast | Stav | Doklad |
|---|---|---|
| Ingress | Jen host crm. Cesta `/v1` s `pathType: Prefix` vede na API, takže by propustila i `/v1/inbound`. | `deploy/base/ingress.yaml:15-26`, cesta `:21-24` |
| Overlay | Patch mění jen host a TLS prvního pravidla. | `deploy/overlays/prod/kustomization.yaml:40-47`, dev a staging `kustomization.yaml:44`, `:47` |
| Obsluha požadavku | Vždy volá `authenticate` a `authorize`, idempotenci a `users.touch`. Pro inbound nemá větev. | `apps/api/src/app.ts:144-148`, `:217-228` |
| Kontrakt v kódu | `Operation.inbound` se počítá, ale `app.ts` ho nepoužívá. Kontrola pravidel u inbound operace zakazuje jen `x-required-permissions`. | `apps/api/src/platform/contract.ts:16`, `:94-98`, `:177` |
| Tělo požadavku | Globální limit 1 MiB. Fastify parsuje JSON výchozím parserem, surové tělo se nikde nezachytává. | `apps/api/src/app.ts:70` |
| Trasy | Registrují se jen operace implementované modulem. Pět inbound operací nemá implementaci a vrací 404. | `apps/api/src/app.ts:109-133`, `:104-107`, registr modulů N9 |
| Inbox | `platform.inbox` slouží odběratelům outboxu, `last_error` dnes ukládá text výjimky. | `apps/api/migrations/platform/0001_init.sql:24-33`, `apps/api/src/platform/events.ts:187` |
| Metriky | Zapisují se jen po úspěšném návratu obsluhy. | `apps/api/src/app.ts:124-126`, `apps/api/src/platform/metrics.ts:13` |
| Síť | Ingress controller smí na port 8080 API, to pro inbound stačí. | `deploy/base/networkpolicy.yaml:20-25` |
| Tajemství | Jen databáze a úložiště. Deployment bere proměnné z ConfigMap a Secret `crm-api`. | `deploy/base/externalsecret.yaml:14-26`, `deploy/base/deployment.yaml:45-49` |
| Kontrakt | Pět inbound operací. Graph operace nemají odpověď 401. E-shop a telefonie nemají v kontraktu určený algoritmus podpisu. | `docs/api/crm-openapi-v1.21.yaml:5298-5481` |

### C1.3 Nové moduly a změny po souborech

**Nový modul `inbound`** v `apps/api/src/modules/inbound/index.ts`, kategorie `platform` (ADR-38), vlastní schéma `inbound`, migrace v `apps/api/migrations/inbound`. Modul registruje ověřovače pro všech pět inbound operací kontraktu, úlohu úklidu a ukazatele. `personalData: false`, protože ukládá jen vyjmenovaná pole bez osobních údajů (viz výtah níže). Test to hlídá.

**`apps/api/src/platform/inbound.ts` (nový)**

- Typ ověřovače: dostane id operace, surové tělo jako bajty, hlavičky, parametry dotazu a aktuální čas. Vrátí přijato, nebo odmítnuto s kódem důvodu (`missing_signature`, `bad_signature`, `stale_timestamp`, `source_disabled`, `bad_client_state`, `wrong_host`, `too_large`). Kód důvodu je jediné, co jde do metriky a logu.
- Typ výtahu (extractor) podle zdroje: z ověřeného a naparsovaného těla vybere jen pole z povoleného seznamu.
- Funkce kontroly pokrytí: pro každou operaci kontraktu s `inbound: true` musí existovat právě jeden ověřovač, ověřovač nesmí být registrován k operaci, která inbound není, a inbound operace nesmí být v `operations` žádného modulu. Porušení vrátí seznam chyb, které zastaví start.
- Porovnání podpisů a clientState v konstantním čase.

**`apps/api/src/platform/modules.ts`**

- `ModuleDefinition` (`:68-84`) dostane nepovinné pole s ověřovači a výtahy podle `operationId`.
- `checkRegistry` (`:86-116`) ohlásí operaci s ověřovačem ve dvou modulech.

**`apps/api/src/app.ts`**

- Po sestavení mapy obsluh (`:109-116`) zavolat kontrolu pokrytí z `platform/inbound.ts`. Chyba zastaví start stejně jako `checkRegistry` (`:53-54`).
- Inbound operace se registrují v samostatném zapouzdřeném kontextu Fastify s vlastním parserem pro `application/json` a `text/plain`, který vrátí tělo jako bajty a JSON neparsuje. Limit těla podle konfigurace zdroje, ne globálních 1 MiB.
- Nová obsluha inbound vedle `handle` (`:137-229`). Nevolá `authenticate`, `authorize`, `users.touch` ani idempotenci. Pořadí kroků:
  1. Kontrola hostu: inbound operace jen s hlavičkou Host rovnou nakonfigurovanému hostu inbound, jinak 404 jako neexistující trasa. Ostatní operace na hostu inbound také 404. Tím API samo plní pravidlo „host crm cesty /v1/inbound nepropouští“ a nezávisí jen na ingressu.
  2. U Graph operací s parametrem `validationToken` a bez těla odpověď 200 `text/plain` s hodnotou tokenu, s `X-Content-Type-Options: nosniff`, s omezenou délkou a bez uložení. Limit délky [OVĚŘIT] v dokumentaci Graph, do ověření navržen 1024 znaků [POTVRDIT].
  3. Ověření podpisu nad surovými bajty. Při odmítnutí 401 s problem+json (klíč `api.inbound.*`), započtení do metriky, nic se neukládá, tělo se neloguje.
  4. Teprve potom JSON parse a validace těla a hlaviček proti schématu kontraktu (`contract.validateBody`, `validateParams`). Neplatné tělo s platným podpisem je 422 a započte se.
  5. Výtah povolených polí, otisk SHA-256 surového těla, uložení řádku a zápis události `inbound.event_received` do outboxu v jedné transakci.
  6. Odpověď 202 `InboundAck`. Duplicita podle otisku těla nebo podle `X-Event-Id` vrátí 202 s `duplicate: true` a `event_id` existujícího řádku.
- Metrika se zapíše u každé odpovědi inbound včetně odmítnutí.

**`apps/api/src/platform/contract.ts`**

- `checkPermissionRules` (`:94-98`): inbound operace nesmí mít ani `x-required-permissions-any`, `x-conditional-permissions`, `x-scope-exception` a nesmí být v `x-authenticated-only`. Dnes se kontroluje jen `x-required-permissions`.

**`apps/api/src/platform/config.ts`**

- Nová skupina `inbound` v `Config` (`:3-19`) a v `loadConfig` (`:36-62`): host inbound (povinný), seznam zapnutých zdrojů, limit těla, klíče podle zdroje (DocuSign seznam klíčů HMAC pro rotaci, Graph aktuální a předchozí clientState, e-shop a telefonie sdílené tajemství).
- Zapnutý zdroj bez tajemství zastaví start. Vypnutý zdroj má ověřovač, který vše odmítne s důvodem `source_disabled`. Zdroj se zapíná až s konektorem, který jeho události zpracuje (viz kontrola níže).

**Kontrola zapnutých zdrojů**

- Start ověří, že pro každý zapnutý zdroj existuje modul, který odebírá `inbound.event_received` a deklaruje daný zdroj. V C1 tedy v žádném prostředí není zapnutý žádný zdroj. DocuSign se zapne s C3, Graph s C2.

**Ověřovače podle zdroje**

| Operace | Ověření | Rozpoznání duplicity | Poznámka |
|---|---|---|---|
| `receiveDocusignConnect` | HMAC-SHA256 surového těla klíčem Connect, Base64, porovnání s `X-DocuSign-Signature-1`. Při více klíčích kterýkoli platný. | otisk těla | Číslování dalších hlaviček podpisu při rotaci klíčů a kódování [OVĚŘIT]. Connect se nastaví bez dokumentů v těle, aby tělo zůstalo malé a bez obsahu smluv [OVĚŘIT název volby]. |
| `receiveGraphNotifications` | `validationToken` podle kroku 2. Jinak clientState každé položky proti aktuální nebo předchozí hodnotě. Platné položky se uloží jedním řádkem, neplatné se zahodí, zapíšou do auditu s aktérem `integration` a započtou. Odpověď 202. | otisk těla | Návrh: jedna hodnota clientState na prostředí ze správce klíčů s rotací přes obnovu odběrů [POTVRDIT]. Threat model T17 doporučuje ukládat clientState šifrovaně podle ADR-30. Neznámý `subscriptionId` pozná až konektor M365 (C2) při zpracování, protože odběry patří jemu. |
| `receiveGraphLifecycle` | stejně jako notifikace | otisk těla | `lifecycleEvent` se uloží ve výtahu. |
| `receiveEshopWebhook` | Podpis podle kontraktu v1.22 (viz C1.5), `X-Timestamp` v okně politiky `inbound_timestamp_tolerance_seconds`. | `X-Event-Id` v rámci zdroje | Skutečný mechanismus podpisu Shoptetu [OVĚŘIT]. Pokud se liší, řeší ho F2 novou verzí kontraktu a vlastním ověřovačem. V F1 je zdroj vypnutý. |
| `receiveTelephonyWebhook` | stejně jako e-shop | `X-Event-Id` | F3, výrobce PBX není určen. V F1 vypnutý. Tělo má `additionalProperties: true`, výtah a výmaz musí určit F3. |

**Výtah povolených polí (bez osobních údajů, ADR-142)**

- DocuSign: `event`, `generatedDateTime`, `data.accountId`, `data.envelopeId`.
- Graph: `subscriptionId`, `changeType`, `resource`, `resourceData.id`, `tenantId`, `subscriptionExpirationDateTime`, `lifecycleEvent`. clientState se nikdy neukládá. `resource` obsahuje identifikátor uživatele a zprávy v Entra ID, posouzení podle ADR-142 [POTVRDIT].
- E-shop: `eshopId`, `event`, `eventCreated`, `X-Event-Id`.
- Telefonie: v F1 nic, zdroj je vypnutý.

**Další soubory**

- `apps/api/src/modules/index.ts:37-54`: zaregistrovat modul `inbound`.
- `apps/api/src/platform/metrics.ts`: čítač `crm_inbound_requests_total` se štítky operace, výsledku (`accepted`, `duplicate`, `rejected`) a kódu důvodu. Ukazatel nezpracovaných řádků starších než stanovená doba přes `gauges` modulu.
- `apps/api/src/platform/events.ts:187`: nic se nemění v C1. Úprava `last_error` na kód chyby je B6 (ADR-142) a C1 na ni spoléhá.
- `i18n/messages/cs-CZ.json`: klíče `api.inbound.*` pro odpovědi 401, 404, 413 a 422 (ADR-110).
- `docs/events/schemas/inbound.event_received.v1.json` a řádek v `docs/events/README.md` (C1.6).

### C1.4 Migrace

Modul `inbound`, soubor `0001_inbound_events.sql`, jen aditivní:

- Schéma `inbound` a tabulka příchozích událostí: id (uuid), zdroj, id operace, čas přijetí, otisk SHA-256 surového těla, nepovinné id události odesílatele, výtah jako jsonb, čas zpracování a kód výsledku zpracování (bez textu výjimky, ADR-142).
- Jedinečnost dvojice zdroj a otisk těla a jedinečnost dvojice zdroj a id události odesílatele, kde id není prázdné.
- Index pro úklid podle času zpracování.
- Úklid zpracovaných řádků po 30 dnech úlohou modulu podle ADR-61. Řádek, jehož událost čeká v dead letter, se nemaže (obdoba ADR-135).

### C1.5 Změny kontraktu v1.22

Operace:

- `receiveDocusignConnect`, `receiveGraphNotifications`, `receiveGraphLifecycle`, `receiveEshopWebhook`, `receiveTelephonyWebhook`:
  - `servers` na `https://inbound.example.cz` bez `/api` (N-a).
  - Popis: podpis se ověřuje nad surovými bajty před parsováním, operace je dostupná jen na hostu inbound a na jiném hostu vrací 404.
  - Nové odpovědi 404 a 413. U DocuSign, e-shopu a telefonie zůstává 401. U Graph se 401 nepřidává, protože neplatné položky se zahodí a dávka dostane 202 podle popisu v kontraktu. Jak Graph naloží s odpovědí jinou než 2xx [OVĚŘIT].
  - Graph: `requestBody` i pro `text/plain` u ověřovacího požadavku, pokud ho Graph tak posílá [OVĚŘIT].
- `receiveEshopWebhook` a `receiveTelephonyWebhook`: popis algoritmu podpisu. Návrh HMAC-SHA256 nad hodnotou `X-Timestamp`, tečkou a surovým tělem, hexadecimálně v `X-Signature` [POTVRDIT].

Schémata:

- `InboundAck` beze změny.
- `PolicySet`: nová politika `inbound_timestamp_tolerance_seconds`, `x-default` 300 [POTVRDIT], `x-policy-evaluation` s režimem aktuální hodnoty.

Oprávnění: žádná nová. `x-permission-rules` beze změny.

### C1.6 Nové události

| Událost | Verze | Producent | Agregát | Data | Příjemci |
|---|---|---|---|---|---|
| `inbound.event_received` | 1 | modul `inbound` | `inbound_event` | id řádku inboxu, zdroj, id operace | konektor DocuSign (C3), konektor M365 (C2) |

Událost nese jen identifikátory. Zpracování tak využije existující outbox s leasem, opakováním, dead letter a replay (ADR-36, ADR-135) a nevzniká druhý mechanismus doručení. Volba je návrh tohoto zadání [POTVRDIT].

### C1.7 Nasazení

- **Ingress:** nový soubor `deploy/base/ingress-inbound.yaml` s Ingress `crm-inbound`, `ingressClassName: nginx`, host `inbound.example.invalid`, TLS `crm-inbound-tls`, jediná cesta `/v1/inbound` typu Prefix na službu `crm-api` port `http`. Anotace `nginx.ingress.kubernetes.io/enable-access-log: "false"` jako u hostu crm (dotaz `validationToken` by šel do logu) a limit těla `nginx.ingress.kubernetes.io/proxy-body-size` [OVĚŘIT pro verzi controlleru]. Přidat do `deploy/base/kustomization.yaml:8-20`.
- **Overlay dev, staging, prod:** patch hostu a TLS pro `crm-inbound`, `INBOUND_HOST` a `INBOUND_SOURCES` v ConfigMap `crm-api`. V C1 je `INBOUND_SOURCES` prázdné.
- **Host crm:** cesta `/v1` zůstává. Inbound operace na hostu crm odmítne API (C1.3, krok 1). Vynucení i na úrovni ingressu by vyžadovalo snippet anotace, které bývají v ingress-nginx vypnuté [OVĚŘIT]. Pokud vlastník chce oddělit i limity a výpadky (T35), řešením je samostatný ingress controller nebo třída pro inbound [POTVRDIT provoz].
- **NetworkPolicy:** beze změny, ingress controller už smí na port 8080 (`deploy/base/networkpolicy.yaml:20-25`). Při samostatném controlleru v jiném namespace přibude pravidlo ingress. Egress C1 nepotřebuje.
- **ExternalSecrets:** nový klíč ve správci `crm/inbound` s vlastnostmi podle zdroje. Do `crm-api` přibudou položky jen pro zdroje zapnuté v daném overlay, protože chování External Secrets při chybějící vlastnosti ve vzdáleném klíči je potřeba ověřit [OVĚŘIT]. V C1 nepřibude žádná.
- **CI:** kontrola renderu každého overlay ověří, že `crm-inbound` má jen cestu `/v1/inbound` a že žádný jiný Ingress nemá host inbound. Rozšíří se stávající kontrola v `deploy/` nebo vznikne nový skript s testem.
- **Mimo repozitář:** DNS a certifikát hostu inbound pro každé prostředí.

### C1.8 Testy

Integrační testy (Vitest, Postgres 16) a testy architektury:

- Start selže, když inbound operace kontraktu nemá ověřovač, když ověřovač patří operaci, která inbound není, a když modul implementuje inbound operaci přes `operations`.
- Start selže, když je zdroj zapnutý bez tajemství nebo bez modulu, který jeho události odebírá.
- Kontrakt: inbound operace s `x-required-permissions-any` nebo v `x-authenticated-only` zastaví načtení kontraktu.
- DocuSign: platný HMAC 202 a právě jeden řádek a jedna událost v outboxu. Chybějící nebo neplatný podpis 401, nic uloženo, metrika +1. Stejný JSON s jinými mezerami a původním podpisem 401, což dokazuje práci se surovým tělem. Druhý klíč při rotaci projde.
- Opakované doručení stejného těla 202 s `duplicate: true` a stejným `event_id`, v tabulce jeden řádek.
- Graph: `validationToken` vrátí 200 `text/plain` s přesnou hodnotou a `nosniff`, nic se neuloží. Token nad limit se odmítne. Dávka s platnou a neplatnou položkou uloží jen platnou, neplatnou zapíše do auditu a vrátí 202.
- E-shop: prošlý `X-Timestamp` 401, opakované `X-Event-Id` 202 s `duplicate: true`.
- Host: inbound operace s hostem crm 404, běžná operace s hostem inbound 404.
- Požadavek bez `Authorization` projde. Hlavička `Authorization` se u inbound ignoruje.
- Tělo nad limit 413.
- Uložený výtah obsahuje jen pole z povoleného seznamu (ADR-142). Log odmítnutí neobsahuje tělo ani hodnotu podpisu.
- Úklid smaže zpracované řádky starší 30 dní a nesmaže řádek s událostí v dead letter.

### C1.9 Kritéria přijetí

- Všech pět inbound operací má trasu, ověřovač a odpovídá podle kontraktu v1.22. Bez ověřovače aplikace nenaběhne.
- Žádná inbound cesta nevyžaduje token a žádná není obsloužena na hostu crm.
- Neověřený požadavek se neuloží a je v metrice `crm_inbound_requests_total` s kódem důvodu.
- Ověřená událost je v inboxu s otiskem těla a v outboxu jako `inbound.event_received`.
- Render všech overlay obsahuje `crm-inbound` jen s cestou `/v1/inbound`.
- Testy z bodu 1 doporučených testů threat modelu (O1, O2, T16, T17) procházejí.

### C1.10 Rizika

- Jedna hodnota clientState na prostředí zjednodušuje rotaci, ale znamená, že únik hodnoty platí pro všechny odběry do rotace. Alternativa po odběru přesouvá ověření do konektoru M365 [POTVRDIT].
- Ochrana hostu crm stojí na kontrole v API. Chyba v ní by otevřela inbound přes host crm. Kryje ji test i kontrola manifestů.
- Algoritmus podpisu e-shopu je zatím vlastní návrh. Shoptet může podepisovat jinak a F2 pak změní kontrakt.
- Pokud DocuSign na 401 nereaguje opakováním doručení, ztratí se událost při chybné rotaci klíče [OVĚŘIT chování Connect]. Konektor C3 proto musí stav obálky dočítat přes API (ADR-51) i bez notifikace.
- Odpověď Graph musí přijít rychle, jinak Graph doručení opakuje nebo odběr omezí [OVĚŘIT lhůty]. Obsluha proto nic nezpracovává synchronně.

### C1.11 Externí předpoklady

- DNS záznam a certifikát hostu inbound v každém prostředí.
- Klíč HMAC pro Connect z vývojového účtu DocuSign (potřebuje až C3).
- Graph odběry a clientState až s C2 (admin consent v Entra ID podle ADR-57).

### C1.12 Odhad

5 až 8 MD (Dev B, revize Dev A pro `app.ts`). Backlog uvádí 4 až 6 MD. Rozdíl dělá kontrola pokrytí při startu, kontrola hostu, kontrakt v1.22 a kontrola manifestů v CI, které backlog výslovně nezmiňuje.

---

## C6. Modul import, zkušební a ostrý běh, adaptér HubSpot

### C6.1 Cíl a ADR

Převod dat z HubSpotu a z dalších CRM do CRM podle ADR-143 (stav navrženo), s kategorií konektor podle ADR-38 a deduplikací podle ADR-68. Požadavky ADR-143, které zadání plní:

- Modul `import` kategorie `connector` s adaptérem na zdroj. Adaptér HubSpot čte přes API s tokenem privátní aplikace jen pro čtení.
- Převádějí se firmy, kontakty, leady, obchody a aktivity, přílohy podle rozhodnutí u konkrétního zdroje.
- Každý převedený záznam nese původní systém a původní id, opakovaný běh nic nezdvojí.
- Shody se stávajícími záznamy jdou do fronty deduplikace.
- Zkušební režim bez zápisu s přehledem chyb a mapování. Ostrý běh spouští držitel `crm:settings:admin` a audituje se bez osobních údajů.
- Jedna událost o dokončení běhu, žádné události jednotlivých záznamů.
- Fáze stavů a pipeline zdroje se mapují tabulkou mapování, nemapovaná fáze běh zastaví.

### C6.2 Výchozí rozsah importu [POTVRDIT]

Vlastník rozsah zatím neupřesnil. Rozsah je proto parametr běhu `scope` s touto navrženou výchozí hodnotou:

| Část | Výchozí hodnota | Parametr |
|---|---|---|
| Kmenová data | firmy, kontakty a leady, bez archivovaných záznamů zdroje | `objects`, `include_archived: false` |
| Obchody | jen otevřené | `deals: open`, alternativa `open_and_closed_since` s datem |
| Aktivity | jen v období od zvoleného data | `activities_since`, povinné, pokud jsou aktivity v `objects`. Výchozí délka období není rozhodnutá [POTVRDIT]. |
| Přílohy | vypnuto | `attachments: false` |

Dál k potvrzení:

- Opakovaný běh nepřepisuje už převedené záznamy, jen je započte jako přeskočené. Změny ve zdroji po prvním převodu se nepromítají [POTVRDIT].
- Ostrý běh vyžaduje dokončený zkušební běh se stejným rozsahem a stejnou verzí mapování [POTVRDIT]. ADR-143 to nežádá, zadání to doporučuje, aby ostrý běh nepřinesl nečekané chyby.
- Zkušební běh nepublikuje událost o dokončení, jen ostrý [POTVRDIT].

### C6.3 Současný stav

| Oblast | Stav | Doklad |
|---|---|---|
| Kategorie konektor | Žádný modul ji nemá. | `docs/architektura/registr-modulu.md`, kapitola 2 |
| Zápis záznamů | `insertAccount` a `insertContact` publikují `account.created` a `contact.created` a vyžadují `RequestContext`. `insertDeal` vyžaduje `RequestContext`, kontroluje rozsah dat a zakazuje fázi s branou. Lead a aktivita nemají exportovanou funkci zápisu. | `apps/api/src/modules/core/accounts.ts:52`, `:75-76`, `apps/api/src/modules/core/contacts.ts:77`, `apps/api/src/modules/deals/deals.ts:191-203` |
| Deduplikace | Shody hledá jen odběratel `dedupe.detect` po událostech `*.created`. | `apps/api/src/modules/dedupe/index.ts:105-123` |
| Původ záznamu | Firmy, kontakty, leady ani obchody původní systém a id nemají. Aktivity mají `source_system` a `external_id` s pevným výčtem bez importu. Lead má zdroj `import`. | `apps/api/migrations/activities/0001_activities.sql:15-19`, `apps/api/migrations/leads/0001_leads.sql:11` |
| Omezení dat | Měna obchodu CZK nebo EUR, obchod musí mít firmu, telefon kontaktu E.164, příjmení kontaktu povinné, IČO jedinečné mezi aktivními firmami, kvalifikovaný lead musí mít vlastníka, diskvalifikovaný důvod. | `apps/api/migrations/deals/0001_pipelines_deals.sql:33-37`, `apps/api/migrations/core/0002_contacts.sql:6-8`, `apps/api/migrations/core/0001_accounts.sql:20`, `apps/api/migrations/leads/0001_leads.sql:26-27` |
| Dlouhé úlohy | Plánovač běží v jedné transakci na úlohu. | `apps/api/src/platform/scheduler.ts:57-75` |
| Ukončení podu | Řízené ukončení zná jen API, relay a plánovač. | `apps/api/src/main.ts:51-64` |
| Kvóty | Redis a kvóty nejsou (threat model O10). | `apps/api/src/app.ts:56-71` |
| Úložiště | Bez zápisu binárního objektu ze serveru. | `apps/api/src/platform/storage.ts:7-19` |
| Historie obchodu | Výčet `cause` nemá hodnotu pro import. | `docs/api/crm-openapi-v1.21.yaml:716-719` |

### C6.4 Nové moduly a změny po souborech

**Nový modul `import`** v `apps/api/src/modules/import/`:

- Registr: `category: 'connector'`, `dependsOn` platform, settings, org, core, leads, deals, activities, dedupe a attachments jen při zapnutých přílohách. `personalData: true` a fáze výmazu před vlastníkem subjektu, návrh 2 (viz výmaz níže).
- `index.ts`: definice modulu, operace z C6.6, úloha úklidu.
- `runs.ts`: životní cyklus běhu (čeká, běží, dokončen, zastaven, selhal, zrušen), lease, průběžný stav po objektech a kurzor zdroje, souhrn počtů.
- `mapping.ts`: validace a verze tabulky mapování.
- `pipeline.ts`: pořadí převodu firmy, kontakty, leady, obchody, položky, aktivity, přílohy. Vazby mezi objekty se překládají přes původní id.
- `adapters/types.ts`: rozhraní adaptéru (katalog zdroje, stránkované čtení objektu, kontrola limitů, stažení přílohy).
- `adapters/hubspot.ts`: adaptér HubSpot (C6.5).
- `adapters/csv.ts` není součástí C6, patří do C9.

**Zápis do doménových modulů bez událostí (Dev A)**

ADR-139 dovoluje modulu zapisovat jen do vlastního schématu, proto import nezapisuje do cizích tabulek. Moduly `core`, `leads`, `deals` a `activities` dostanou exportovanou funkci zápisu z importu:

- Používá stejnou validaci jako operace API, aby převedený záznam splnil stejná pravidla.
- Nepotřebuje `RequestContext`, jen transakci, čtení politik, aktéra a id korelace běhu.
- Nepublikuje událost záznamu (ADR-143).
- Zapíše původní systém, objekt a id.
- U obchodu zapíše záznam historie s novou příčinou `import` a pravděpodobnost a kategorii forecastu z cílové fáze (ADR-40).
- U obchodu platí pravidlo bran podle rozhodnutí v C6.10, riziko R1.

**Deduplikace (Dev A)**

- Logika z odběratele `dedupe.detect` (`apps/api/src/modules/dedupe/index.ts:105-123`) se vyčlení do exportované funkce, kterou volá odběratel i import v téže transakci jako zápis záznamu. Kandidáti vzniknou stejně jako dnes, s příchozími údaji pro výmaz (ADR-83).
- U firmy se stejným IČO, jaké má existující aktivní firma, nejde novou firmu s IČO založit kvůli jedinečnému indexu. Návrh: firma vznikne bez IČO a IČO zůstane v příchozích údajích kandidáta, aby ho sloučení podle ADR-68 doplnilo [POTVRDIT]. `erp_id` import nikdy nezapisuje (ADR-24, ADR-55).

**Běh dlouhé úlohy (Dev A)**

- Plánovač pro import nestačí (N-f). Platforma dostane nový nepovinný hook registru pro pracovníky s vlastním cyklem: převzetí běhu přes lease s `SKIP LOCKED`, obnovování leasu, transakce po stránkách a řízené ukončení v `apps/api/src/main.ts:51-64`. Po pádu podu převezme běh jiný pod a pokračuje od uloženého kurzoru.
- Ostrý běh smí běžet nejvýš jeden v celé aplikaci. Hlídá to jedinečný index nad stavem běží.

**Zkušební běh**

- Návrh: zkušební běh dělá stejné zápisy jako ostrý, ale každou stránku na konci transakce vrátí zpět. Validace se tak nemůže rozejít s ostrým během [POTVRDIT]. Zůstanou jen počty, problémy a stav běhu.
- Do problémů se zapisuje typ objektu, původní id, pole a klíč chyby, nikdy hodnota pole.

**Vlastníci**

- Vlastník zdroje se mapuje na uživatele CRM tabulkou mapování. Cílový uživatel musí být známý a aktivní (ADR-138), takže pilotní uživatelé se musí aspoň jednou přihlásit před ostrým během.
- Nemapovaný vlastník je ve zkušebním běhu problém a ostrý běh zastaví, pokud běh nemá parametr výchozího vlastníka [POTVRDIT].

**Mapování objektů HubSpot na CRM**

| Zdroj | CRM | Pravidla |
|---|---|---|
| company | firma | název 1 až 200 znaků, IČO z vlastnosti určené v mapování, protože HubSpot IČO standardně nemá [POTVRDIT název vlastnosti]. IČO mimo tvar osmi číslic se vynechá s problémem. |
| contact | kontakt | příjmení povinné, bez příjmení problém a záznam se nepřevede [POTVRDIT]. Telefon na E.164 s výchozí předvolbou z parametru běhu [POTVRDIT], neplatný se vynechá s problémem. Firma podle asociace. |
| lead | lead | Jen pokud zdroj používá objekt leadů HubSpotu [OVĚŘIT dostupnost a API]. `source` je `import`. Stav podle mapování stavů, diskvalifikace vyžaduje mapování důvodu (ADR-47). `first_response_due_at` počítá ADR-105 od okamžiku vytvoření, u převodu je to čas importu, což vytvoří lhůty u starých leadů [POTVRDIT]. |
| deal | obchod | pipeline a fáze podle mapování. Bez asociované firmy problém a nepřevede se [POTVRDIT]. Měna jen CZK nebo EUR, jiná je problém. Částka, očekávané datum uzavření, hlavní kontakt podle asociace. Uzavřené jen při rozšířeném rozsahu: výhra se skutečnou částkou rovnou částce a datem uzavření (ADR-46, ADR-91), prohra s mapovaným důvodem (ADR-47). |
| call, email, meeting, note | aktivita | druh podle mapování, předmět do 300 znaků, úryvek do 1000 znaků. Plné tělo e-mailu se neukládá (ADR-27). Aktér je mapovaný vlastník. |
| task | podle rozhodnutí | ADR-143 jmenuje aktivity, úkoly ne. Otevřené úkoly zdroje by převodem na aktivitu ztratily termín [POTVRDIT]. |

**Výmaz osobních údajů**

- Modul drží původní id převedených záznamů a odkazy z převedených leadů. Původní id je identifikátor osoby ve zdrojovém systému, kde údaje dál existují.
- Obsluha výmazu označí původ zahrnutých záznamů jako vymazaný a opakovaný běh takový záznam znovu nepřevede. Jinak by import po výmazu osobu obnovil ze zdroje. Zda smí původní id zůstat i po výmazu, patří do stanoviska právníka k ADR-59 [POTVRDIT].
- Záznamy pod zámkem výmazu import nemění, protože existující záznamy nepřepisuje. Nový záznam proti zamčenému řeší deduplikace (B9).

**Další soubory**

- `apps/api/src/modules/index.ts:37-54`: registrace modulu.
- `apps/api/src/platform/config.ts`: zapnuté zdroje importu a jejich nastavení bez tajemství. Tajemství jen z proměnných ze správce klíčů (ADR-30).
- `apps/api/src/platform/modules.ts`: hook pracovníků (viz výše).
- `apps/api/src/platform/storage.ts`: zápis objektu ze serveru se SHA-256 (ADR-129), jen při zapnutých přílohách.
- `i18n/messages/cs-CZ.json`: klíče `api.import.*` a klíče problémů běhu.
- Kill switch modulu podle ADR-137 až s B3.

### C6.5 Adaptér HubSpot

Co je jisté:

- Autentizace tokenem privátní aplikace v hlavičce `Authorization: Bearer`.
- API běží na `api.hubapi.com`.
- Objekty CRM se čtou přes CRM API v3 po stránkách s kurzorem `after`. Pipeline obchodů jsou v API pipeline a vlastníci v API vlastníků.

K ověření v dokumentaci HubSpotu [OVĚŘIT]:

- Přesné názvy scope jen pro čtení pro firmy, kontakty, obchody, vlastníky, aktivity, leady a soubory.
- Maximální velikost stránky, způsob načtení asociací (v3 nebo v4) a vlastností v jednom volání.
- Limity volání pro privátní aplikace podle tarifu účtu a hlavičky, které je hlásí. Chování při 429 a hlavička s dobou čekání.
- Filtrování aktivit podle data: seznamové API filtr nemá, vyhledávací API ho má, ale má vlastní nižší limity a strop počtu výsledků.
- Názvy vlastností aktivit (čas, předmět, tělo, délka hovoru).
- Dostupnost a API objektu leadů.
- Stažení souborů příloh a jejich hostitel.
- Zda účet s daty v EU používá jiného hostitele API.

Chování adaptéru:

- Omezení rychlosti v procesu podle zjištěných limitů a respektování odpovědi 429. Kvóty z CLAUDE.md nejsou (O10), adaptér se na ně nespoléhá.
- Kurzor stránky a id posledního zpracovaného objektu se ukládají do stavu běhu. Neobsahují osobní údaje.
- Původní systém je `hubspot` doplněný o id portálu, aby šlo rozlišit dva účty [POTVRDIT].

### C6.6 Migrace

Všechny jen aditivní:

- Modul `import`, schéma `import`: běhy (zdroj, režim, rozsah, verze mapování, stav, lease, kurzory, počty, kdo spustil, časy), problémy běhu (běh, závažnost, klíč, typ objektu, původní id, pole), mapování (zdroj, druh mapování, hodnota zdroje, cíl, verze), odkazy původu, které nejsou záznamem CRM (převedený lead na kontakt, firmu nebo obchod), s příznakem vymazáno.
- `core`: sloupce původního systému, objektu a id u firem a kontaktů s jedinečným částečným indexem, kde systém není prázdný.
- `leads`, `deals`: stejné sloupce a index.
- `activities`: původ přes tabulku klíčů konektorů z ADR-140 (B14). Kontrolní omezení `source_system` (`apps/api/migrations/activities/0001_activities.sql:15`) se rozšíří o hodnoty importu. Rozšíření CHECK znamená přidat nové omezení s NOT VALID a staré nechat, protože odebrání omezení `findDestructive` zakazuje (`apps/api/src/platform/migrate.ts:25-26`). Přesný postup sladit s přestavbou v B14.
- `deals`: historie obchodu přijme příčinu `import`.

### C6.7 Změny kontraktu v1.22

Operace, všechny s `x-required-permissions: [crm:settings:admin]` podle ADR-143:

| operationId | Metoda a cesta | Poznámka |
|---|---|---|
| `listImportSources` | GET `/v1/import/sources` | zapnuté zdroje a jejich připravenost bez tajemství |
| `getImportSourceCatalog` | GET `/v1/import/sources/{source}/catalog` | pipeline, fáze, stavy leadů, vlastníci a měny zdroje načtené živě pro mapování, nic se neukládá |
| `getImportMapping` | GET `/v1/import/sources/{source}/mapping` | ETag verze |
| `replaceImportMapping` | PUT `/v1/import/sources/{source}/mapping` | If-Match, nová verze, audit |
| `createImportRun` | POST `/v1/import/runs` | Idempotency-Key, 202. 409 při běžícím ostrém běhu, nekompletním mapování nebo chybějícím zkušebním běhu [POTVRDIT] |
| `listImportRuns` | GET `/v1/import/runs` | stránkování podle stávajících pravidel |
| `getImportRun` | GET `/v1/import/runs/{id}` | stav, průběh a počty po objektech |
| `listImportRunIssues` | GET `/v1/import/runs/{id}/issues` | jen klíče a původní id, bez hodnot |
| `cancelImportRun` | POST `/v1/import/runs/{id}/cancel` | If-Match. Zapsané stránky zůstávají, další běh pokračuje díky původnímu id. |

Schémata:

- Nová: `ImportSource`, `ImportSourceCatalog`, `ImportMapping`, `ImportMappingWrite`, `ImportRunCreate`, `ImportRunScope` (C6.2), `ImportRun`, `ImportRunCounts`, `ImportIssue`, `RecordOrigin`.
- `Account`, `Contact`, `Lead`, `Deal`, `Activity`: nové pole `origin` jen pro čtení, typ `[object, 'null']` se systémem, objektem a id.
- `Activity.source_system`: nové hodnoty pro importované aktivity, návrh `import_hubspot` a `import_csv` [POTVRDIT].
- `DealHistoryEntry.cause`: hodnota `import` (kotva pro výčet podle ADR-102).
- Validace `ImportMappingWrite`: cílová fáze existuje a není archivovaná. Mapování otevřené fáze zdroje na fázi s branou se odmítne s 422, dokud nerozhodne ADR podle rizika R1.

Oprávnění: žádné nové. `crm:settings:admin` je citlivé (`docs/api/crm-openapi-v1.21.yaml:145`).

### C6.8 Nové události

| Událost | Verze | Producent | Agregát | Data | Příjemci |
|---|---|---|---|---|---|
| `import.run_completed` | 1 | modul `import` | `import_run` | id běhu, zdroj, režim, výsledek (`completed`, `stopped`, `failed`, `cancelled`), počty po typech záznamů (vytvořeno, přeskočeno, kandidáti deduplikace, chyby) | v F1 žádný odběratel. Upozornění by vyžadovalo změnu ADR-122. |

Žádné `account.created`, `contact.created`, `lead.created`, `deal.created` ani `activity.created` z importu (ADR-143). Odběratelé těchto událostí se tím o převedených záznamech nedozví. Dnes to jsou `dedupe` (řeší vyčleněná funkce) a `leads` u `activity.created` (`apps/api/src/modules/leads/index.ts:150`). Dopad na `leads` je potřeba posoudit při implementaci.

### C6.9 Nasazení

- **Egress:** HTTPS na `api.hubapi.com` přes řešení podle 0.6. Hostitel souborů jen při zapnutých přílohách [OVĚŘIT].
- **NetworkPolicy:** pravidlo egress z `crm-api` ke zvolenému egress řešení (společné pro C6, C7, C8).
- **ExternalSecrets:** klíč `crm/import-hubspot` s vlastností tokenu, do `crm-api` jako proměnná prostředí. Jen v overlay, kde je zdroj zapnutý.
- **ConfigMap:** seznam zapnutých zdrojů importu.
- **Zdroje podu:** zpracování po stránkách bez načtení celého zdroje do paměti. Limity paměti z `deploy/base/deployment.yaml` ověřit zátěžovým testem.
- **Ingress:** beze změny.

### C6.10 Testy

S falešným serverem HubSpot podle ověřených tvarů odpovědí:

- Mapování: chybějící cílová fáze, archivovaná fáze a fáze s branou vrací 422. Nová verze mapování zvýší verzi a zapíše audit.
- Zkušební běh nezmění počet řádků v žádném doménovém schématu a vrátí počty a problémy bez hodnot polí.
- Ostrý běh založí záznamy s původem. Druhý stejný běh založí nula záznamů a vše započte jako přeskočené.
- Nemapovaná fáze zastaví ostrý běh před prvním zápisem. Fáze, která přibude ve zdroji během běhu, běh zastaví se stavem zastaven a zapsané stránky zůstanou.
- Outbox po ostrém běhu obsahuje jen `import.run_completed` a žádnou událost jednotlivého záznamu.
- Shoda s existujícím kontaktem a firmou vytvoří kandidáta deduplikace. Shoda IČO postupuje podle C6.4.
- Audit běhu a mapování neobsahuje jména, e-maily ani telefony z testovacích dat.
- Pád podu uprostřed běhu: jiná instance převezme lease a dokončí běh bez zdvojení.
- Odpověď 429 se respektuje a běh pokračuje.
- Výmaz převedeného kontaktu označí původ a další běh ho znovu nezaloží.
- Telefon bez předvolby, neplatný telefon, kontakt bez příjmení, obchod bez firmy, obchod v jiné měně.
- Tělo e-mailové aktivity se zkrátí na úryvek a plné tělo se nikde neuloží.
- Uživatel bez `crm:settings:admin` dostane 403 u všech operací importu.

### C6.11 Kritéria přijetí

- Zkušební i ostrý běh nad testovacím účtem HubSpot projde s rozsahem z C6.2 a souhrn počtů souhlasí se zdrojem.
- Opakovaný ostrý běh nic nezdvojí.
- Nemapovaná fáze běh zastaví.
- Shody jsou ve frontě deduplikace a lze je rozhodnout stávajícími operacemi.
- Za běh vznikne právě jedna událost a audit bez osobních údajů.
- Modul je v registru jako `connector` a projde architektonickými testy včetně testu importů podle ADR-139 (B5).

### C6.12 Rizika

- **R1, brány u otevřených obchodů [ADR].** Obchod vzniká jen v otevřené fázi bez bran (ADR-72, `apps/api/src/modules/deals/deals.ts:200-203`). Otevřené obchody ve zdroji bývají i v pozdních fázích. Bez nového ADR je jediná cesta mapovat je do fází bez bran a ztratit skutečnou fázi. Druhá cesta, založení ve fázi s branou s příčinou `import` a auditem, by měnila ADR-72. Zadání do rozhodnutí volí fail-closed variantu (mapování na fázi s branou se odmítne).
- **R2, lhůty leadů.** `first_response_due_at` podle ADR-105 vytvoří u převedených leadů lhůty od okamžiku importu.
- **R3, původní id po výmazu.** Bez označení původu by import vymazanou osobu obnovil. S označením zůstává identifikátor zdroje, rozhodne stanovisko právníka.
- **R4, limity HubSpotu.** Neznámé limity tarifu mohou prodloužit běh nebo vyčerpat limity pro jiné integrace zákazníka.
- **R5, rozsah.** Výchozí rozsah je předpoklad. Změna rozsahu po prvním ostrém běhu znamená další běh, ne opravu dat.
- **R6, UI.** Backlog nemá úkol pro obrazovky importu. Bez nich admin pracuje přes API. Doporučení: samostatný úkol pro Dev C (mapování, spuštění, přehled problémů), odhad 4 až 6 MD.
- **R7, události záznamů.** Odběratelé `*.created` se o převedených záznamech nedozví. U `leads` (`activity.created`) je potřeba ověřit, zda tím nevynechá výpočet, který převedené aktivity potřebují.

### C6.13 Externí předpoklady

- Token privátní aplikace HubSpot jen pro čtení a seznam objektů k převodu (backlog C6).
- Testovací účet HubSpot nebo kopie dat pro vývoj, protože produkční data zákazníka nesmí do vývojového prostředí bez právního základu [POTVRDIT].
- Rozhodnutí vlastníka o rozsahu (C6.2) a o R1.
- Přihlášení pilotních uživatelů před ostrým během kvůli mapování vlastníků.

### C6.14 Odhad

- Dev B, modul import a adaptér HubSpot: 12 až 20 MD. Backlog uvádí 10 až 18 MD.
- Dev A, úpravy platformy a domén (zápis bez událostí, vyčlenění deduplikace, pracovník s leasem, zápis do úložiště ze serveru): 3 až 5 MD. V backlogu nejsou.
- Dev C, obrazovky importu: 4 až 6 MD, v backlogu nejsou (R6).

---

## C7. Adaptér importu Salesforce přes Bulk API 2.0

### C7.1 Cíl a ADR

Adaptér zdroje Salesforce pro modul import z C6 podle ADR-143: čtení přes Bulk API 2.0 s propojenou aplikací a účtem jen pro čtení, hlídání denního limitu API zdrojové organizace a mapování Account, Contact, Lead, Opportunity, Task, Event a OpportunityLineItem.

### C7.2 Současný stav

V kódu nic. Rámec importu vzniká v C6. Položky obchodu a produkty z ERP v kódu nejsou (`docs/api/crm-openapi-v1.21.yaml:3016`, `:3049` bez implementace, registr modulů kapitola 5), takže mapování OpportunityLineItem čeká na C4.

### C7.3 Nové moduly a změny po souborech

- `apps/api/src/modules/import/adapters/salesforce.ts` (nový): autentizace, úlohy Bulk API 2.0, čtení výsledků po částech, kontrola limitů, mapování.
- `apps/api/src/modules/import/adapters/csv-parser.ts` nebo knihovna pro CSV s uvozovkami a zalomením řádků v hodnotách. Výběr knihovny podle pravidel dodavatelského řetězce (T32).
- `apps/api/src/modules/import/mapping.ts`: nový druh mapování produktů (Product2 na produkt ERP).
- `apps/api/src/platform/config.ts`: nastavení zdroje Salesforce bez tajemství (přihlašovací hostitel, verze API).

### C7.4 Autentizace a Bulk API 2.0

Co je jisté:

- Server-to-server přístup přes OAuth 2.0 a propojenou aplikaci, tok JWT bearer s certifikátem bez interaktivního přihlášení.
- Bulk API 2.0 dotaz: vytvoření úlohy dotazu se SOQL, stav úlohy se kontroluje opakovaným čtením, dokončená úloha má výsledky ve formátu CSV a čtou se po částech s hlavičkou `Sforce-Locator`.
- Operace `queryAll` vrací i smazané a archivované záznamy.
- Denní limit volání API vrací prostředek limitů (`DailyApiRequests` s hodnotami Max a Remaining).
- Id záznamů se ukládají v 18znakové podobě.

K ověření v dokumentaci Salesforce [OVĚŘIT]:

- Zda nová organizace ještě může založit propojenou aplikaci, nebo musí použít novější typ aplikace pro externí klienty.
- Typ licence a profil integračního uživatele jen pro čtení.
- Aktuální verze API, kterou adaptér připne.
- Limity specifické pro Bulk API 2.0 (počet úloh, objem výsledků, doba uchování výsledků) a jak se volání Bulk API započítávají do denního limitu.
- Které pole a vztahy Bulk dotaz nepodporuje (složená pole, některé vztahy).
- Zda jsou starší aktivity archivované a dostupné jen přes `queryAll`.
- Pole `TaskSubtype` u úkolu, řada opakovaných událostí, primární kontakt obchodu přes `OpportunityContactRole`, pole měny `CurrencyIsoCode` jen u organizace s více měnami, osobní firmy (Person Accounts).
- Pole `IsClosed` a `IsWon` u objektu fází obchodu pro katalog zdroje.
- Hostitelé, ze kterých se stahují výsledky.

Chování adaptéru:

- Před během a po každé úloze přečte limity. Když zbývající počet volání klesne pod parametr běhu `min_remaining_api_requests`, běh se zastaví se stavem zastaven a lze ho později spustit znovu bez zdvojení [POTVRDIT výchozí hodnotu].
- Úloha ve stavu selhala nebo přerušena zastaví běh s problémem.
- Výsledky se zpracují po částech bez načtení celého souboru do paměti.

### C7.5 Mapování podle ADR-143

| Objekt | CRM | Pravidla |
|---|---|---|
| Account | firma | `Name`, `OwnerId`, IČO z vlastního pole určeného v mapování [POTVRDIT]. Osobní firmy se nepřevádějí bez rozhodnutí. |
| Contact | kontakt | `FirstName`, `LastName`, `Email`, `Phone` s normalizací na E.164, `AccountId`, `OwnerId`. |
| Lead | lead | `FirstName`, `LastName`, `Company`, `Email`, `Phone`, `Status` přes mapování stavů, `OwnerId`. Převedený lead (`IsConverted`) se nepřevádí jako lead, jen jako odkaz z původního id na `ConvertedContactId`, `ConvertedAccountId` a `ConvertedOpportunityId` (ADR-143). Aktivity s `WhoId` převedeného leadu se tak navážou na kontakt. |
| Opportunity | obchod | fáze podle `StageName` přes mapování. Kontrola konzistence: cílová fáze CRM musí mít `is_won` a `is_lost` v souladu s `IsClosed` a `IsWon`, jinak problém a ostrý běh se zastaví. `Amount`, `CloseDate`, `AccountId`, `OwnerId`, měna podle pole měny nebo parametru běhu. Výchozí rozsah jen `IsClosed = false`. |
| Task | aktivita | `Subject`, `ActivityDate`, `Description` jen jako úryvek do 1000 znaků (ADR-27), `WhoId` a `WhatId` přes původní id, druh podle mapování (hovor, e-mail, poznámka). |
| Event | aktivita schůzka | `Subject`, `StartDateTime`, délka, `WhoId`, `WhatId`, `OwnerId`. |
| OpportunityLineItem | položky obchodu | Jen po spárování produktu s ERP tabulkou mapování produktů (Product2 na produkt ERP). Návrh automatického návrhu párování podle `ProductCode` [POTVRDIT]. Nespárovaná položka se nepřevede, obchod si ponechá `Amount` a dostane problém. |

Vazby `WhoId` a `WhatId` jsou polymorfní. Cíl se určí přes uložený původ podle objektu a id, ne přes odhad z předpony id.

### C7.6 Migrace

Žádná vlastní nad rámec C6. Mapování produktů je další druh řádku v tabulce mapování modulu `import`. Položky obchodu zapisuje modul obchodů podle C4.

### C7.7 Změny kontraktu v1.22

- `ImportSource` a parametr `{source}`: hodnota `salesforce`.
- `ImportRunScope`: `min_remaining_api_requests`.
- `ImportSourceCatalog`: fáze s příznaky uzavření a výhry, produkty zdroje.
- `ImportMapping` a `ImportMappingWrite`: sekce produktů.
- `Activity.source_system`: hodnota `import_salesforce` [POTVRDIT].
- Žádné nové operace ani oprávnění.

### C7.8 Nové události

Žádné. Platí `import.run_completed` s hodnotou zdroje `salesforce`.

### C7.9 Nasazení

- **Egress:** přihlašovací hostitel Salesforce a hostitel instance organizace (My Domain) přes řešení podle 0.6. Přesné hostitele pro výsledky Bulk [OVĚŘIT].
- **ExternalSecrets:** klíč `crm/import-salesforce` s id klienta aplikace, soukromým klíčem k certifikátu a uživatelským jménem integračního uživatele. Rotace certifikátu podle ADR-30.
- **ConfigMap:** přihlašovací hostitel a verze API.

### C7.10 Testy

S falešným serverem Bulk API 2.0:

- Životní cyklus úlohy včetně stavů selhala a přerušena.
- Čtení výsledků po částech přes `Sforce-Locator`, CSV s uvozovkami, čárkami a zalomením řádku v hodnotě.
- Zastavení při poklesu limitu pod parametr a pokračování dalším během bez zdvojení.
- Nesoulad `IsClosed` a `IsWon` s cílovou fází zastaví ostrý běh.
- Převedený lead vytvoří jen odkaz a aktivita s jeho `WhoId` se naváže na kontakt.
- Polymorfní vazby na firmu, obchod, kontakt a lead.
- Spárovaná položka se převede a částka obchodu je součtem položek (ADR-53), nespárovaná dá problém.

### C7.11 Kritéria přijetí

- Zkušební i ostrý běh proti sandboxu Salesforce převede objekty z C7.5 s rozsahem z C6.2.
- Běh se zastaví před vyčerpáním denního limitu zdrojové organizace.
- Opakovaný běh nic nezdvojí.
- Položky se převádějí jen se spárovaným produktem ERP.

### C7.12 Rizika

- Ceníková cena z ERP je základ pro slevu (ADR-64). Převedené položky s cenou ze Salesforce mohou u obchodu vyvolat požadavek na schválení slevy nebo neshodu se schválením. Dopad na brány je potřeba ověřit s C4 a s rozhodnutím R1 z C6.
- Bulk dotazy nad velkými objekty aktivit mohou trvat dlouho a čerpat limity zdrojové organizace, které využívají i jiné integrace zákazníka.
- Změna typu propojené aplikace u Salesforce může zdržet založení přístupu.

### C7.13 Externí předpoklady

- Propojená aplikace a účet jen pro čtení ve zdrojové organizaci (backlog C7).
- Sandbox nebo kopie organizace pro vývoj.
- C4 pro produkty a položky.

### C7.14 Odhad

7 až 12 MD (Dev B), z toho 2 až 3 MD položky obchodu po dodání C4. Backlog uvádí 6 až 10 MD. Rozdíl dělá kontrola konzistence fází a polymorfní vazby.

---

## C8. Konfigurace prostředí DocuSign a právní kontrola pro pilot

### C8.1 Cíl a ADR

ADR-144 (stav navrženo), upřesňuje ADR-51, ADR-63 a postup podle ADR-54:

- Pilot používá demo prostředí DocuSign. Prostředí je v konfiguraci nasazení a produkční účet se v pilotu nepoužije.
- Podpisy v demo prostředí nejsou právně závazné. Skutečné smlouvy se v pilotu podepisují mimo CRM a podepsaná verze se nahraje jako příloha.
- Admin podle ADR-54 nastaví definici právní kontroly bez fáze podpisu pro skutečné obchody. Fázi podpisu přes demo použije jen u testovacích obchodů.
- Před produkcí musí integrace projít schválením přechodu na produkční prostředí u DocuSign.

### C8.2 Současný stav

| Oblast | Stav | Doklad |
|---|---|---|
| Konfigurace | Žádná konfigurace DocuSign. | `apps/api/src/platform/config.ts:3-19` |
| Konektor | Neexistuje, `requestSignature` a `receiveDocusignConnect` nemají implementaci. | registr modulů kapitola 5, `docs/api/crm-openapi-v1.21.yaml:3470`, `:5301` |
| Výchozí definice | Právní kontrola má fáze Posouzení (manual, can_reject), Podpis (signature) a Dokončeno (completed). | `apps/api/migrations/processes/0001_processes.sql:78-81` |
| Počet definic | Jedna definice na typ, druhá vrací 409. | `apps/api/migrations/processes/0001_processes.sql:7`, `apps/api/src/modules/processes/definitions.ts:132` |
| Podpis | `requestSignature` je povolen jen ve fázi s `completion: signature`, jinak 409. | `docs/api/crm-openapi-v1.21.yaml:3473` |
| Síť a tajemství | Egress ani tajemství pro DocuSign nejsou. | `deploy/base/networkpolicy.yaml:31-55`, `deploy/base/externalsecret.yaml` |

### C8.3 Konflikt s ADR-144 (N-g) [ADR]

ADR-144 předpokládá v jednom prostředí současně definici bez podpisu pro skutečné obchody a fázi podpisu pro testovací obchody. Kód dovoluje jednu definici právní kontroly na prostředí a spuštění podprocesu definici nevybírá (`ProcessStart` nemá `definition_id`, `docs/api/crm-openapi-v1.21.yaml:1107-1122`). Možnosti:

1. **Doporučeno pro pilot:** v prostředí pilotu definice bez fáze podpisu pro všechny obchody. Podpis přes demo se zkouší jen ve vývojovém a testovacím prostředí, kde zůstává výchozí definice s fází Podpis. Nevyžaduje změnu kódu ani kontraktu, jen upřesnění ADR-144 novým ADR nebo upřesněním znění. Skutečná smlouva se tak nemůže omylem odeslat do demo prostředí.
2. Více definic jednoho typu s výběrem při spuštění. Vyžaduje nový ADR, `definition_id` v `ProcessStart` a zrušení jedinečnosti typu. Odebrání omezení je destruktivní a `findDestructive` ho zakazuje (`apps/api/src/platform/migrate.ts:25-26`), takže by bylo potřeba jiné řešení schématu. Odhad 3 až 5 MD navíc.

Zbytek C8 počítá s možností 1.

### C8.4 Změny po souborech

**`apps/api/src/platform/config.ts`**

- Nová skupina `docusign`: prostředí (`demo` nebo `production`), hostitel OAuth, id účtu, základní URI REST API, integrační klíč a id uživatele pro přihlášení služby. Soukromý klíč a klíč HMAC pro Connect jen z tajemství (ADR-30). Klíč HMAC sdílí s ověřovačem z C1.
- Kontrola při startu: prostředí `demo` vyžaduje hostitele demo prostředí a `production` produkční hostitele. Nesoulad zastaví start. Přesné hostitele [OVĚŘIT], podle dostupných znalostí `account-d.docusign.com` pro OAuth v demo prostředí a `account.docusign.com` v produkci, základní URI REST API se zjišťuje pro účet a v demo prostředí leží na `demo.docusign.net`.
- Konektor zapnutý bez kompletní konfigurace zastaví start. Konektor vypnutý nemá konfiguraci a `requestSignature` vrací 503 podle kontraktu.
- Způsob přihlášení služby (předpoklad JWT grant se souhlasem uživatele) rozhodne C3 [OVĚŘIT].

**`apps/api/src/platform/metrics.ts`**

- Informační ukazatel s prostředím DocuSign, aby monitoring ukázal, proti kterému prostředí běží každé nasazení.

**Overlay**

- dev a staging: konektor zapnutý v prostředí `demo` (až s C3).
- prod v pilotu: prostředí `demo` podle ADR-144. Návrh: konektor v prod během pilotu vypnutý a zdroj `docusign` v C1 také, protože definice bez podpisu obálku nikdy nevytvoří [POTVRDIT].
- Změna na `production` jen přes PR s revizí druhou osobou (ADR-126) po schválení přechodu u DocuSign.

**Definice právní kontroly pro pilot (admin, ne kód)**

- Před startem pilotu admin v prostředí pilotu vytvoří novou verzi definice `legal_review` přes `replaceProcessDefinition` (PUT `/v1/process-definitions/{id}`, ADR-54). Běžící instance zůstávají na své verzi, proto se to dělá před prvním skutečným obchodem.
- Navržené fáze:
  - Posouzení: `completion: manual`, `can_reject: true`, fronta výchozí role `legal` bez pevného řešitele (rozhodnutí vlastníka 23. 12. 2026, ADR-174, `docs/provoz/definice/pravni-kontrola-pilot.json`). Role legal je jen pro posuzovatele smluv, takže smlouvu po dobu kontroly nevidí každý obchodník.
  - Podpis mimo CRM: `completion: manual`, fronta role `legal` stejně jako Posouzení, protože v ní platí stejná výjimka z rozsahu dat (ADR-99, ADR-174). Řešitel ji posune, až je podepsaná verze nahraná jako příloha obchodu. Systém nahrání nekontroluje, je to organizační pravidlo [POTVRDIT].
  - Dokončeno: `terminal_outcome: completed`, aby brána `legal_review` prošla (ADR-72).
- Bez fáze Podpis mimo CRM by brána prošla hned po posouzení a obchod by šel vyhrát bez podepsané smlouvy. Proto ji zadání doporučuje.
- Postup se zapíše do provozní dokumentace v `docs/provoz/` jako krok přípravy pilotu.

### C8.5 Migrace

Žádné. Definice se mění přes API a vznikne nová verze s auditem.

### C8.6 Změny kontraktu v1.22

Pro možnost 1 žádné. Pro možnost 2 nový ADR a změny `ProcessStart` a `ProcessDefinition`.

### C8.7 Nové události

Žádné.

### C8.8 Nasazení

- **Egress:** hostitel OAuth a hostitel REST API demo prostředí přes řešení podle 0.6. Stahování podepsaného dokumentu jde přes REST API.
- **ExternalSecrets:** klíč `crm/docusign` se soukromým klíčem k integračnímu klíči a klíčem HMAC pro Connect, jen v overlay se zapnutým konektorem.
- **ConfigMap:** prostředí, hostitel OAuth, id účtu, základní URI a integrační klíč. Integrační klíč není tajemství, soukromý klíč ano.
- **Ingress:** Connect míří na host inbound z C1, cesta `/v1/inbound/docusign`. Zda DocuSign zveřejňuje rozsahy adres pro omezení na ingressu [OVĚŘIT].

### C8.9 Testy

- Konfigurace: `demo` s produkčním hostitelem a `production` s demo hostitelem zastaví start. Zapnutý konektor bez tajemství zastaví start.
- Render overlay v CI: v pilotu žádné overlay nemá prostředí `production`.
- Definice: navržená pilotní definice projde validací kontraktu. Brána `legal_review` projde až po fázi Dokončeno. Člen fronty legal podproces posune a smlouvu stáhne, obchodník s rolí sales, který obchod nevlastní, je nevidí a po dokončení přístup ztratí i člen fronty (`apps/api/test/legal-review.test.ts`). `requestSignature` na podprocesu s pilotní definicí vrátí 409.

### C8.10 Kritéria přijetí

- Prostředí DocuSign je v konfiguraci nasazení každého overlay a aplikace nenaběhne s nekonzistentní konfigurací.
- V prostředí pilotu platí definice právní kontroly bez fáze `signature` a skutečnou smlouvu nejde odeslat do demo prostředí.
- Postup přípravy definice je v provozní dokumentaci.
- Vlastník rozhodl konflikt z C8.3.

### C8.11 Rizika

- Fáze Podpis mimo CRM spoléhá na řešitele. Obchod může projít bránou bez nahrané podepsané verze.
- Data odeslaná do demo prostředí leží u DocuSign mimo produkční podmínky. Testovací obchody proto nesmí obsahovat skutečné smlouvy ani osobní údaje zákazníků.
- Schválení přechodu do produkce u DocuSign má podmínky, které mohou zdržet produkční start [OVĚŘIT podmínky].

### C8.12 Externí předpoklady

- Vývojový účet DocuSign v demo prostředí a nastavení Connect s HMAC (otevřený bod v CLAUDE.md).
- Rozhodnutí vlastníka ke C8.3 a k vypnutí konektoru v prod během pilotu.
- Určení řešitele fáze Posouzení i Podpis mimo CRM. Rozhodnuto 23. 12. 2026, fronta nové výchozí role legal (ADR-174). V pilotu aspoň jeden aktivní uživatel s rolí legal přiřazenou přes Terraform (ADR-90).

### C8.13 Odhad

1 až 2 MD (Dev B konfigurace a testy, admin definice), shodně s backlogem. Možnost 2 z C8.3 by přidala nový ADR a 3 až 5 MD.

---

## 9. Souhrn změn kontraktu v1.22

| Úkol | Operace | Schémata | Oprávnění | Politiky |
|---|---|---|---|---|
| C1 | pět inbound operací: `servers`, popis, odpovědi 404 a 413, algoritmus podpisu e-shopu a telefonie, `text/plain` u ověření Graph | beze změny `InboundAck` | žádná nová | `inbound_timestamp_tolerance_seconds` |
| C6 | `listImportSources`, `getImportSourceCatalog`, `getImportMapping`, `replaceImportMapping`, `createImportRun`, `listImportRuns`, `getImportRun`, `listImportRunIssues`, `cancelImportRun` | nová schémata importu, `origin` u Account, Contact, Lead, Deal, Activity, rozšíření `Activity.source_system`, `DealHistoryEntry.cause` o `import` | všechny `crm:settings:admin` | žádné |
| C7 | žádné nové | zdroj `salesforce`, `min_remaining_api_requests`, mapování produktů, `import_salesforce` | žádná nová | žádné |
| C8 | žádné (možnost 1) | žádné (možnost 1) | žádná nová | žádné |

## 10. Souhrn odhadů

| Úkol | Odhad zadání | Backlog | Vlastník |
|---|---|---|---|
| C1 | 5 až 8 MD | 4 až 6 MD | Dev B, revize Dev A |
| C6 | 12 až 20 MD a 3 až 5 MD Dev A | 10 až 18 MD | Dev B, Dev A |
| UI importu (nový) | 4 až 6 MD | není | Dev C |
| C7 | 7 až 12 MD | 6 až 10 MD | Dev B |
| C8 | 1 až 2 MD | 1 až 2 MD | Dev B, admin |

## 11. Rozhodnutí potřebná od vlastníka

1. Výchozí rozsah importu z C6.2 včetně délky období aktivit a nakládání s úkoly zdroje.
2. R1: otevřené obchody ve fázích s branou (nový ADR k ADR-72).
3. C8.3: jedna definice právní kontroly na prostředí a podpis přes demo jen mimo prostředí pilotu (upřesnění ADR-144).
4. Volba egress řešení s allowlistem podle FQDN (ADR k ADR-29).
5. clientState Graph jedna hodnota na prostředí, nebo po odběru.
6. Uchování původního id po výmazu (stanovisko právníka k ADR-59).
7. Úkol pro obrazovky importu v backlogu.
