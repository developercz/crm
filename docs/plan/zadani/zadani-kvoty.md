# Implementační zadání: kvóty (A5)

| Položka | Hodnota |
|---|---|
| Úkol | A5 z `docs/plan/plan-do-pilotu.md`, oddíl 3.1: kvóty v Redisu, token bucket, denní čítače, pooly realtime a bulk |
| Zdroj kódu | commit ac3058d, cesty jsou relativní ke kořeni repozitáře a čísla řádků platí pro tento commit |
| Rozhodnutí | `CLAUDE.md` (Kvóty: token bucket v Redisu, denní čítače v Postgresu, oddělené pooly realtime a bulk), ADR-24, ADR-25, ADR-27, ADR-29, ADR-30, ADR-57, ADR-62, ADR-74, ADR-94, ADR-136, ADR-137, ADR-141, ADR-142, ADR-143, ADR-149, ADR-155, ADR-160 |
| Podklady | `docs/bezpecnost/threat-model.md` (T33, T35, T42, O10), `docs/architektura/registr-modulu.md`, `docs/provoz/import-dat.md` |
| Kontrakt | výchozí stav `docs/api/crm-openapi-v1.28.yaml`, změny míří do nové verze v1.29 |
| Datum | 2026-12-21 |
| Stav | návrh k rozhodnutí vlastníka, kvóty zatím nemají vlastní ADR |

Zadání nepředepisuje kód. Popisuje, co a kde se má změnit, proč a jak se pozná, že je hotovo. Kódovat se smí až po pokynu vlastníka podle `CLAUDE.md`. Rozsah kvót není rozhodnutý, proto zadání obsahuje body k rozhodnutí v kapitole 12 a návrh textu ADR v kapitole 13. Odhady jsou v člověkodnech (MD) a jsou to odhady.

## 0. Společná pravidla zadání

### 0.1 Značky v textu

- **[OVĚŘIT]** údaj o externím systému nebo verzi, který je potřeba před implementací ověřit v aktuální dokumentaci výrobce. Ověřené údaje k 21. 12. 2026 jsou v kapitole 15 se zdrojem.
- **[POTVRDIT]** předpoklad, který vlastník zatím nerozhodl. Zadání uvádí varianty a doporučení. Souhrn je v kapitole 12.
- **[ADR]** bod, který podle pravidla v CLAUDE.md vyžaduje nový ADR.

### 0.2 Rozdělení na dvě části

Kvóty mají dvě nezávislé části, které jde sloučit samostatně:

- **K1 příchozí kvóty:** ochrana API CRM před zahlcením od přihlášených uživatelů a klientů, Redis v prostředí, odpověď 429, politiky, metriky. Patří do A5 ve sprintu S3.
- **K2 odchozí kvóty:** společná brána pro odchozí volání do externích systémů (Microsoft Graph, ERP, DocuSign, zdroje importu) s pooly realtime a bulk, sdíleným Retry-After a denními čítači. Je předpokladem B4 (throttling Graph, vnitřní závislost A5 → B4 v plánu, oddíl 3.3) a B3.

---

## 1. Cíl

1. Jeden uživatel ani skript s platným tokenem nezahltí API ostatním. Překročení vrací 429 s `Retry-After` a nic nezmění.
2. Hromadná práce (synchronizace schránek, import, budoucí hromadné operace) nikdy nevyčerpá limity externích systémů tak, že by na ně nezbylo interaktivním akcím uživatelů (tělo e-mailu na vyžádání, ceny z ERP při uložení položek, odeslání k podpisu).
3. Odpověď 429 nebo `Retry-After` od externího systému respektují všechny pody, ne jen ten, který ji dostal.
4. Limity, které se mohou měnit, jsou politiky v `/v1/settings/policies`, ne konstanty v kódu ani proměnné prostředí.
5. Výpadek Redisu nesníží dostupnost CRM pod SLO 99,5 %.

---

## 2. Současný stav

### 2.1 Příchozí požadavky

- Kvóty ani omezení rychlosti v kódu nejsou. Redis není v `compose.yaml`, v `apps/api/package.json` ani v manifestech `deploy/` (threat model O10, T33, plán do pilotu oddíl 1 řádek 24).
- Jediné ochrany: limit těla 1 MiB (`apps/api/src/app.ts:79`), `limit` seznamů do 200 a `q` do 200 znaků v kontraktu, HPA 2 až 4 repliky v base (`deploy/base/hpa.yaml:7-8`), v prod 3 až 6 (`deploy/overlays/prod/kustomization.yaml:47-51`).
- Pořadí obsluhy požadavku (`apps/api/src/app.ts:331-345`): ověření tokenu (`:338`), načtení principála z cache oprávnění (`:339`), `users.touch` se zápisem do databáze (`:341`), autorizace (`:342`), kill switch (`:345`), validace, transakce s rezervací klíče idempotence. Každé odmítnutí 403 zapisuje řádek auditu (ADR-149, `app.ts:309-324`) a token s příliš dlouhou platností také (`app.ts:274-292`). Opakované odmítnuté požadavky tak dnes bez omezení zapisují do databáze.
- Ověřený token nese jen `id`, role, jméno a e-mail (`apps/api/src/platform/auth.ts:7`, `:58-61`). Klient (`azp`) se nepřebírá.
- Kontrakt definuje odpověď `RateLimited` s hlavičkou `Retry-After` (`docs/api/crm-openapi-v1.28.yaml:393-399`) a hlavičku `RetryAfter` jako celé číslo (`:331-332`). Žádná operace odpověď 429 nedeklaruje (0 odkazů na `responses/RateLimited` ve 132 operacích).
- Klient webu 429 nijak zvlášť neobsluhuje, vyhodí obecnou `ApiError` (`apps/web/src/api/client.ts:67-70`).
- Sonda `/readyz` běží na portu 9000 (`apps/api/src/platform/metrics.ts:90`, `deploy/base/deployment.yaml:51`). Na Redisu nezávisí, protože Redis není.

### 2.2 Odchozí volání

Odchozí volání dnes vznikají jen ve dvou adaptérech importu a v synchronizaci stavu uživatelů z Keycloaku:

| Místo | Volání | Řízení limitu dnes |
|---|---|---|
| `apps/api/src/modules/import/adapters/hubspot.ts:106-150` | REST API HubSpot | Rezerva `rateReserve` z proměnné `IMPORT_RATE_RESERVE` (výchozí 10, `apps/api/src/platform/config.ts:117`) podle hlaviček `X-HubSpot-RateLimit-Remaining` a `-Interval-Milliseconds` (`hubspot.ts:128-130`). 429 s `policyName` DAILY zastaví běh, krátkodobá 429 čeká interval až pětkrát (`:131-137`). Stav `notBefore` je jen v paměti procesu (`:109`). |
| `apps/api/src/modules/import/adapters/salesforce.ts:253-385` | REST a Bulk API 2.0 Salesforce | Rezerva denních volání `min_remaining_api_requests` v rozsahu běhu (kontrakt v1.28 `:2452-2458`) podle prostředku `/limits` a hlavičky `Sforce-Limit-Info` (`salesforce.ts:338-339`, `:375-385`). 429 a 5xx opakuje s odstupem 1, 2 a 4 s (`:276-279`). |
| `apps/api/src/platform/keycloak.ts:31-34` | Admin API Keycloaku | Bez limitu, dávka 50 uživatelů za 300 s (ADR-138). Interní služba, kvóta není potřeba. |

Import běží jako úloha s lease v jediném podu a nejvýš jeden aktivní běh (`apps/api/src/modules/import/runs.ts:132`), takže stav limitu v paměti procesu dnes stačí. To přestane platit s konektory, které volají externí systém z více podů současně.

