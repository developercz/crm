# Lokální prostředí pro ruční průchod UI

Celé CRM na jednom počítači s přihlášením přes Keycloak a realistickými testovacími daty. Slouží k ručnímu proklikání UI podle `docs/plan/testovaci-scenare-ui.md`. Není to vývojový režim s rychlou obnovou kódu (ten je `pnpm --filter @crm/web dev` s API na portu 8080) ani ukázka bez backendu (`pnpm --filter @crm/web demo`).

API běží se všemi kontrolami jako v clusteru: přihlášení přes Keycloak s PKCE, odmítnutí tokenu delšího než 300 s (ADR-156), oprávnění z katalogu v kontraktu (ADR-56), synchronizace stavu uživatelů z Keycloaku (ADR-138), role API bez práv ke schématu (ADR-131). Režim bez přihlášení neexistuje.

## Požadavky

- Mac s Apple Silicon nebo Intel, nebo Linux. Všechny image jsou multi-arch včetně arm64.
- Docker Desktop 4.x s docker compose v2, spuštěný. Pro Docker Desktop aspoň 6 GB paměti (Keycloak a dva buildy Node).
- Volné porty 8080, 8081, 8082 a 5433 na 127.0.0.1. Skript je zkontroluje a obsazený port ohlásí.
- `openssl` pro generování hesel (na macOS je součástí systému).
- Pro ověřovací průchod v prohlížeči navíc Node.js 26 a pnpm 12.23.0 (`npm install -g pnpm@12.23.0`).

## Spuštění

```bash
tools/local/up.sh
```

Skript při prvním běhu:

1. Ověří Docker a volné porty.
2. Vygeneruje náhodná hesla a tajemství klientů do `.env.local` v kořeni repozitáře, včetně oddělených tajemství zapisovače a čtenáře deníku výmazů (ADR-148). Soubor je v `.gitignore` a skript při dalších bězích existující hodnoty nemění, jen doplní tajemství, které v souboru chybí, například po aktualizaci repozitáře (ADR-30).
3. Dosadí tajemství do šablony realmu `tools/local/keycloak/crm-realm.template.json`. Výsledek je v `tools/local/.generated/crm-realm.json`, také mimo git.
4. Spustí `docker compose --profile local up -d --build` se službami lokálního prostředí a počká na zdraví Keycloaku, API a webu.
5. Spustí seed testovacích dat přes API (`tools/local/src/seed.ts` v kontejneru Node).
6. Vypíše adresy, uživatele a heslo.

První běh trvá zhruba 5 až 10 minut (stažení image, build API a webu, inicializace Keycloaku). Další běhy jsou rychlé. Volby: `--no-seed` přeskočí seed, `--no-build` nesestavuje image znovu.

Ověřovací průchod v prohlížeči (přihlášení, hlavní obrazovky, fronta schvalování, právní kontrola na obchodu a ve frontě role legal u Lucie včetně posuzované smlouvy a prázdného seznamu obchodů, upozornění, nastavení včetně modulů a importu dat, chování po odpovědi 429 a nahrání přílohy z prohlížeče do úložiště):

```bash
pnpm install
pnpm --filter @crm/local exec playwright install chromium
pnpm --filter @crm/local smoke
```

Výsledek končí řádkem „Výsledek: 27 z 27 kontrol prošlo“. Heslo čte z `.env.local`. Každá chyba API nebo konzole prohlížeče včetně porušení CSP kontrolu shodí.

## Adresy

| Služba | Adresa | Poznámka |
|---|---|---|
| CRM | http://localhost:8080 | web a API na stejném původu, API pod `/v1` |
| Keycloak | http://localhost:8081 | realm `crm`, administrace http://localhost:8081/admin, uživatel `admin`, heslo `LOCAL_KEYCLOAK_ADMIN_PASSWORD` z `.env.local` |
| Úložiště příloh (S3Mock) | http://localhost:8082 | bucket `crm`, prohlížeč sem nahrává a stahuje předpodepsanou URL. Druhý bucket `crm-erasure-journal` je deník výmazů (ADR-148), prohlížeč do něj nepřistupuje |
| Postgres | 127.0.0.1:5433 | databáze `crm` (role `crm_owner` a `crm_app`) a `keycloak`, hesla v `.env.local` |
| Metriky API | jen uvnitř kontejneru, port 9000 | `tools/local/compose.sh exec local-api node -e "fetch('http://127.0.0.1:9000/metrics').then(r=>r.text()).then(console.log)"` (image API nemá shell ani curl, ADR-168) |