Plánovaná odchozí volání (plán do pilotu, oddíl 3.1):

| Úkol | Systém | Realtime (akce uživatele) | Bulk (úlohy a synchronizace) |
|---|---|---|---|
| B4 M365 (ADR-57) | Microsoft Graph | `getEmailBody` (ADR-27), `setMailbox` | delta dotazy, dočtení po notifikaci, obnova odběrů, notifikace životního cyklu |
| B1, B2 ERP (ADR-24) | Open API ERP | ceny a produkty při uložení položek obchodu, pokud nejsou v cache | zahřátí a obnova cache 5 až 15 minut |
| B3 DocuSign (ADR-51) | eSignature REST API | `requestSignature`, odvolání obálky | dočtení stavu obálky a stažení podepsané verze po notifikaci Connect |
| C6, C7 import (ADR-143) | HubSpot, Salesforce | žádné | celý běh |

Mailbox už má kód chyby `throttled` (`crm-openapi-v1.28.yaml:1684`), jeho význam ale nikde není popsaný.

---

## 3. Návrh

### 3.1 Co se kvótuje

Kvótuje se obojí, příchozí i odchozí, protože každá část chrání něco jiného:

| Druh | Co chrání | Klíč | Kde se rozhoduje |
|---|---|---|---|
| Příchozí rychlost (token bucket, Redis) | dostupnost API a databáze pro ostatní uživatele | uživatel (`sub` z tokenu) a pool podle klienta | `app.ts` hned po ověření tokenu |
| Příchozí denní strop (čítač, Postgres) | citlivé operace proti vytěžení dat, například plné tělo e-mailu (ADR-27) [POTVRDIT] | uživatel a operace | handler operace v její transakci |
| Odchozí rychlost (token bucket, Redis) | limity externího systému a podíl realtime proti bulk | systém, rozsah limitu (účet, schránka) a pool | nová platformní brána odchozích volání |
| Odchozí souběh (semafor, Redis) | limit souběžných požadavků, u Graph čtyři na schránku | systém a rozsah | stejná brána |
| Odchozí denní spotřeba (čítač, Postgres) | přehled a rozpočet denních limitů zdroje, kapacitní plán pro 100 uživatelů | systém, rozsah a den | stejná brána |

Co se nekvótuje:

- **Příchozí webhooky na hostu inbound.** Ověřený webhook se vždy uloží a vrátí 202, protože odesílatelé opakují jen omezenou dobu a odmítnutí by vedlo ke ztrátě dat (ADR-155). Kvóta 429 by měla stejný účinek jako 503, které ADR-155 zamítl. Zahlcení neověřenými požadavky omezí ingress podle IP a limit těla (ADR-141). [POTVRDIT] D-K12.
- **Sondy a metriky na portu 9000**, nástroje mimo API (`replay-cli`, `reapply-erasures`, migrace).
- **Nepřihlášené požadavky s neplatným tokenem.** Ověření podpisu tokenu nezapisuje do databáze a klíč pro kvótu by šlo podvrhnout. Omezí je ingress podle IP.
- **Volání Keycloaku** z `platform.user_status_sync`. Interní služba s pevnou dávkou.

Klíč příchozí kvóty je uživatel, ne role ani IP. Role určují oprávnění, ne nárok na výkon, a za NAT firmy sdílí IP všichni uživatelé. Kvóta podle operace je řešena váhou operace (3.3), ne samostatným bucketem pro každou operaci, aby počet klíčů v Redisu nerostl s kontraktem. [POTVRDIT] D-K2, D-K3.

### 3.2 Pooly realtime a bulk

Pool je oddělená kapacita, ze které čerpá jen jeden druh práce. Hromadná práce tak nemůže vyčerpat kapacitu interaktivní práce.

**Příchozí pooly.** Pool určuje klient, který token vydal (`azp`):

| Pool | Kdo | Příklad |
|---|---|---|
| `realtime` | veřejný klient `crm-web` (ADR-111) | UI, každý požadavek z prohlížeče |
| `bulk` | každý jiný klient realmu | budoucí integrační klient nad API, skript s účtem služby, lokální `crm-seed` |

Seznam klientů poolu realtime je konfigurace prostředí (`QUOTA_REALTIME_CLIENTS`, výchozí `crm-web`), protože klienty spravuje Terraform realmu, ne admin CRM. Limity poolů jsou politiky (3.7). Klient bez `azp` patří do bulk (fail-closed na přísnější pool). Uživatel má v každém poolu vlastní bucket, takže skript uživatele nezablokuje jeho práci v UI.

**Odchozí pooly.** Pool určuje volající kód, ne konfigurace:

| Pool | Co do něj patří |
|---|---|
| `realtime` | volání, na které čeká uživatel v požadavku API: `getEmailBody` přes Graph, ceny z ERP mimo cache při uložení položek, `requestSignature` a odvolání obálky DocuSign, ověření schránky při `setMailbox` |
| `bulk` | volání z úloh plánovače a odběratelů událostí: delta Graph, dočtení zpráv po notifikaci, obnova odběrů, obnova cache ERP, dočtení stavu obálky po Connect, import |

Podíl limitu externího systému: bulk smí vyčerpat nejvýš `100 - outbound_realtime_reserve_percent` procent kapacity, realtime smí čerpat celou kapacitu. Technicky jsou to dva buckety nad stejným limitem: bucket systému (celá kapacita) a bucket bulk (zmenšená kapacita). Realtime čerpá jen z bucketu systému, bulk z obou. Bulk tak nechává rezervu, realtime ji smí využít.

Odchozí volání z požadavku uživatele čeká na token nejvýš 2 s [POTVRDIT, D-K4]. Když token do té doby není, operace vrátí 503 s typem `upstream-throttled` a `Retry-After` podle brány, protože limit nepřekročil uživatel, ale systém. Bulk volání čeká bez horní meze v rámci časového rozpočtu úlohy a při vyčerpání rozpočtu úlohu ukončí bez chyby, další běh pokračuje.

### 3.3 Algoritmus token bucket v Redisu

Varianta: spojitý token bucket s parametry kapacita (nárazová rezerva), rychlost doplňování za sekundu a cena požadavku.

- **Atomicita.** Jeden skript Lua na jeden klíč typu hash s poli `tokens` a `ts`. Skript přečte stav, doplní tokeny podle uplynulého času, odečte cenu, zapíše stav a nastaví expiraci. Celé rozhodnutí je jedna operace na serveru, takže dva pody nemohou utratit stejný token. Návrat: povoleno, zbývající tokeny, čekání do dostupnosti ceny v milisekundách.
- **Hodiny.** Čas bere skript z příkazu `TIME` serveru Redis, ne z podu. Rozdíly hodin mezi pody tak rozhodnutí neovlivní. Volání `TIME` ve skriptu, který potom zapisuje, je bezpečné, protože Redis od verze 7 replikuje jen efekty skriptu (Valkey stejně) [OVĚŘIT u zvolené verze].
- **Lua skript, nebo funkce Redis.** Doporučení: skript přes `EVALSHA` s automatickým `EVAL` při `NOSCRIPT`, který klient node-redis obstará sám. Funkce (`FUNCTION LOAD`) jsou uložené na serveru a sdílené všemi verzemi aplikace, takže při rolling deploy by stará a nová verze musely mít knihovnu s jiným jménem a někdo by musel staré knihovny uklízet. Skript nese každá verze aplikace s sebou.
- **Změna politiky.** Nová kapacita a rychlost platí od dalšího požadavku. Uložené tokeny nad novou kapacitou skript ořízne. Změna nepůsobí zpětně (ADR-62).
- **Expirace klíče.** Doba do úplného doplnění plus 60 s. Neaktivní uživatel klíč nemá, plný bucket se rovná chybějícímu klíči.
- **Klíče.** `crm:q:in:<pool>:<id uživatele>`, `crm:q:out:<systém>:<rozsah>` a `crm:q:out:<systém>:<rozsah>:bulk`, sdílené čekání `crm:q:out:<systém>:<rozsah>:until`, semafor `crm:q:sem:<systém>:<rozsah>`. Rozsah je id účtu nebo id uživatele CRM vlastníka schránky, nikdy e-mailová adresa, aby Redis neobsahoval osobní údaje (ADR-142). Klíče jednoho rozhodnutí mají společný hash tag (`{...}`), aby šly později přesunout do clusteru bez změny skriptu.
- **Souběh.** Semafor je seřazená množina s časem vypršení každého držitele. Skript odebere prošlé držitele, ověří počet a přidá nového. Uvolnění odebere držitele. Pád podu uvolní místo po vypršení lease (výchozí 60 s, delší než časový limit volání).
- **Sdílené Retry-After.** Když externí systém vrátí 429 nebo 503 s `Retry-After`, brána zapíše do klíče `:until` čas konce čekání (jen prodloužením, nikdy zkrácením). Každé další `acquire` ve všech podech čeká do tohoto času. Graph doporučuje čekat celou dobu `Retry-After`, protože spotřebu počítá i během throttlingu (kapitola 15).
- **Proč ne jiný algoritmus.** GCRA dává stejné chování s jedním číslem místo dvou, ale CLAUDE.md určuje token bucket a rozdíl pro 100 uživatelů nic nepřinese. Pevné okno zdvojí nárazy na hranici okna. Klouzavý log roste s počtem požadavků.

Váha operace [POTVRDIT, D-K3]: nové rozšíření kontraktu `x-quota-cost` u operace, výchozí 1. Doporučené hodnoty: `getEmailBody` 5 (volá Graph a čte osobní údaje), `search` 2 (čte všechny hledatelné typy), `initAttachmentUpload` 2. Operace bez rozšíření stojí 1. Neznámá hodnota (ne kladné celé číslo) zastaví start, stejně jako neznámé rozšíření oprávnění (ADR-94).

### 3.4 Denní čítače v Postgresu

**Proč v Postgresu.** Redis v návrhu běží bez persistence a při výpadku se obchází (3.5). Denní strop by restart Redisu vynuloval a během výpadku by neplatil. U stropu, který chrání před vytěžením dat, to nejde. Postgres je pro API nutný tak jako tak, takže čítač v něm nepřidává nový bod selhání. Čítač se zvyšuje v transakci operace, takže rollback operace ho vrátí a opakování s klíčem idempotence ho nezdvojí. Čítače jsou zálohované a čitelné pro přehled spotřeby.

**Tabulka** `platform.quota_daily_usage`: klíč kvóty (například `in:getEmailBody` nebo `out:graph`), subjekt (id uživatele, id účtu zdroje nebo `-`), den, počet, čas poslední změny. Primární klíč klíč kvóty, subjekt a den. Zvýšení je jeden příkaz s vložením a při konfliktu přičtením, s podmínkou na strop, takže kontrola a zvýšení jsou atomické i bez Redisu. Neobsahuje osobní údaje, jen id uživatele CRM, které je i v auditu.

**Den.** Pro vlastní stropy CRM je den kalendářní den v pásmu politiky `company_timezone` (ADR-69), stejně jako ostatní denní lhůty (`PolicyReader.today()`, `apps/api/src/platform/policies.ts:22-25`). Uživatel tak vidí reset o půlnoci místního času. Změna pásma platí od dalšího zvýšení a starý den se nepřepočítává.

**Vztah k limitům externích systémů.** Denní čítač CRM nikdy nenahrazuje údaj zdroje, protože zdroje počítají jinak:

| Systém | Denní limit zdroje | Jak ho CRM pozná | K čemu je čítač CRM |
|---|---|---|---|
| HubSpot | denní limit podle tarifu, reset o půlnoci v pásmu účtu HubSpot (`docs/provoz/import-dat.md:84`, `:119`) | 429 s `policyName` DAILY | přehled spotřeby běhu, jiné pásmo než `company_timezone` je očekávané |
| Salesforce | klouzavých 24 hodin `DailyApiRequests` (`import-dat.md:84`, `:146`) | prostředek `/limits` a `Sforce-Limit-Info` | jen přehled, rozhoduje `min_remaining_api_requests` |
| Microsoft Graph | denní limit pro Outlook neuvádí, jen 10 000 požadavků za 10 minut a 4 souběžné na aplikaci a schránku (kapitola 15) | 429 s `Retry-After` | kapacitní plán pro 100 schránek ve F3 |
| DocuSign | 3 000 volání za hodinu na účet a 500 za 30 s, i v demo prostředí (kapitola 15) | hlavičky `x-ratelimit-*` a `x-burstlimit-*`, 429 | přehled, hodinový limit hlídá token bucket |
| ERP | neznámé [OVĚŘIT, bod 5 plánu] | podle specifikace ERP | přehled a případný denní rozpočet |

Denní čítač odchozích volání se zvyšuje po dávkách (jednou za stránku importu nebo za běh úlohy), ne za každé volání, aby čítač nebyl horké místo zápisu.

**Úklid.** Úloha `platform.housekeeping` maže dny starší než 400 dnů, aby šel porovnat stejný den loňského roku. Technická konstanta, ne obchodní pravidlo.

### 3.5 Výpadek Redisu

Oprávnění se vyhodnocují fail-closed (ADR-94), protože chyba oprávnění znamená přístup k datům. Kvóta chrání dostupnost, ne data. Kdyby výpadek Redisu kvótu uzavřel, každý výpadek Redisu by byl výpadkem celého CRM a Redis by se stal dalším bodem, který musí splnit SLO 99,5 % sám o sobě. Proto:

| Část | Chování při nedostupném Redisu | Proč |
|---|---|---|
| Příchozí rychlost | **fail-open s lokálním bucketem** v paměti podu se stejnými parametry. Efektivní limit uživatele je nejvýš počet podů krát politika (v prod nejvýš 6) | kvóta dál brzdí zjevné zahlcení, CRM běží |
| Příchozí denní strop | beze změny, je v Postgresu | denní strop je bezpečnostní kontrola, Postgres je pro API nutný |
| Odchozí realtime | lokální bucket s kapacitou `realtime podíl / maxReplicas` a lokální čekání podle `Retry-After` | interaktivní akce fungují, překročení limitu zdroje vrátí 429, kterou brána obslouží |
| Odchozí bulk | **fail-closed**: brána vrátí „počkej“ a úloha skončí bez chyby, další běh to zkusí znovu | úlohy nic neztratí (inbox, kurzor, delta), bez sdíleného stavu by bulk z více podů mohl vyčerpat limit zdroje a tím i realtime |
| Odchozí souběh | lokální semafor s hodnotou 1 na pod | s 4 pody nejvýš 4 souběžná volání na schránku Graph |

Jak se výpadek pozná: časový limit příkazu Redisu 50 ms, po pěti chybách za sebou jistič na 5 s Redis přeskakuje a pak ho zkusí jedním požadavkem. Latence API tak při výpadku nevzroste o časové limity. Sonda `/readyz` na Redisu nezávisí, jinak by výpadek Redisu označil všechny pody za nepřipravené. Výpadek hlásí metrika a alert (3.9).