## Uživatelé a role

Heslo je pro všechny testovací uživatele stejné, `LOCAL_USER_PASSWORD` z `.env.local`, vypíše ho i `up.sh`. Role nese token z Keycloaku, oprávnění odvozuje CRM podle výchozího přiřazení v kontraktu (ADR-56). Rozsah dat podle ADR-104.

| Uživatel | Role | Tým a nadřízený | K čemu slouží |
|---|---|---|---|
| alena.adminova | admin | bez týmu | nastavení, výmaz, fronta role admin pro 3. úroveň slevy |
| bohumil.spravce | admin | bez týmu | druhá osoba pro schválení výmazu a citlivých oprávnění (ADR-59, ADR-78) |
| richard.reditel | manager | Vedení obchodu | nadřízený Markéty, 2. úroveň schválení slevy |
| marketa.manazerova | manager | Prodej Praha, nadřízený Richard | vedoucí týmu, 1. úroveň schválení slevy, vidí obchody týmu |
| ondrej.obchodnik | sales | Prodej Praha, nadřízená Markéta | obchodník, vidí jen vlastní záznamy |
| simona.prodejni | sales | Prodej Praha, nadřízená Markéta | druhá obchodnice |
| petr.technik | sales | Podpora prodeje, nadřízený Richard | pevný řešitel předprodeje v definici podprocesu |
| lucie.pravnikova | legal | Podpora prodeje, nadřízený Richard | posuzovatelka smluv, členka fronty role legal, která v pilotní definici právní kontroly řeší Posouzení i Podpis mimo CRM. Vlastní záznamy nemá, obchod a smlouvu vidí jen po dobu kontroly |
| radek.ctenar | readonly | bez týmu | jen čtení, ověření skrytých akcí |
| vera.servisni | service | bez týmu | servis bez přístupu k leadům a obchodním procesům |

Předprodejce má roli sales, protože katalog rolí v kontraktu samostatnou roli pro předprodej nemá a řešitel podprocesu potřebuje `crm:processes:write`. Právnička má jen výchozí roli legal pro posuzovatele smluv (ADR-174) s oprávněními `crm:processes:read`, `crm:processes:write`, citlivým `crm:processes:queue` (ADR-175), `crm:deals:read`, `crm:attachments:read` a `crm:users:read` a rozsahem vlastních záznamů. Seed uloží definici předprodeje s rolemi řešitelů z `docs/provoz/definice/predprodej-pilot.json`, takže Lucie se jako řešitelka předprodeje nenabízí. Firmy, kontakty, leady ani úkoly nevidí a po přihlášení začíná v Ke zpracování. Role uživatelů se v lokálním realmu mění v administraci Keycloaku, v ostatních prostředích jen přes Terraform (ADR-90). Prostředí založené před zavedením role legal má Lucii s rolí sales, protože Keycloak importuje realm jen při prvním startu. Seed pak právní kontrolu neposune a skončí chybou. Pomůže `tools/local/reset.sh`, nebo Lucii v administraci Keycloaku odebrat roli sales, přidat roli legal (roli legal nejdřív založit v Realm roles) a spustit seed znovu.

## Testovací data

Seed zakládá data výhradně přes API kontraktu, každý záznam jménem jeho vlastníka přihlášeného přes Keycloak. Druhý běh nic nezdvojí, protože každý krok nejdřív hledá existující záznam nebo stav.