[POTVRDIT] D-K5. Zamítnuté varianty: fail-closed (Redis by snižoval SLO), fail-open bez lokálního bucketu (během výpadku žádná ochrana).

### 3.6 Odpověď 429 a hlavičky

- **Místo v obsluze.** Kontrola příchozí kvóty běží hned po úspěšném ověření tokenu (`app.ts:338`) a před načtením principála, `users.touch`, autorizací a auditem 403. Omezí tak i opakované odmítnuté požadavky, které dnes zapisují audit (2.1). Uživatel bez oprávnění, který překročí limit, dostane 429 místo 403. Odmítnutí 403 v rámci limitu se audituje dál podle ADR-149.
- **Idempotence.** 429 vzniká před rezervací klíče idempotence, stejně jako 503 `module-disabled` (`app.ts:343-345`). Opakování se stejným `Idempotency-Key` po čekání projde jako nový požadavek. Kontrakt to uvede v popisu odpovědi.
- **Tělo.** Problem s typem `rate-limited`, přeložený `title` a `detail` z klíčů `api.platform.limit_prekrocen` a `api.platform.limit_prekrocen_detail` s parametrem počtu sekund (ADR-110). Bez názvu klíče kvóty a bez hodnot limitu.
- **Retry-After.** Vždy, v celých sekundách, zaokrouhleno nahoru, nejméně 1. U denního stropu počet sekund do půlnoci v `company_timezone`.
- **Hlavičky limitů** [POTVRDIT] D-K6:

| Varianta | Popis | Pro | Proti |
|---|---|---|---|
| A, doporučeno | jen `Retry-After` u 429 | stabilní standard HTTP, UI nic dalšího nepotřebuje, nic neprozrazuje | klient nevidí zbývající kapacitu předem |
| B | `RateLimit-Policy` a `RateLimit` podle draft-ietf-httpapi-ratelimit-headers-12 | budoucí standard s pooly a cenou | je to Internet-Draft, ne RFC, a tvar se mezi verzemi měnil (kapitola 15). Změna draftu by znamenala novou verzi kontraktu |
| C | `X-RateLimit-Limit`, `-Remaining`, `-Reset` | rozšířená konvence | nestandardní, s draftem nekompatibilní |

Doporučení A pro F1. Až bude RFC, přidá se B jako aditivní změna kontraktu.

- **Chování UI** (Dev C): při 429 hláška s počtem sekund z klíče `web.chyba.limit_prekrocen`, tlačítko akce zakázané do konce čekání. GET se jednou automaticky zopakuje po `Retry-After`, pokud je nejvýš 5 s. Zápisy se automaticky neopakují. Odpověď 503 `upstream-throttled` z 3.2 ukáže hlášku, že externí systém je přetížený.

### 3.7 Konfigurace jako politiky

Podle CLAUDE.md se pravidla, která se mohou měnit, nepíšou natvrdo. Rozdělení:

- **Politiky** (mění admin bez nasazení, audit, `settings.policies_changed`, zneplatnění cache přes pg_notify podle ADR-136): limity poolů, podíl realtime, rezerva pro jiné integrace zákazníka, denní stropy.
- **Katalog limitů externích systémů v kódu** (`apps/api/src/platform/outbound-limits.ts`) s odkazem na dokumentaci výrobce: Graph 10 000 za 600 s a 4 souběžné na schránku, DocuSign 3 000 za hodinu a 500 za 30 s na účet. Jsou to fakta o cizím API, ne pravidla firmy. Mění se se změnou adaptéru, takže patří k němu. Limity závislé na tarifu zákazníka se neodhadují, adaptér je čte z hlaviček zdroje (HubSpot, Salesforce).
- **Konfigurace prostředí:** adresa a tajemství Redisu, seznam klientů poolu realtime.

Navržené politiky v `PolicySet` (všechny `x-policy-evaluation: { mode: current }`, čtou se při každém rozhodnutí přes cache politik):

| Politika | Typ a rozsah | x-default | Popis |
|---|---|---|---|
| `api_quota_realtime_per_minute` | integer 60 až 6000 | 600 | doplňování bucketu uživatele v poolu realtime za minutu |
| `api_quota_realtime_burst` | integer 10 až 1000 | 120 | kapacita bucketu realtime, kolik požadavků projde naráz |
| `api_quota_bulk_per_minute` | integer 10 až 6000 | 120 | doplňování bucketu uživatele v poolu bulk |
| `api_quota_bulk_burst` | integer 5 až 1000 | 30 | kapacita bucketu bulk |
| `outbound_realtime_reserve_percent` | integer 0 až 80 | 20 | podíl limitu externího systému, který bulk nechá realtime |
| `outbound_partner_reserve_percent` | integer 0 až 50 | 10 | podíl limitu externího systému, který CRM nechá jiným integracím zákazníka, nahrazuje proměnnou `IMPORT_RATE_RESERVE` [POTVRDIT] D-K11 |
| `mail_body_daily_limit_per_user` | integer 1 až 10000 | 200 | denní strop zobrazení plného těla e-mailu na uživatele (ADR-27) [POTVRDIT] D-K10 |

Výchozí hodnoty pro realtime vychází z odhadu, že stránka záznamu v UI pošle 5 až 15 požadavků a aktivní uživatel jich nepošle víc než desítky za minutu. 600 za minutu s nárazem 120 nechává desetinásobnou rezervu a zastaví jen smyčku nebo skript. Ověří je výkonový test X1 a provoz pilotu [POTVRDIT] D-K4.

Kapacita bucketu musí být aspoň nejvyšší váha operace (3.3). Politika s menší hodnotou vrátí 422, kontrolu dělá validace politik v modulu settings.

`min_remaining_api_requests` u Salesforce zůstává v rozsahu běhu (kontrakt v1.28), protože ADR-160 a C7 ho určily pro běh, ne pro firmu.

### 3.8 Brána odchozích volání

Nový platformní prvek `apps/api/src/platform/outbound.ts` s portem podle ADR-139:

- `acquire(systém, rozsah, pool, cena)` vrátí povolení, nebo dobu čekání. Pro realtime s horní mezí čekání (3.2).
- `observe(systém, rozsah, odpověď)` přečte `Retry-After` u 429 a 503 a zapíše sdílené čekání. Přečte hlášení zbývající kapacity zdroje (HubSpot `X-HubSpot-RateLimit-Remaining`, DocuSign `x-ratelimit-remaining`, Salesforce `Sforce-Limit-Info`) a při poklesu pod `outbound_partner_reserve_percent` posune čekání bulk na konec okna zdroje.
- `outboundFetch` spojí `acquire`, semafor, `fetch` s časovým limitem, `observe`, metriky a zvýšení denního čítače po dávkách. Je to jediné místo, kde moduly konektorů volají síť. Architektonický test zakáže globální `fetch` v `apps/api/src/modules/**` mimo testy (ADR-37).
- Adaptéry HubSpot a Salesforce přejdou na `outboundFetch`. Jejich vlastní `notBefore` a čtení hlaviček se přesunou do `observe`. Chování opakování a kódy `SourceError` zůstanou. `IMPORT_RATE_RESERVE` zanikne podle D-K11.
- Konektory M365, ERP a DocuSign (B1 až B4) použijí bránu od začátku. Rozsah pro Graph je schránka (id uživatele CRM), pro DocuSign účet, pro ERP instance, pro import zdroj.
- Kód `throttled` u schránky (`crm-openapi-v1.28.yaml:1684`) znamená, že bulk synchronizace schránky čeká na sdílené `Retry-After` déle než 15 minut. Popis doplní kontrakt v1.29.