- Týmy Prodej Praha, Podpora prodeje a Vedení obchodu, hierarchie s platností od 1. 1. aktuálního roku.
- Pipeline Prodej (tým Prodej Praha): Kvalifikace, Analýza potřeb, Nabídka (brána předprodej), Vyjednávání (brána schválení slevy), Smlouva (brána právní kontrola), Vyhráno, Prohráno. Pipeline z dřívějšího běhu seedu dostane brány podle současných dat. Pipeline Servisní smlouvy bez bran pro změnu pipeline.
- Definice podprocesů: předprodej s řešitelem Petr Technik a lhůtou 72 h, právní kontrola podle pilotní definice `docs/provoz/definice/pravni-kontrola-pilot.json` (Posouzení, Podpis mimo CRM, Dokončeno) s frontou role legal ve fázi Posouzení i Podpis mimo CRM bez pevného řešitele. Seed definici ukládá beze změny a obě fáze posune Lucie jako členka fronty legal, která obchod nevlastní (ADR-144, `docs/provoz/docusign-pilot.md`). Kontejner seedu má adresář s definicí připojený jen pro čtení.
- Pravidla slev: úroveň 1 od 10 % (přímý nadřízený), úroveň 2 od 20 % nebo od 200 000 CZK, 8 000 EUR, 34 000 PLN, 7 000 GBP či 9 000 USD (nadřízený nadřízeného), úroveň 3 od 30 % (fronta role admin).
- Měny obchodů: výchozí politika `allowed_currencies` má jen CZK a EUR, seed ji po uložení pravidel slev nastaví na CZK, EUR, PLN, GBP a USD, protože má obchody v PLN, GBP a USD (ADR-181). Přidat jde jen měnu staženého lístku ČNB, proto seed bez lístku nejdřív spustí ruční stažení kurzů za posledních 14 dní a počká na jeho dokončení. API k tomu potřebuje přístup na www.cnb.cz.
- Číselníky: výchozí položky a navíc důvod prohry „Nedostatek rozpočtu“ a důvod diskvalifikace „Mimo cílový segment“.
- 25 firem a 32 kontaktů ze seedu a další 3 firmy a kontakty z konverze leadů. Mezi nimi jedna duplicitní firma (stejný název po normalizaci) a jeden duplicitní kontakt (stejný e-mail), které čekají ve frontě Duplicity.
- 20 leadů: 6 nových (2 bez vlastníka), 5 kontaktovaných (jeden s běžícím předprodejem), 3 kvalifikované (jeden s dokončeným předprodejem), 3 diskvalifikované, 3 konvertované (jeden s přeneseným předprodejem).
- 21 obchodů: v Kvalifikaci, v Analýze s běžícím předprodejem, pozastavený do +30 dní, v Nabídce se schválením slevy čekajícím na 1. úrovni (Markéta), na 2. úrovni (Richard) a na 3. úrovni ve frontě role admin, ve Vyjednávání se schválenou slevou, ve Vyjednávání s běžící právní kontrolou smlouvy ve frontě role legal, dva vyhrané s dokončenou právní kontrolou, dva prohrané, jeden v pipeline Servisní smlouvy a tři z konverze leadů.
- 15 úkolů s termíny v minulosti i budoucnosti (jeden splněný), 12 aktivit k firmám a obchodům a úvodní hovory u kontaktovaných leadů.
- 4 přílohy (smlouvy u obchodů a prezentace u firmy Strojírny Bystřice a.s.).
- Uložené pohledy: soukromý pohled Ondřeje, sdílený pohled týmu Prodej Praha a soukromý pohled Simony.
- Upozornění: schvalovatelé mají upozornění na čekající schválení slevy. Admini mají po první synchronizaci upozornění „Uživatel … získal citlivé oprávnění, ověřte schválení“ u každého testovacího držitele citlivého oprávnění z realmu (ADR-90, ADR-165). Je to očekávané, realm role přiřadil bez schválení v CRM.
- Leady přechází do stavu Kontaktovaný až handlerem události po zapsaném hovoru (ADR-44). Seed na přechod čeká a stav ručně nemění.