### 3.9 Metriky a alerty

Metriky bez osobních údajů a bez štítku uživatele (kardinalita, ADR-61):

| Metrika | Typ a štítky | Význam |
|---|---|---|
| `crm_quota_decisions_total` | counter, `pool`, `result` (allowed, limited, local) | rozhodnutí příchozí kvóty, `local` při obchvatu Redisu |
| `crm_quota_backend_up` | gauge | 1 když jistič Redisu je zavřený |
| `crm_quota_backend_errors_total` | counter, `kind` (timeout, connection, script) | chyby Redisu |
| `crm_quota_check_duration_seconds` | histogram | latence kontroly, cíl p99 pod 5 ms |
| `crm_quota_daily_limited_total` | counter, `quota` | odmítnutí denním stropem |
| `crm_outbound_requests_total` | counter, `system`, `pool`, `status_class` | odchozí volání |
| `crm_outbound_throttled_total` | counter, `system`, `source` (local, remote) | čekání na vlastní bucket a 429 od zdroje |
| `crm_outbound_wait_seconds` | histogram, `system`, `pool` | doba čekání na token |
| `crm_outbound_daily_usage` | gauge, `system` | dnešní spotřeba z Postgresu přes `gauges` registru |

Alerty do `deploy/base/prometheusrule.yaml`, postup v novém `docs/provoz/kvoty.md`:

| Alert | Podmínka | Závažnost |
|---|---|---|
| `CrmQuotaBackendDown` | `min(crm_quota_backend_up) == 0` 5 minut | warning, kvóty běží lokálně |
| `CrmQuotaLimitedHigh` | podíl `limited` v poolu realtime nad 1 % 15 minut | warning, limit je nízký nebo běží smyčka v UI |
| `CrmOutboundRemoteThrottled` | `rate(crm_outbound_throttled_total{source="remote"}[15m]) > 0` 30 minut | warning, zdroj nás brzdí, rezerva nestačí |
| `CrmOutboundRealtimeWait` | p95 `crm_outbound_wait_seconds{pool="realtime"}` nad 1 s 15 minut | warning, uživatelé čekají na externí systém |

Otevřený bod z CLAUDE.md platí i tady: alert platí jen tehdy, když Prometheus v clusteru čte PrometheusRule (D11 v `docs/plan/zadani/README.md`).

Audit: 429 se neaudituje, protože by audit zahltil právě ten, kdo zahlcuje. První odmítnutí denním stropem za den a uživatele se zapíše do auditu jako `quota.daily_exceeded` s operací a id korelace, protože u čtení těl e-mailů jde o bezpečnostně významnou událost [POTVRDIT] D-K13.

### 3.10 Redis v nasazení

**Implementace serveru** [POTVRDIT] D-K7:

| Varianta | Licence | Poznámka |
|---|---|---|
| A, doporučeno: Valkey 9.2 | BSD 3-Clause, projekt Linux Foundation | poslední stabilní 9.2.2 z 9. 12. 2026, image `valkey/valkey:9.2`, spravovaná služba u AWS a Google Cloud. Kompatibilní s příkazy, které návrh používá (`EVALSHA`, `TIME`, hash, seřazená množina) |
| B: Redis Open Source 8.x | volba RSALv2, SSPLv1 nebo AGPLv3 | poslední vydání 8.12 z listopadu 2026. AGPLv3 pro neupravený interní server nevadí, ale každá úprava nebo nabídka jako služby otevírá licenční otázky, které by posuzoval právník |
| C: spravovaná služba poskytovatele clusteru | podle poskytovatele | volba podle toho, kde cluster běží, to repozitář nezná |

Doporučení A, protože licence nevyžaduje posouzení a stejný server nabízí spravované služby i obraz pro cluster.

**Kde běží** [POTVRDIT] D-K8. Doporučení: provoz nasadí Valkey ve vlastním namespace `crm-redis` (stejně jako Postgres v `crm-database`), nebo použije spravovanou službu. Repozitář CRM obsahuje jen stranu API: tajemství, NetworkPolicy a konfiguraci. Požadavky na instanci:

- jedna instance bez persistence (stav kvót je dočasný a jeho ztráta znamená jen plné buckety), `maxmemory` 256 MiB s politikou `allkeys-lru`, samostatná instance jen pro kvóty,
- TLS (`rediss://`) s certifikátem od provozu, CA v tajemství, ověření jména serveru zapnuté,
- uživatel ACL `crm-api` jen s prefixem `crm:q:*` a příkazy, které návrh potřebuje (`EVALSHA`, `EVAL`, `SCRIPT LOAD`, `PING`, `HELLO`, `CLIENT SETNAME`), výchozí uživatel vypnutý [OVĚŘIT přesné kategorie ACL ve zvolené verzi],
- Pod Security restricted, běh bez rootu, souborový systém jen pro čtení s `emptyDir` pro pracovní adresář, obraz připnutý digestem,
- dostupnost: jedna replika stačí díky fail-open (3.5), restart podu kvóty jen vynuluje.

**Strana API v repozitáři:**

- `deploy/base/externalsecret.yaml`: do tajemství `crm-api` klíče `REDIS_URL` (s uživatelem a heslem) a `REDIS_CA` z `crm/redis` ve správci klíčů s rotací (ADR-30). Heslo nikdy v gitu ani v overlay.
- `deploy/base/networkpolicy.yaml`: egress z `crm-api` do namespace `crm-redis` na port 6379. Při spravované službě overlay nahradí cíl rozsahem adres služby.
- `deploy/base/deployment.yaml`: proměnné `QUOTA_REALTIME_CLIENTS` a připojení CA.
- Bez `REDIS_URL` API nenaběhne v prostředí s `CRM_DB_ENVIRONMENT` staging nebo prod. Ve vývoji a testech bez Redisu běží jen lokální bucket a start to zaloguje. Tichý fail-open kvůli chybějící konfiguraci v produkci by byl obezlička.

**Klient Node** [POTVRDIT] D-K9: doporučení `redis` (node-redis) 6.x, aktuálně 6.4.0 z 23. 11. 2026, minimum Node.js 20. README ioredis sám doporučuje node-redis pro nové projekty a ioredis udržuje jen podle možností (kapitola 15). ioredis 6.2.0 je alternativa. Valkey GLIDE zamítnut kvůli nativní knihovně v obrazu. Kompatibilitu node-redis s Valkey ověří integrační testy proti stejnému obrazu jako v prostředí, Valkey ji výslovně negarantuje [OVĚŘIT].

### 3.11 Lokální prostředí a CI

- `compose.yaml`: služba `redis` (Valkey s digestem) vedle `postgres` a `s3` pro `docker compose up -d`, port 6379 jen na 127.0.0.1. Služba `local-redis` v profilu `local` s heslem z `.env.local`, které generuje `tools/local/up.sh`, a `local-api` s `REDIS_URL`. TLS lokálně není, protože síť je jen lokální, a `docs/provoz/lokalni-prostredi.md` to uvede.
- `.github/workflows/ci.yml`: servisní kontejner Valkey v úloze api se stejným digestem, proměnná `TEST_REDIS_URL`. Úloha web se nemění.
- Testy, které potřebují Redis, bez `TEST_REDIS_URL` selžou, nepřeskočí se, stejně jako testy bez `TEST_DATABASE_URL`.
- Ukázka UI bez backendu (`pnpm --filter @crm/web demo`) dostane v testovacím API v paměti možnost vrátit 429, aby test v prohlížeči ověřil hlášku.

---

## 4. Změny po souborech

| Soubor | Změna | Část |
|---|---|---|
| `apps/api/package.json` | závislost `redis` 6.x s pevnou verzí | K1 |
| `apps/api/src/platform/quota.ts` (nový) | klient Redisu s časovým limitem a jističem, skripty Lua, lokální bucket, rozhodnutí příchozí kvóty, čtení politik | K1 |
| `apps/api/src/platform/quota-daily.ts` (nový) | atomické zvýšení denního čítače se stropem v transakci volajícího, den podle `company_timezone` | K1 |
| `apps/api/src/platform/auth.ts` | `User` nese `clientId` z `azp` | K1 |
| `apps/api/src/app.ts` | kontrola kvóty po `authenticate` (`:338`) a před `principal` (`:339`), 429 přes `problems.rateLimited(sekundy)` | K1 |
| `apps/api/src/platform/problem.ts` | typ `rate-limited` a `upstream-throttled` s hlavičkou `Retry-After` | K1, K2 |
| `apps/api/src/platform/contract.ts` | čtení `x-quota-cost` s kontrolou hodnot při startu | K1 |
| `apps/api/src/platform/config.ts` | `REDIS_URL`, `REDIS_CA`, `QUOTA_REALTIME_CLIENTS`, povinnost Redisu ve staging a prod, odebrání `IMPORT_RATE_RESERVE` podle D-K11 | K1, K2 |
| `apps/api/src/platform/metrics.ts` | metriky z 3.9 | K1, K2 |
| `apps/api/src/platform/scheduler.ts` | úklid `platform.quota_daily_usage` v `platform.housekeeping` | K1 |
| `apps/api/src/modules/settings/` | validace nových politik včetně vztahu kapacity a nejvyšší váhy | K1 |
| `apps/api/src/modules/activities/` | denní strop v `getEmailBody` podle D-K10 (zatím bez Graph, strop platí i pro náhradu) | K1 |
| `apps/api/src/platform/outbound.ts`, `outbound-limits.ts` (nové) | brána odchozích volání, semafor, sdílené Retry-After, katalog limitů systémů | K2 |
| `apps/api/src/modules/import/adapters/hubspot.ts`, `salesforce.ts` | přechod na `outboundFetch`, odebrání vlastního `notBefore` | K2 |
| `apps/api/test/architecture.test.ts` | každá operace mimo inbound deklaruje 429, globální `fetch` v modulech zakázán, klient Redisu jen v platformě | K1, K2 |
| `apps/web/src/api/client.ts` a obrazovka chyb | obsluha 429 a 503 `upstream-throttled` | K1 (Dev C) |
| `i18n/messages/cs-CZ.json` | klíče `api.platform.limit_prekrocen`, `api.platform.limit_prekrocen_detail`, `api.platform.externi_system_pretizen`, `web.chyba.limit_prekrocen` | K1 |
| `compose.yaml`, `tools/local/up.sh`, `.github/workflows/ci.yml` | Valkey pro testy a lokální prostředí | K1 |
| `deploy/base/externalsecret.yaml`, `networkpolicy.yaml`, `deployment.yaml`, `prometheusrule.yaml` | strana API v nasazení a alerty | K1 |
| `docs/provoz/kvoty.md` (nový) | postup při alertech, změna limitů, výpadek Redisu, požadavky na instanci pro provoz | K1 |
| `docs/architektura/registr-modulu.md`, `docs/data/datovy-model.md`, `docs/bezpecnost/threat-model.md` (T33, O10), `CLAUDE.md` | aktualizace po implementaci | K1, K2 |

---

## 5. Migrace

- `apps/api/migrations/platform/0014_quota_daily_usage.sql`: tabulka `platform.quota_daily_usage` z 3.4, aditivní. Číslo souboru podle stavu main při implementaci. Práva role API nastaví `grantRuntime` stejně jako u ostatních tabulek (`apps/api/src/platform/migrate.ts:147`), DELETE potřebuje úklid v `platform.housekeeping`, výjimka jako u auditu (`:156`) není potřeba.
- Žádná jiná migrace. Redis nemá schéma.

---

## 6. Změny kontraktu v1.29

Nový soubor `docs/api/crm-openapi-v1.29.yaml`, v1.28 zůstává jako historický. Validace přes `openapi-spec-validator`, nulovatelnost jako `type: [..., 'null']`. Pokud mezitím vznikne v1.29 v jiné větvi, verze se posune.

1. `info.description`: řádek „Verze 1.29“ s odkazem na nový ADR kvót a odstavec Kvóty: klíč uživatele a pool podle klienta, 429 před rezervací klíče idempotence, `Retry-After` v sekundách, webhooky na hostu inbound bez kvóty.
2. `RateLimited`: popis s typem `rate-limited`, informací, že operace nic nezměnila a klíč idempotence se nerezervoval. `RetryAfter` dostane `minimum: 1` a popis jednotky.
3. Nová odpověď `UpstreamThrottled` (503, typ `upstream-throttled`, `Retry-After`) u operací, které volají externí systém v požadavku: `getEmailBody`, `setMailbox`, `requestSignature`, `replaceDealLineItems` a další podle B1 až B4.
4. Odpověď `'429': { $ref: '#/components/responses/RateLimited' }` u všech operací mimo inbound. Hlídá ji architektonický test.
5. Rozšíření `x-quota-cost` u operací z 3.3 a jeho popis v úvodu kontraktu vedle `x-required-permissions` (D-K3).
6. Politiky z 3.7 v `PolicySet` s `x-default` a `x-policy-evaluation`.
7. Popis `Mailbox.error_code` hodnoty `throttled` podle 3.8.

Frontend přegeneruje typy (`pnpm --filter @crm/web gen:api`).

---

## 7. Události

Žádná nová událost. Kvóta není doménová změna a události 429 by zahltily outbox. Změny politik už publikuje `settings.policies_changed` (ADR-62). Katalog `docs/events` se nemění.

---

## 8. Testy

Integrační proti skutečnému Valkey (`TEST_REDIS_URL`):

- skript bucketu: 200 souběžných požadavků z několika klientů při kapacitě 50 povolí právě 50, žádný token se neutratí dvakrát,
- doplňování podle času serveru: po čekání se doplní odpovídající počet tokenů s tolerancí, test nepodvrhuje čas ani parametrem skriptu,
- snížení kapacity politikou ořízne uložené tokeny, zvýšení platí od dalšího požadavku,
- váha operace odečte víc tokenů a operace dražší než kapacita je při startu odmítnutá,
- semafor: pátý souběžný držitel čeká, pád držitele uvolní místo po lease,
- sdílené `Retry-After`: odpověď 429 v jedné instanci brány zastaví `acquire` v druhé instanci, kratší `Retry-After` čekání nezkrátí,
- výpadek Redisu (adresa na zavřený port): rozhodnutí přejde na lokální bucket do 50 ms, metrika `crm_quota_backend_up` je 0, bulk `acquire` vrátí čekání, po obnovení se jistič zavře,
- `/readyz` vrací 200 i bez Redisu.

API (`apps/api/test`):

- překročení vrátí 429, typ `rate-limited`, `Retry-After` nejméně 1, přeložený text, bez zápisu do databáze a bez auditu,
- 429 přijde i uživateli bez oprávnění dřív než 403, odmítnutí 403 v rámci limitu se audituje,
- opakování se stejným `Idempotency-Key` po 429 projde jako nový požadavek,
- klient `crm-web` čerpá z poolu realtime, jiný klient a token bez `azp` z poolu bulk, vyčerpání bulk neovlivní realtime téhož uživatele,
- denní strop `getEmailBody`: strop politiky projde, další vrátí 429 s `Retry-After` do půlnoci v `company_timezone`, rollback operace čítač nezvýší, první překročení za den zapíše `quota.daily_exceeded`,
- změna politiky se projeví do 60 s v obou instancích aplikace (ADR-136),
- architektonický test: 429 u všech operací mimo inbound, `fetch` jen v platformě, klient Redisu jen v `platform/quota.ts` a `platform/outbound.ts`.