## Zastavení a reset

```bash
tools/local/down.sh            # zastaví, data zůstanou
tools/local/up.sh              # spustí znovu
tools/local/reset.sh           # smaže kontejnery, databázi, Keycloak a přílohy a spustí vše znovu s čerstvými daty
tools/local/reset.sh -y --new-secrets   # bez dotazu a s novými hesly
```

Další příkazy docker compose jen přes `tools/local/compose.sh`, který předá tajemství z `.env.local`, například `tools/local/compose.sh logs -f local-api` nebo `tools/local/compose.sh ps`. Přímé `docker compose up` bez `--env-file .env.local` by služby vytvořilo znovu s prázdnými hesly.

Testovací použití compose zůstává beze změny: `docker compose up -d` spustí jen Postgres a S3Mock pro integrační testy na portech 5432 a 9090. S3Mock zakládá buckety `crm` a `crm-erasure-journal`, další buckety si integrační testy zakládají samy. Lokální prostředí s nimi nekoliduje.

Deník výmazů (ADR-148) lokálně zkontroluje `tools/local/compose.sh run --rm local-erasure-tools`, opakování výmazů po obnově `tools/local/compose.sh run --rm local-erasure-tools node dist/reapply-erasures-cli.js`. Postup a význam výstupu jsou v `docs/provoz/obnova-ze-zalohy.md`.

## Jak je to zapojené

| Služba compose | Co dělá |
|---|---|
| `local-postgres` | Postgres 16 se svazkem `crm-local-pg`. Inicializační skript `tools/local/postgres/init-crm.sh` založí role `crm_owner`, `crm_app`, `keycloak` a databáze `crm` a `keycloak` (ADR-131). |
| `local-s3` | S3Mock se svazkem `crm-local-s3` a buckety `crm` (přílohy) a `crm-erasure-journal` (deník výmazů, ADR-148). Podporuje kontrolní součty SHA-256 u PutObject a CopyObject (ADR-129) a CORS pro každý původ, takže prohlížeč nahrává přímo předpodepsanou URL (ADR-106). |
| `local-redis` | Valkey 9.2.2 pro kvóty (ADR-163) bez persistence a bez publikovaného portu, výchozí uživatel vypnutý, uživatel ACL `crm-api` jen s prefixem `crm:q:*` a příkazy skriptů kvót jako v clusteru. Heslo `LOCAL_REDIS_PASSWORD` vygeneruje do `.env.local` skript `tools/local/up.sh`, API ho dostane v `REDIS_URL`. TLS lokálně není, síť je jen lokální, v clusteru je `rediss://` (`docs/provoz/kvoty.md`). |
| `local-keycloak` | Keycloak 26.8.3 v režimu dev nad databází `keycloak`, při prvním startu importuje realm `crm`. Pevný hostname `http://localhost:8081` dává tokenům stejného vydavatele i při volání přes interní adresu. |
| `local-migrate` | Job migrací z image API pod `crm_owner` s `CRM_DB_ENVIRONMENT=dev` a `APP_DB_ROLE=crm_app`. Sestavuje image `crm-api:local`, ostatní služby s tímto image ho jen používají (`pull_policy: never`). |
| `local-api` | API z `Dockerfile` v distroless image bez shellu pod uživatelem 65532 (ADR-168), databázová role `crm_app`, kořen jen pro čtení, zápis jen do tmpfs `/tmp`, bez capabilities. Healthcheck volá `node -e` na `/readyz` portu 9000, příkazy jsou pole `["node", "dist/<skript>.js"]` bez shellu. Konfigurace odpovídá `deploy/base`: jedna replika (`API_MAX_REPLICAS=1`), token nejvýš 300 s, DocuSign demo a vypnutý, zdroje importu vypnuté, trasování bez adresy sběrače. JWKS a Admin API Keycloaku čte přes interní adresu `local-keycloak:8080`. Do deníku výmazů zapisuje klíčem zapisovače `local-erasure-journal-writer` s tajemstvím `LOCAL_ERASURE_JOURNAL_WRITER_SECRET`. |
| `local-erasure-tools` | Profil `tools`, spouští se jen příkazem `run`. Image API s klíčem čtenáře deníku `local-erasure-journal-reader` (`LOCAL_ERASURE_JOURNAL_READER_SECRET`) a klíčem příloh, bez klíče zapisovače, jako Job s tajemstvím `crm-erasure-tools` v clusteru. Výchozí příkaz je `erasure-journal verify`. |
| `local-api-egress` | nginx ve stejném síťovém jmenném prostoru jako API, přeposílá `localhost:8082` na S3Mock. API tak podepisuje předpodepsané URL na adresu, kterou zná prohlížeč. V clusteru tuto roli plní veřejné DNS jméno úložiště. |
| `local-web` | Web z `Dockerfile.web` beze změny image. Prostředí dodá `tools/local/web/nginx.conf` s proxy `/v1` na API (v clusteru ingress), `security.conf` s CSP pro Keycloak a úložiště a `config.json`. |
| `local-seed` | Node 26 spouští `tools/local/src/seed.ts` bez instalace závislostí (jen vestavěné moduly, typy z kontraktu se při běhu odstraní). |

Realm `crm` obsahuje veřejného klienta `crm-web` s PKCE S256 a přesměrováním na `http://localhost:8080/auth/callback`, důvěrného klienta `crm-user-status` jen s rolí `view-users` a výchozím scope `kc-admin-api` (ADR-138) a důvěrného klienta `crm-seed` s přímým udělením přístupu, který existuje jen v lokálním realmu. Přístupový token platí 300 s (ADR-152). Oba klienti s uživatelským přihlášením přidávají audienci `crm-api`.

Image jsou připnuté přes digest: Postgres a S3Mock stejně jako testovací služby, Keycloak `quay.io/keycloak/keycloak:26.8.3` (multi-arch index ověřený přes API quay.io 20. 12. 2026), Node a nginx stejně jako v `Dockerfile` a `Dockerfile.web`.

## Co je lokálně vypnuté nebo chybí

- Příchozí webhooky: `INBOUND_SOURCES` je prázdné, žádný zdroj není zapnutý (ADR-141). Cesty `/v1/inbound` na adrese CRM vrací 404 jako ingress v clusteru.
- M365, Google Workspace: konektory nejsou nasazené, časová osa nemá e-maily, plné tělo e-mailu nelze vyzkoušet.
- ERP: adaptér neexistuje. Produkty a položky obchodu nejsou k dispozici, sleva se zadává přes ceníkovou částku obchodu (ADR-64). Funkce margin_rules nejde zapnout (ADR-155).
- Import dat: `IMPORT_<ZDROJ>_ENABLED` ani tokeny lokálně nejsou. Nastavení › Import dat ukáže HubSpot i Salesforce jako „Vypnutý v nasazení“ a detail zdroje vysvětlí, že zapnutí spravuje provoz. Průchod importem jde v ukázce (`docs/plan/testovaci-scenare-ui.md`, scénář 16).
- DocuSign: konektor neexistuje (C3), `DOCUSIGN_ENVIRONMENT=demo` a `DOCUSIGN_ENABLED=false`. Právní kontrola běží podle definice bez fáze podpisu jako v pilotu. Definici s fází podpisu API odmítne s 422 a právní kontrolu podle ní s 409 (ADR-144).
- Kvóty běží proti `local-redis` bez TLS. Testovací uživatelé přihlášení přes web čerpají z poolu realtime (klient `crm-web`), seed přes klienta `crm-seed` z poolu bulk a po odpovědi 429 počká podle Retry-After. Výpadek Redisu jde vyzkoušet zastavením služby `local-redis` (`tools/local/compose.sh stop local-redis`), API dál odpovídá a kvóty běží lokálně. Skutečnou odpověď 429 v UI vyvolá snížení politik `api_quota_realtime_burst` na 10 a `api_quota_realtime_per_minute` na 60 a rychlé opakované načítání stránky (scénář 17).
- S3Mock klíče neověřuje. Oddělení klíčů deníku od klíče příloh a zápis bez mazání se lokálně nevyzkouší, ověřují se na úložišti ve staging (`docs/provoz/obnova-ze-zalohy.md`, část Úložiště).
- E-mailové notifikace z Keycloaku (zapomenuté heslo) nejsou nastavené, reset hesla jde jen v administraci Keycloaku.