Adaptéry importu (K2): stávající testy HubSpot a Salesforce projdou beze změny očekávání. Nový test rezervy `outbound_partner_reserve_percent` nahradí test `rateReserve`.

Web (Dev C): komponentový test hlášky 429 a zakázané akce, test v prohlížeči nad ukázkou s 429.

---

## 9. Kritéria přijetí

1. Kontrakt v1.29 projde validátorem a všechny operace mimo inbound deklarují 429.
2. `pnpm -r typecheck` a `pnpm -r test` projdou v CI se servisním kontejnerem Valkey.
3. Uživatel, který pošle víc požadavků, než dovoluje politika, dostane 429 s `Retry-After` a ostatní uživatelé v tu chvíli pracují bez odmítnutí.
4. Změna limitu přes `/v1/settings/policies` platí do 60 s bez nasazení a je v auditu.
5. Zastavení Redisu ve staging nezpůsobí žádnou chybu 5xx ani nepřipravený pod, alert `CrmQuotaBackendDown` se spustí a po obnovení zhasne.
6. Bulk úloha při vyčerpání podílu nechá realtime volání projít bez čekání delšího než 2 s (ověří K2 test brány a ve staging B4).
7. V gitu není heslo ani adresa Redisu s heslem, tajemství je ve správci klíčů a API v prod bez `REDIS_URL` nenaběhne.
8. Runbook `docs/provoz/kvoty.md` popisuje každý alert z 3.9 a požadavky na instanci pro provoz.

---

## 10. Rizika

| Riziko | Dopad | Opatření |
|---|---|---|
| Výchozí limity jsou bez měření | Příliš nízké zablokují práci v pilotu, příliš vysoké nic nechrání | Měřit v X1 (výkonový test), alert `CrmQuotaLimitedHigh`, změna politikou bez nasazení |
| Lokální bucket při výpadku Redisu násobí limit počtem podů | Během výpadku slabší ochrana | Výpadek je krátký a hlášený alertem, kvóta chrání dostupnost, ne data |
| node-redis nemá výslovně garantovanou kompatibilitu s Valkey | Chyba po aktualizaci serveru | Integrační testy proti stejnému obrazu, digest obrazu se mění jen PR s testy |
| Uživatelé za jedním účtem nebo sdílený účet služby | Sdílí bucket a navzájem se brzdí | Účty služeb jen přes vlastní klienty v Terraformu (ADR-90), pool bulk |
| Limity externích systémů se změní bez oznámení | Brána pustí víc, než zdroj dovolí | Brána vždy respektuje 429 a `Retry-After` zdroje, katalog limitů je jen horní mez |
| Odhad je vyšší než 4 až 7 MD v plánu | Posun A5 nebo B4 | Rozdělení na K1 a K2, K2 snižuje práci v B4 o throttling Graph |
| Souběh s jinými větvemi o čísla ADR a verze kontraktu | Konflikt při slučování | Čísla přidělí vlastník při zápisu |
| ingress podle IP není součástí A5 | Zahlcení neověřenými požadavky dál omezuje jen HPA | Úkol pro provoz a A6, D-K12 |

---

## 11. Externí předpoklady

- Provoz zajistí Valkey (nebo zvolenou variantu D-K7) v každém prostředí s TLS, uživatelem ACL a tajemstvím `crm/redis` ve správci klíčů (plán do pilotu, A5 „Redis v prostředí zajistí provoz“).
- Volba síťového řešení pro egress podle FQDN (D4) se kvót týká jen u spravované služby mimo cluster.
- Ověření, že Prometheus čte PrometheusRule (D11).
- Specifikace limitů API ERP (bod 5 plánu).

---

## 12. Rozhodnutí vlastníka

| Id | Rozhodnutí | Varianty | Doporučení |
|---|---|---|---|
| D-K1 | Rozsah A5 | a) jen příchozí, odchozí s B4. b) příchozí i odchozí, rozdělené na K1 a K2. c) jen odchozí | b), K1 v S3 jako A5, K2 před B4 |
| D-K2 | Klíč příchozí kvóty | a) uživatel a pool podle klienta `azp`. b) role. c) IP. d) operace | a) |
| D-K3 | Váhy operací | a) všechno stojí 1. b) rozšíření `x-quota-cost` s cenou u několika drahých operací. c) samostatný bucket na operaci | b) s cenami z 3.3 |
| D-K4 | Výchozí limity | hodnoty z 3.7 a horní mez čekání realtime 2 s | přijmout jako start, upravit po X1 |
| D-K5 | Výpadek Redisu | a) fail-open s lokálním bucketem, bulk odchozí fail-closed. b) fail-closed. c) fail-open bez limitu | a) |
| D-K6 | Hlavičky limitů | a) jen `Retry-After`. b) draft IETF `RateLimit`. c) `X-RateLimit-*` | a) |
| D-K7 | Server | a) Valkey 9.2. b) Redis 8.x. c) spravovaná služba | a), spravovaná Valkey, pokud ji poskytovatel clusteru nabízí |
| D-K8 | Kde Redis běží | a) provoz ve vlastním namespace nebo spravovaná služba, repozitář jen strana API. b) manifesty Redisu v `deploy/` repozitáře CRM | a), stejně jako Postgres |
| D-K9 | Klient Node | a) node-redis 6.x. b) ioredis 6.x. c) Valkey GLIDE | a) |
| D-K10 | Denní strop čtení plného těla e-mailu | a) ano, politika s výchozí hodnotou 200. b) ne | a), doplňuje logování přístupu z ADR-27 |
| D-K11 | Rezerva pro jiné integrace zákazníka | a) politika `outbound_partner_reserve_percent` místo `IMPORT_RATE_RESERVE`. b) ponechat proměnnou prostředí | a), pravidlo, které se může měnit, nepatří do proměnné |
| D-K12 | Webhooky na hostu inbound | a) bez kvóty v aplikaci, ochrana na ingressu. b) kvóta podle zdroje | a), ADR-155 |
| D-K13 | Audit kvót | a) jen první překročení denního stropu za den. b) každé 429. c) nic | a) |

---

## 13. Návrh textu ADR

Číslo přidělí vlastník při zápisu do registru, v době přípravy je poslední ADR-160. Text předpokládá přijetí všech doporučení z kapitoly 12.