## Známá omezení a nálezy

- Image API je distroless bez shellu, `compose.sh exec local-api sh` nefunguje (ADR-168). Logy: `tools/local/compose.sh logs -f local-api`. Databáze: `tools/local/compose.sh exec local-postgres psql -U postgres -d crm`, nebo z Macu na 127.0.0.1:5433 s heslem z `.env.local`. Příkaz v image API jen jako `node -e "…"` nebo `node dist/<skript>.js`.
- Keycloak 26.8 vyžaduje u Admin API audienci z client scope `kc-admin-api`. Klient `crm-user-status` ji musí mít jako výchozí scope, jinak Admin API vrací 401 a synchronizace stavu hlásí `user_http_401`. Lokální realm to má, pro Terraform ostatních prostředí je postup v `docs/provoz/stav-uzivatelu.md`.
- Porty jsou pevné (8080, 8081, 8082, 5433), protože adresy jsou v realmu, CSP a konfiguraci webu.
- Data úložiště drží svazek připojený na `/tmp` kontejneru S3Mock, protože nový svazek převezme práva 1777 a S3Mock do něj zapíše pod uživatelem image.
- Ověření 22. 12. 2026 proběhlo v Dockeru na Linuxu x86_64 s aktuální main: `up.sh` od prázdných svazků, seed na čisté databázi i opakovaně, ověřovací průchod 23 z 23, kontrola deníku výmazů `local-erasure-tools` a zastavení Redisu. Image se tam sestavily z `Dockerfile` a `Dockerfile.web` jen s certifikátem proxy cloudového prostředí navíc. Build na arm64 se ověřuje spuštěním na Macu.

## Řešení potíží

| Příznak | Příčina a řešení |
|---|---|
| „Docker neběží“ | Spustit Docker Desktop a počkat, až ikona hlásí běh. |
| „Porty … jsou obsazené“ | `lsof -nP -iTCP:8080 -sTCP:LISTEN` ukáže proces. Typicky jiný vývojový server nebo jiná kopie repozitáře s běžícím prostředím. |
| `local-api` není zdravý | `tools/local/compose.sh logs local-api`. Chybějící proměnná znamená spuštění bez `.env.local`, chyba Keycloaku znamená, že realm nebyl importován (`reset.sh`). |
| Přihlášení skončí chybou „Invalid parameter: redirect_uri“ | CRM není otevřené na `http://localhost:8080`. Adresa `127.0.0.1:8080` v realmu není. |
| Seed selže | Výpis uvádí volání API a odpověď. Po opravě stačí `up.sh` znovu, hotové kroky se přeskočí. |
| Seed skončí chybou ručního stažení kurzů ČNB | API nedosáhne na www.cnb.cz, bez lístku nejde politika měn rozšířit o PLN, GBP a USD. Po obnovení připojení stačí `up.sh` znovu. Stav stažení ukáže Nastavení › Kurzy měn. |
| Seed skončí `HTTP 412 Verze neodpovídá If-Match` u `/v1/leads/…/status` | Starší seed soupeřil s handlerem prvního kontaktu (ADR-44). Po `git pull` stačí `tools/local/up.sh`, data se nezdvojí. |
| Po odpovědi 429 je místo aplikace jen hlášení „Překročen limit požadavků“ | Aplikace se sama načte po uplynutí Retry-After. Pokud ne, jde o starší build webu, pomůže `tools/local/up.sh` (sestaví web znovu). |
| Po změně šablony realmu se nic nezměnilo | Keycloak importuje realm jen při prvním startu. Pomůže `reset.sh`. |