> **ADR-1xx | Architektura | Kvóty.** Upřesňuje CLAUDE.md (Kvóty: token bucket v Redisu, denní čítače v Postgresu, oddělené pooly realtime a bulk). (1) Příchozí kvóta je token bucket na uživatele podle `sub` tokenu ve dvou poolech. Pool realtime patří veřejnému klientovi webu, pool bulk každému jinému klientovi a tokenu bez `azp`. Kontrola běží hned po ověření tokenu, před autorizací a auditem 403, a 429 vzniká před rezervací klíče idempotence. Operace mají cenu podle rozšíření kontraktu `x-quota-cost`, výchozí 1. Webhooky na hostu inbound se v aplikaci nekvótují, protože odmítnutí by vedlo ke ztrátě dat (ADR-155). (2) Odchozí volání do externích systémů jdou jen přes platformní bránu, která drží token bucket na systém a rozsah limitu, semafor souběhu a sdílené Retry-After zdroje pro všechny pody. Bulk smí vyčerpat jen část limitu podle politiky `outbound_realtime_reserve_percent`, realtime čerpá celý limit. Limity externích API jsou katalog v kódu s odkazem na dokumentaci výrobce, limity závislé na tarifu zákazníka se čtou z odpovědí zdroje. (3) Rozhodnutí v Redisu dělá skript Lua atomicky s časem serveru Redis. Server je Valkey bez persistence s TLS a uživatelem ACL, tajemství je ve správci klíčů. (4) Při výpadku Redisu příchozí kvóta pokračuje lokálním bucketem v podu a odchozí bulk čeká, protože kvóta chrání dostupnost, ne data, a Redis nesmí snižovat SLO 99,5 %. Sonda připravenosti na Redisu nezávisí. (5) Denní stropy a denní spotřeba jsou čítače v Postgresu v transakci operace, den podle `company_timezone`, protože nesmí zaniknout s restartem Redisu. Denní strop zobrazení plného těla e-mailu je politika `mail_body_daily_limit_per_user` a první překročení za den se audituje. (6) Limity poolů, podíly a stropy jsou politiky s `x-policy-evaluation` current. Proměnná `IMPORT_RATE_RESERVE` se nahrazuje politikou `outbound_partner_reserve_percent`. (7) Odpověď 429 nese jen `Retry-After`, hlavičky limitů podle draftu IETF se přidají až po vydání RFC. Zamítnuto: fail-closed při výpadku Redisu (výpadek Redisu by byl výpadkem CRM), kvóta podle role nebo IP (role neurčují nárok na výkon, za NAT sdílí IP všichni), limity v proměnných prostředí (změna by vyžadovala nasazení), Redis 8 pod trojí licencí (Valkey pod BSD nevyžaduje právní posouzení), funkce Redis místo skriptu (sdílený stav serveru mezi verzemi při rolling deploy).

---

## 14. Odhad

| Část | Práce | Kdo | Odhad MD |
|---|---|---|---|
| K1 | klient Redisu, skript bucketu, jistič a lokální bucket | Dev A | 1,5 až 2 |
| K1 | kontrola v `app.ts`, pooly, politiky a jejich validace, kontrakt v1.29, texty | Dev A | 1 až 1,5 |
| K1 | denní čítač, migrace, strop `getEmailBody`, úklid | Dev A | 0,5 až 1 |
| K1 | metriky, alerty, runbook, compose, CI, ExternalSecret, NetworkPolicy | Dev A | 0,5 až 1 |
| K1 | testy | Dev A | 1 až 1,5 |
| K1 | obsluha 429 v UI a test v prohlížeči | Dev C | 0,5 až 1 |
| K2 | brána odchozích volání, semafor, sdílené Retry-After, katalog limitů | Dev A | 1,5 až 2,5 |
| K2 | převod adaptérů HubSpot a Salesforce, politika rezervy | Dev A nebo Dev B | 1 až 1,5 |
| K2 | denní spotřeba a metriky odchozích volání | Dev A | 0,5 |
| K2 | testy | Dev A | 1 až 1,5 |

Součet K1: Dev A 4,5 až 7 MD, Dev C 0,5 až 1 MD. Součet K2: 4 až 6 MD. **Celkem 9 až 14 MD** (odhad). Plán do pilotu počítá s 4 až 7 MD pro A5, což odpovídá jen K1. K2 částečně nahrazuje throttling Graph, který je dnes v odhadu B4 (18 až 28 MD), takže čistý nárůst plánu je zhruba 2 až 5 MD. Při variantě D-K1 a) zůstane A5 na 4,5 až 7 MD a K2 se přesune do B4.

---

## 15. Zdroje a ověřené údaje

Ověřeno 21. 12. 2026:

- Microsoft Graph, limity služby Outlook: 10 000 požadavků za 10 minut, 4 souběžné požadavky a 150 MB nahrání za 5 minut, vše na kombinaci id aplikace a schránky. https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/includes/throttling-outlook.md
- Microsoft Graph, globální limit 130 000 požadavků za 10 s na aplikaci přes všechny tenanty a upozornění, že limity se mohou měnit. https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/concepts/throttling-limits.md
- Microsoft Graph, throttling: 429 s `Retry-After`, čekat celou dobu, protože Graph počítá spotřebu i během throttlingu, bez hlavičky exponenciální odstup, okamžité opakování se počítá do limitu, požadavky v dávce se posuzují jednotlivě. https://learn.microsoft.com/en-us/graph/throttling
- DocuSign eSignature: 3 000 volání za hodinu na účet v demo i produkci, 500 za 30 s, dotaz na stejný prostředek nejvýš jednou za 15 minut, hlavičky `x-ratelimit-*` a `x-burstlimit-*`. https://docusign.com/blog/developers/dsdev-from-the-trenches-api-rate-limits
- Redis Open Source od verze 8.0 pod volbou RSALv2, SSPLv1 nebo AGPLv3, jen AGPLv3 je licence open source schválená OSI. https://redis.io/legal/licenses/
- Redis Open Source, poslední vydání 8.12.0 z listopadu 2026. https://redis.io/docs/latest/operate/oss_and_stack/stack-with-enterprise/release-notes/redisce/
- Valkey, poslední stabilní 9.2.2 z 9. 12. 2026, obsahuje kód Redis pod BSD 3-Clause. https://valkey.io/download/
- Valkey 9.1 (19. 5. 2026), projekt Linux Foundation, automatické znovunačtení certifikátů TLS a ACL na úrovni databáze. https://www.linuxfoundation.org/press/valkey-enhances-efficiency-security-and-modular-performance-with-9.1-release-and-new-ecosystem-integrations
- ioredis: údržba podle možností, pro nové projekty doporučuje node-redis, řada 6.x vyžaduje Node.js 20. https://cdn.jsdelivr.net/npm/ioredis@6.1.0/README.md a https://github.com/redis/ioredis/pull/1878
- npm registr: `redis` 6.4.0 (23. 11. 2026), `ioredis` 6.2.0 (14. 12. 2026). https://registry.npmjs.org/redis a https://registry.npmjs.org/ioredis
- node-redis 6.0: minimum Node.js 20. https://github.com/redis/node-redis/releases
- Redis, token bucket se skriptem Lua: atomicita přes `EVAL` a `EVALSHA`, čas serveru přes `TIME` ve skriptu proti rozdílu hodin aplikačních serverů, hash tagy pro cluster, rozhodnutí fail-open nebo fail-closed nechává na aplikaci. https://redis.io/docs/latest/develop/use-cases/rate-limiter/nodejs/
- IETF draft-ietf-httpapi-ratelimit-headers-12 (20. 11. 2026): pole `RateLimit-Policy`, `RateLimit` a `RateLimit-Partition`, stále Internet-Draft, `Retry-After` má přednost. https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/
- Stripe, Scaling your API with rate limiters: token bucket v Redisu na uživatele, rezerva kapacity pro kritické požadavky, limiter při chybě nebo výpadku Redisu fail-open. https://stripe.com/blog/rate-limiters

Neověřené údaje k ověření při implementaci:

- přesné kategorie a příkazy ACL potřebné pro node-redis 6.x ve zvolené verzi Valkey,
- spuštění obrazu `valkey/valkey` pod Pod Security restricted bez rootu a se souborovým systémem jen pro čtení,
- kompatibilita node-redis 6.x s Valkey 9.2 (testy),
- limity API ERP (bod 5 plánu),
- tag a digest obrazu Valkey a verze klienta v den implementace.
