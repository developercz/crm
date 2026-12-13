# Implementační zadání: data (B14, B8, B13)

Stav: zadání pro vývojový tým k backlogu `docs/plan/backlog-po-revizi.md`, body B14, B8 a B13. Vychází z kódu na commitu 555eef2, z registru ADR po schválení 12. 12. 2026 (hlavně ADR-140 a ADR-125), z kontraktu `docs/api/crm-openapi-v1.21.yaml` a z popisu `docs/data/datovy-model.md`. Cesty jsou relativní ke kořeni repozitáře, čísla řádků platí pro commit 555eef2.

Zadání nepředepisuje kód ani SQL. Popisuje, co se má změnit, proč a jak se pozná, že je hotovo. Kódovat se smí až po pokynu vlastníka podle `CLAUDE.md:7`.

Pořadí: B14 musí být hotový před prvním nasazením do produkce (backlog, sekce 4). B8 je na B14 nezávislý a může běžet souběžně, oba mění migrace jiných modulů. B13 je úprava dokumentu bez vazby na kód.

---

## B14 Partitioning aktivit (ADR-140)

### 1. Cíl

Tabulka `activities.activities` je partitionovaná rozsahem podle `occurred_at` po kalendářních měsících. Primární klíč je dvojice `id` a `occurred_at`. Unikátnost `source_system` a `external_id` drží samostatná tabulka klíčů konektorů. Partition na aktuální a tři následující měsíce a výchozí partition zakládá úloha plánovače aplikace pod advisory zámkem. Chybějící partition hlásí metrika s alertem. Přestavba je jediná povolená výjimka z pravidla aditivních migrací a proběhne jen v databázi bez produkčních dat. Data ve vývojových prostředích se převedou.

### 2. Současný stav

Tabulka a migrace:

- `apps/api/migrations/activities/0001_activities.sql:4-20` zakládá obyčejnou tabulku s primárním klíčem jen `id` (řádek 5) a omezením `UNIQUE (source_system, external_id)` (řádek 19). Indexy `activities_account`, `activities_contact`, `activities_deal`, `activities_lead` a `activities_actor` jsou nad odkazem a `occurred_at DESC` bez `id` (řádky 21-25).
- Žádná tabulka v databázi není partitionovaná (`docs/data/datovy-model.md`, sekce 2 a 5.2). V `deploy/` není CronJob, jen Job migrací (`deploy/base/migrate-job.yaml`).
- Unikátní index partitionované tabulky musí obsahovat klíč partition, proto současné `UNIQUE (source_system, external_id)` na partitionované tabulce existovat nemůže. To je důvod tabulky klíčů v ADR-140.

Spouštění migrací:

- `apps/api/src/platform/migrate.ts:25-35` odmítá destruktivní příkazy (odebrání tabulky, indexu, omezení, přejmenování a další). `migrate.ts:59-60` tím zastaví každou migraci, která je obsahuje. Výjimka neexistuje.
- `migrate.ts:44-47` zakládá schéma `platform` a tabulku `platform.schema_migrations` přímo v kódu. Každý soubor běží ve vlastní transakci (`migrate.ts:61-74`). Změněný už aplikovaný soubor zastaví běh (`migrate.ts:56`), proto nejde přepsat `0001_activities.sql`.
- `apps/api/src/migrate-cli.ts:10` volá `migrate` jen s adresou databáze a soubory. Prostředí databáze nikde evidované není. `deploy/base/migrate-job.yaml:35-37` předává jen `APP_DB_ROLE`.
- `grantRuntime` (`migrate.ts:85-115`) dává roli API práva na tabulky a sekvence všech schémat vlastníka. Práva na funkce nedává a výchozí práva (default privileges) nenastavuje. Tabulka vzniklá migrací je pro API dostupná až po doběhnutí `grantRuntime`.
- Role API nesmí měnit schéma, hlídá to `apps/api/test/runtime-role.test.ts:67-72`. Úloha plánovače běží v procesu API pod touto rolí (`apps/api/src/main.ts:43`, `apps/api/src/platform/scheduler.ts:57-75`). Partition proto nemůže úloha zakládat přímým DDL. Založení partition vyžaduje vlastnictví nadřazené tabulky.

Stav prostředí:

- Overlay `deploy/overlays/staging/kustomization.yaml:27,30` a `deploy/overlays/prod/kustomization.yaml:27,30` mají digest ze samých nul, release do nich tedy podle repozitáře zatím nepovýšil. Jen dev má skutečný digest (`deploy/overlays/dev/kustomization.yaml:27,30`). To potvrzuje předpoklad ADR-140, ale nedokazuje, že cílová databáze je prázdná. Proto kontrola v migraci.

Místa, která píšou nebo čtou `activities.activities` (vyhledáno v `apps/` a `tools/`, jiná nejsou):

| Místo | Operace | Klíč dotazu |
|---|---|---|
| `apps/api/src/modules/activities/index.ts:76-86` `erase` | UPDATE předmětu a úryvku | `id in` seznam z `activityIdsFor` |
| `activities/index.ts:87-90` `mergeParticipant` | UPDATE odkazu na přeživší | `account_id`, `contact_id` nebo `lead_id` |
| `activities/index.ts:93-116` `listActivities` | SELECT stránky | odkaz nebo `actor_id in`, řazení `occurred_at DESC, id DESC` (řádek 112), kurzor (řádky 108-111) |
| `activities/index.ts:118-163` `createActivity` | INSERT, vždy `source_system` crm a `external_id` null (řádky 145-146) | nový řádek |
| `activities/index.ts:167-179` `getEmailBody` | SELECT jednoho řádku | jen `id` (řádek 168) |
| `activities/index.ts:185-190` `activityInfo` | SELECT jednoho řádku pro přílohy | jen `id` (řádek 186) |
| `activities/index.ts:193-201` `activityIdsFor` | SELECT id | `contact_id in` nebo `lead_id in` |
| `apps/api/src/modules/attachments/index.ts:59-60` | přes `activityInfo` | rodič přílohy typu activity, `parent_id` je jen id |
| `attachments/index.ts:132-134` `erase` | přes `activityIdsFor` | přílohy aktivit subjektu |
| `apps/api/src/platform/db.ts:352-367` | typ tabulky pro Kysely | |
| `apps/api/test/activities.test.ts:69`, `apps/api/test/mail-visibility.test.ts:41` | INSERT přímo v testu, jediná místa s `external_id` | |

Nepřímo souvisí: odběratel `leads.first_contact` (`apps/api/src/modules/leads/index.ts:148-172`) čte jen data události `activity.created`, tabulku nečte. Spouštěč sloučení `apps/api/src/app.ts:189-190` volá `mergeParticipant` všech modulů. Kód konektorů, který by zapisoval aktivity s `external_id`, zatím neexistuje (C2, C3 a C6 v backlogu).

Hledání: globální hledání (ADR-112) aktivity nečte. Typy hledání jsou jen account, contact, lead a deal (`apps/api/src/platform/search.ts:5`, `SearchType` v kontraktu `docs/api/crm-openapi-v1.21.yaml:338-340`) a poskytovatele registrují jen moduly core, leads a deals.

Kontrakt: aktivita je neměnná (`crm-openapi-v1.21.yaml`, odpověď 201 operace createActivity). Operace změny aktivity neexistuje, `occurred_at` se po zápisu nemění a řádek mezi partition nikdy nepřechází.

### 3. Rozhodnutí a zdůvodnění

#### 3.1 Jak výjimka v migrate.ts pozná produkční databázi

Rozhodnutí: explicitní značka prostředí uložená v databázi a ověřená při každém běhu migrací. Žádné odvozování z názvu hostitele, názvu databáze, počtu uživatelů ani jiných dat.

- `migrate.ts` založí v místě, kde dnes zakládá `platform.schema_migrations` (`migrate.ts:44-47`), tabulku značky prostředí s jediným řádkem: druh prostředí (dev, test, staging, prod) a čas zápisu. Druh omezí CHECK, jediný řádek omezí CHECK na pevné id, stejně jako u `settings.policies`.
- Hodnotu dodá povinná proměnná `CRM_DB_ENVIRONMENT` v jobu migrací. Base ji nenastavuje, každé overlay ji nastaví patchem jobu `crm-api-migrate` (dev, staging, prod). `migrate-cli.ts` bez ní skončí chybou, stejně jako dnes bez `DATABASE_URL` (`migrate-cli.ts:8`).
- Značka se zapíše jednou, při prvním běhu nového `migrate.ts` nad databází. U nové databáze je to okamžik jejího založení, u stávající dev databáze první běh po nasazení B14. Pak se nikdy nepřepisuje. Při každém dalším běhu `migrate.ts` porovná proměnnou se značkou a při neshodě skončí dřív, než spustí jakoukoli migraci. Tím se zachytí i job overlay prod omylem namířený na jinou databázi a naopak.
- Role API má tabulku značky jen ke čtení, stejně jako `platform.schema_migrations` (`migrate.ts:104`).
- Testy zapisují značku test (`apps/api/test/helpers.ts:85`, `apps/api/test/runtime-role.test.ts:19`).

Pravidlo výjimky:

- Výjimka platí jen pro jeden konkrétní soubor (`activities/0002_partition_activities.sql`) a jen s kontrolním součtem SHA-256 pevně zapsaným v `migrate.ts`. Jiný soubor nebo změněný obsah projde dnešní kontrolou `findDestructive` a zastaví se. Výjimka nejde použít pro jinou migraci úpravou seznamu bez revize, protože architektonický test hlídá, že seznam má právě jednu položku s odkazem na ADR-140.
- Před spuštěním souboru, ve stejné transakci, `migrate.ts` zamkne `activities.activities` výhradním zámkem a ověří podmínku:
  - značka dev, test nebo staging: migrace proběhne a data převede,
  - značka prod: migrace proběhne jen tehdy, když `activities.activities` nemá žádný řádek. Jinak skončí chybou s odkazem na ADR-140 a nic nezmění.
- Chybějící značka výjimku zastaví vždy.

Proč prázdná tabulka u prod není heuristika: kontrola neodhaduje prostředí, to určuje značka. Ověřuje přesně tu podmínku, kvůli které ADR-140 výjimku dovoluje, tedy že přestavba nemůže zasáhnout produkční data. Nová produkční databáze spustí 0001 a hned po ní 0002 v jednom běhu nad prázdnou tabulkou, takže pravidlo „prod nikdy“ by produkci nedovolilo vůbec založit. Produkce s daty v aktivitách by potřebovala online převod s dvojím zápisem, který ADR-140 zamítá, a tedy nový ADR.

Výjimka v `migrate.ts` zůstává natrvalo, protože ji potřebuje každá nová databáze (nové prostředí, testy, obnova do prázdné instance). Po aplikaci ji `migrate.ts` už nespouští, aplikovaný soubor jen porovná kontrolním součtem (`migrate.ts:55-57`).

Zamítnuto: odvození z názvu databáze nebo hostitele (křehké, mění se s infrastrukturou), počet řádků v jiných tabulkách (neříká nic o tom, zda jde o produkci), ruční příznak v proměnné bez zápisu do databáze (job namířený na špatnou databázi by nic nepoznal).

#### 3.2 Převod dat ve vývojových prostředích

Migrace `0002_partition_activities.sql` v jedné transakci, kterou už dnes zajišťuje `migrate.ts:61-74`:

1. Stávající tabulku přejmenuje na dočasný název a odebere jí sekundární indexy a unikátní omezení, aby se uvolnily názvy indexů. Data zůstávají.
2. Založí nadřazenou partitionovanou tabulku `activities.activities` se stejnými sloupci, stejnými CHECK omezeními a primárním klíčem `id` a `occurred_at`. Název a sloupce se nemění, takže dosud běžící pody staré verze při rolling deploy zapisují a čtou dál bez úprav.
3. Založí funkce pro správu partition (3.3) a jejich voláním vytvoří partition pro každý kalendářní měsíc, ve kterém mají stará data `occurred_at`, dále aktuální a tři následující měsíce a výchozí partition.
4. Zkopíruje všechny řádky beze změny, včetně `id` a `created_at`. Odkazy z příloh, auditu, outboxu a upozornění zůstanou platné, protože id se nemění.
5. Pro řádky s vyplněným `external_id` vloží záznamy do tabulky klíčů konektorů. Duplicita nastat nemůže, starou tabulku chránilo `UNIQUE (source_system, external_id)`.
6. Porovná počty: řádky nové tabulky se rovnají řádkům staré a klíče se rovnají řádkům staré s `external_id`. Při neshodě vyvolá chybu a transakce se vrátí.
7. Odebere starou tabulku.

Hranice měsíců jsou v UTC a zapisují se s explicitním posunem, protože literál hranice u `timestamptz` by se jinak vyložil podle pásma sezení. Partition je fyzické uložení, ne obchodní den, proto se pásmo `company_timezone` (ADR-69) nepoužije. Názvy partition mají tvar s rokem a měsícem, například pro prosinec 2026 `activities_2026_12`, výchozí `activities_default`.

#### 3.3 Zakládání partition úlohou plánovače

Úloha nemůže DDL spustit pod rolí API (2, Spouštění migrací). Rozhodnutí:

- Migrace založí ve schématu activities funkci se `SECURITY DEFINER`, vlastněnou vlastníkem schémat, s pevným `search_path`, právem EXECUTE odebraným PUBLIC a přiděleným jen roli API v `grantRuntime`. Vstupem je rozsah měsíců (první a poslední měsíc), ne názvy objektů. Funkce sama spočítá název a hranice, takže role API nemůže založit nic jiného než měsíční partition aktivit.
- Funkce si vezme transakční advisory zámek s vlastním klíčem, aby ji nesouběžně nevolala úloha, import (C6) a migrace. Nastaví krátký `lock_timeout`, aby čekání na zámek tabulky nezablokovalo provoz. Při vypršení skončí chybou a úloha to zkusí při dalším běhu.
- Pro každý měsíc rozsahu bez partition založí samostatnou tabulku, přesune do ní řádky toho měsíce z výchozí partition a připojí ji k nadřazené tabulce. Připojení drží na nadřazené tabulce jen zámek SHARE UPDATE EXCLUSIVE, výhradní zámek jen na připojované a výchozí partition, takže čtení a zápis aktivit neblokuje. Přesun z výchozí partition je nutný, jinak by Postgres připojení měsíce s řádky ve výchozí partition odmítl.
- Druhá funkce se stejným nastavením vrací stav pro metriku: počet chybějících partition v okně aktuální a tři následující měsíce a počet řádků ve výchozí partition, shora omezený, aby čtení metriky nečetlo celou partition.

Úloha `activities.partitions` v modulu activities (pole `jobs`, `apps/api/src/platform/modules.ts:79`):

- Běží po startu procesu a pak každou hodinu. Plánovač ji spustí jen v jedné replice díky zámku `pg_try_advisory_xact_lock` (`scheduler.ts:61`), což splňuje „pod advisory zámkem“ z ADR-140.
- Zavolá funkci pro aktuální a tři následující měsíce v UTC. Pak pro každý měsíc, který má řádky ve výchozí partition (aktivita zapsaná ručně do vzdálené minulosti nebo budoucnosti, `ActivityCreate.occurred_at` rozsah neomezuje), zavolá funkci i pro tento měsíc. Výchozí partition tak v ustáleném stavu zůstává prázdná a slouží jen jako pojistka, aby zápis nikdy neselhal.
- Vrací počet založených partition. Neauditují se, nejde o změnu dat.

Vypnutí modulu: podle ADR-137 úlohy vypnutého modulu neběží. Při vypnutých aktivitách se proto partition nezakládají, nové řádky skončí ve výchozí partition a metrika spustí alert. Po zapnutí úloha řádky přesune. ADR-137 se tím neobchází a data se neztratí.

Import (C6, ADR-143) zapisuje historické aktivity. Před zápisem dávky zavolá stejnou funkci pro rozsah měsíců dávky, aby data nešla přes výchozí partition. Patří to do zadání C6, B14 jen dodá funkci a port (3.6).

#### 3.4 Metrika a alert

- Modul activities registruje dva ukazatele (`gauges`, `modules.ts:61` a `:81`, vykreslí je `apps/api/src/platform/metrics.ts:57`): `crm_activities_partitions_missing` (chybějící měsíce v okně) a `crm_activities_default_partition_rows` (řádky ve výchozí partition). Oba čte funkce stavu z 3.3, bez osobních údajů a bez štítků.
- Alert: repozitář dnes žádné pravidlo alertu nemá, ani pro `crm_inbox_dead` nebo `crm_erasure_requests_overdue` (ADR-95). B14 přidá do `deploy/base` prostředek PrometheusRule se dvěma pravidly: chybějící partition větší než nula déle než dvě hodiny a řádky ve výchozí partition větší než nula déle než dvě hodiny. Dvě hodiny pokrývají dva běhy úlohy. CI ho ověří přes katalog CRD v kubeconform (`.github/workflows/ci.yml:104-107`).
- Otevřené: zda Prometheus v clusteru čte PrometheusRule (operátor), nebo pravidla jinak. Pody se dnes sbírají přes anotace (`deploy/base/deployment.yaml:18-20`). Bez operátoru se pravidlo dodá podle způsobu správy Promethea v clusteru a alert do té doby nevznikne. Rozhodne vlastník provozu před nasazením.
- Postup při alertu do `docs/provoz/` jako krátká sekce: kontrola logu „chyba úlohy plánovače“ s názvem úlohy (`main.ts:46`), stavu kill switch modulu a vypršení `lock_timeout`.

#### 3.5 Tabulka klíčů konektorů a externí id

- Tabulka `activities.connector_keys`: primární klíč `source_system` a `external_id`, dále `activity_id`, `occurred_at` a čas vzniku. Není partitionovaná. `occurred_at` umožní najít aktivitu podle klíče s omezením na jednu partition.
- Záznam vzniká jen pro aktivity s `external_id`. Ruční aktivity (`source_system` crm) klíč nemají, stejně jako dnes, kdy prázdné `external_id` unikátnost nehlídá (`docs/data/datovy-model.md`, sekce 4.1).
- Sloupec `external_id` zůstává i v `activities.activities`. Konektor ho potřebuje pro dočtení plného těla e-mailu ze schránky (ADR-27).
- Pořadí zápisu: v jedné transakci nejdřív klíč s pravidlem „při konfliktu nic“. Když klíč vznikl, zapíše se aktivita a událost. Když nevznikl, jde o duplicitu a nic dalšího se nezapíše. Souběžné doručení téže zprávy čeká na unikátním indexu, dokud první transakce neskončí, a pak skončí jako duplicita.
- Cizí klíč z tabulky klíčů do aktivit se nezakládá. Cizí klíč do partitionované tabulky by musel vést na dvojici `id` a `occurred_at` a komplikoval by přesun řádků z výchozí partition (3.3). Konzistenci drží jediné místo zápisu (port v 3.6) a test.

#### 3.6 Změny míst, která píšou nebo čtou aktivity

| Místo | Změna | Zdůvodnění |
|---|---|---|
| `createActivity` (`activities/index.ts:118-163`) | beze změny chování. Zápis do partitionované tabulky je stejný | ruční aktivita nemá `external_id`, klíč nevzniká |
| nový port modulu activities pro konektory a import | funkce „zapsat aktivitu ze zdroje“ v transakci volajícího: klíč, aktivita, událost `activity.created`, výsledek „vytvořeno“ nebo „duplicita“ s id. Kontrolu zamčeného záznamu (ADR-89, ADR-98) dělá stejně jako `createActivity` (řádky 123-130). Import podle ADR-143 událost na záznam nepublikuje, port proto dovolí událost vynechat | jediné místo zápisu s `external_id`, jinak by klíče a aktivity mohly rozejít. Port podle ADR-139 vlastní modul activities |
| `listActivities` (`:93-116`) | beze změny logiky. Indexy nové tabulky dostanou na konec `id DESC`, aby odpovídaly řazení `occurred_at DESC, id DESC` (řádek 112) | stránka se načte z indexů partition bez řazení celé množiny |
| `getEmailBody` (`:168`) a `activityInfo` (`:186`) | beze změny, hledají jen podle `id` | kontrakt i `attachments.parent_id` nesou jen id. Primární klíč začíná `id`, takže dotaz projde index každé partition. Při 12 partition za rok je to přijatelné. Přidání `occurred_at` do kontraktu by změnilo API bez přínosu pro pilot |
| `activityIdsFor` (`:193-201`) | beze změny, dál vrací jen id | používají ho přílohy, které znají jen id |
| `erase` (`:76-86`) | změna, viz 3.7 | |
| `mergeParticipant` (`:87-90`) | beze změny. UPDATE podle odkazu projde partitionované indexy odkazů | `occurred_at` se nemění, řádek nepřechází mezi partition |
| `attachments/index.ts:59-60` a `:132-134` | beze změny | používají `activityInfo` a `activityIdsFor` |
| `leads/index.ts:148-172` | beze změny | čte jen data události |
| `db.ts:352-367` | přidat typ `activities.connector_keys` | Kysely |
| testy `activities.test.ts:69` a `mail-visibility.test.ts:41` | přímý INSERT s `external_id` nahradit voláním portu | jinak by testy obcházely tabulku klíčů |

#### 3.7 Výmaz (ADR-67) a hledání (ADR-112)

Výmaz:

- Fáze se nemění. Activities zůstává ve fázi 2 (`activities/index.ts:74`) a přílohy aktivit ve fázi 2 (`attachments/index.ts:129`).
- `erase` přestane dvoufázově načítat id a pak měnit podle seznamu id. Změní předmět a úryvek přímo podle `contact_id in` a `lead_id in` s podmínkou, že předmět nebo úryvek ještě není prázdný. Dotaz tak projde partitionované indexy odkazů místo vyhledání každého id ve všech partition. Výsledek a počty v `counts` zůstávají stejné a obsluha je dál idempotentní (ADR-107).
- Tabulka klíčů se výmazem nemění. Nese jen `source_system`, `external_id`, id a čas, tedy totéž, co dnes zůstává v `activities.activities` po výmazu. Ponechaný klíč navíc zabrání, aby konektor po výmazu znovu založil tutéž zprávu s předmětem a úryvkem při dalším průchodu delta (ADR-98). Pokud by externí id některého zdroje neslo osobní údaj, rozhodne to ADR toho konektoru, B14 stav nemění.
- Opakování výmazů po obnově ze zálohy (ADR-133, `apps/api/src/reapply-erasures-cli.ts`) volá stejnou obsluhu `erase`, úprava se ho týká automaticky. Obnova PITR vrátí i partition. Partition založené po čase obnovy doplní úloha při prvním běhu.

Hledání: beze změny. Aktivity nejsou typ globálního hledání (2, Hledání) a ADR-112 je nezmiňuje.

#### 3.8 Cizí odkazy

- Na aktivitu odkazují bez cizího klíče `attachments.attachments.parent_id` (typ activity), `platform.audit_events.entity_id`, `platform.outbox.aggregate_id` a data událostí. Všechny nesou jen id, které převod zachová (3.2 krok 4).
- Aktivita odkazuje na jádro, obchody a leady bez cizího klíče (`docs/data/datovy-model.md`, sekce 1.2). Partitioning to nemění a nové cizí klíče nevznikají.
- Unikátnost `id` napříč partition databáze nehlídá, protože unikátní index musí obsahovat `occurred_at`. Id generuje aplikace jako náhodné UUID (`activities/index.ts:131`) a port v 3.6 musí dělat totéž. Riziko je v 3.11.

### 4. Změny po souborech

| Soubor | Změna |
|---|---|
| `apps/api/migrations/activities/0002_partition_activities.sql` (nový) | přestavba a převod podle 3.2, tabulka klíčů podle 3.5, dvě funkce podle 3.3 s odebraným EXECUTE pro PUBLIC, indexy odkazů a aktéra s `occurred_at DESC, id DESC`, výchozí partition |
| `apps/api/src/platform/migrate.ts` | tabulka značky prostředí a její zápis a ověření podle 3.1, parametr prostředí funkce `migrate`, seznam jednorázových výjimek s jednou položkou (soubor, kontrolní součet, ADR-140, podmínka), kontrola podmínky ve stejné transakci před spuštěním souboru, log o uplatnění výjimky s prostředím a počtem převedených řádků. V `grantRuntime` EXECUTE na obě funkce, tabulka značky jen ke čtení a výchozí práva pro tabulky nově zakládané vlastníkem, aby tabulka vzniklá migrací nebyla pro běžící pody staré verze nedostupná do doběhnutí `grantRuntime` |
| `apps/api/src/migrate-cli.ts` | povinná proměnná `CRM_DB_ENVIRONMENT` s povolenými hodnotami, předání do `migrate` |
| `deploy/overlays/dev/kustomization.yaml`, `staging/…`, `prod/…` | patch jobu `crm-api-migrate` s `CRM_DB_ENVIRONMENT` dev, staging a prod |
| `deploy/base/prometheusrule.yaml` (nový) a `deploy/base/kustomization.yaml` | dvě pravidla alertu podle 3.4, pod podmínkou otevřeného bodu o operátoru |
| `apps/api/src/modules/activities/index.ts` | úloha `activities.partitions`, dva ukazatele, nový `erase` podle 3.7, port pro zápis ze zdroje podle 3.6 |
| `apps/api/src/platform/db.ts` | typ `activities.connector_keys` |
| `apps/api/test/helpers.ts` | `migrate` s prostředím test |
| `apps/api/test/architecture.test.ts:53-58` | test aditivity vynechá jen položky seznamu výjimek a ověří, že seznam má právě jednu položku s platným kontrolním součtem souboru |
| `apps/api/test/runtime-role.test.ts` | doplnit případy podle sekce 5 |
| `apps/api/test/activities.test.ts`, `mail-visibility.test.ts` | přímý zápis nahradit portem |
| nový test, například `apps/api/test/partitions.test.ts` | testy podle sekce 5 |
| `docs/data/datovy-model.md` | sekce 1.3 (výjimka a značka), 2.11 (Part. ano, primární klíč, tabulka klíčů, indexy), 4.1 (unikátnost zdroje), 5.2 (řádek Měsíční partition), 6.2 a souhrn „žádná partitionovaná tabulka“ |
| `docs/provoz/` | postup při alertu podle 3.4, krok o značce prostředí u nové databáze do `docs/provoz/obnova-ze-zalohy.md` |
| `CLAUDE.md:96` | návrh pro vlastníka v B13 |

Kontrakt ani katalog událostí se nemění.

### 5. Testy

Integrační testy proti Postgresu 16 (`TEST_DATABASE_URL`):

1. Nová databáze se značkou test: po migracích je `activities.activities` partitionovaná, existují partition aktuálního a tří následujících měsíců v UTC a výchozí partition, tabulka klíčů existuje.
2. Převod: databáze s aplikovanou jen `0001` a řádky ve třech různých měsících, s `external_id` i bez něj, a přílohou navázanou na aktivitu. Po `0002` jsou všechny řádky beze změny včetně id, klíče odpovídají řádkům s `external_id`, příloha se k aktivitě dál načte.
3. Značka prod s řádkem v aktivitách: migrace skončí chybou s odkazem na ADR-140, stará tabulka i data zůstanou, `schema_migrations` záznam o `0002` nemá. Značka prod s prázdnou tabulkou: migrace projde.
4. Značka: chybějící se zapíše z proměnné, neshoda proměnné a značky zastaví běh před první migrací, role API značku nezmění (42501).
5. Výjimka: změněný obsah `0002` se zastaví jako destruktivní, jiný soubor s destruktivním příkazem se zastaví dál.
6. Port: dvě souběžné transakce se stejným `source_system` a `external_id` založí jednu aktivitu a jednu událost, druhá dostane duplicitu s id první. Ruční aktivita klíč nemá.
7. Úloha: založí chybějící partition, druhý běh nic nezaloží, souběžný běh v druhé instanci vrátí null. Řádek s `occurred_at` mimo okno skončí ve výchozí partition, ukazatel ukáže jeden řádek, po běhu úlohy je řádek v nové partition svého měsíce a ukazatel nula.
8. Práva: role API nezaloží tabulku ani partition přímo (42501), funkci zavolat smí, funkce odmítne obrácený rozsah.
9. Výmaz: aktivity kontaktu a leadu ve dvou partition a ve výchozí dostanou prázdný předmět a úryvek, `counts` sedí, opakování nic nezmění, přílohy aktivit se anonymizují.
10. Sloučení: aktivity sloučeného kontaktu ve dvou partition přejdou na přeživší.
11. `listActivities`: stránkování po dvou přes hranici měsíce a výchozí partition vrátí všechny řádky ve správném pořadí bez duplicit.
12. `getEmailBody` a `activityInfo` najdou aktivitu ve starší partition.
13. Plán dotazu: `listActivities` s filtrem kontaktu na generovaných datech ve více partition používá indexové průchody partition, ověřeno EXPLAIN v testu nebo v záznamu k PR.
14. Ukazatele na portu 9000 se vykreslí s hodnotou nula po migraci.

Architektonický test: seznam výjimek má právě jednu položku, odkazuje na ADR-140 a její kontrolní součet odpovídá souboru.

### 6. Kritéria přijetí

- Všechny testy ze sekce 5 procházejí v CI a `pnpm -r test` je zelené.
- Dev databáze po nasazení: značka dev, `activities.activities` partitionovaná, počet aktivit a klíčů před a po převodu je zapsaný v logu jobu migrací a sedí.
- Job migrací bez `CRM_DB_ENVIRONMENT` skončí chybou, s neshodnou hodnotou také.
- Každé overlay nastavuje `CRM_DB_ENVIRONMENT`, CI renderuje a validuje všechna overlay včetně PrometheusRule.
- Ukazatele `crm_activities_partitions_missing` a `crm_activities_default_partition_rows` jsou na `/metrics` a v dev mají hodnotu nula.
- Alert je nasazený, nebo je otevřený bod o způsobu doručení pravidel zapsaný v `CLAUDE.md` mezi otevřenými body.
- `docs/data/datovy-model.md` popisuje nový stav.
- Stav před prvním nasazením do produkce: B14 je nasazený v dev a staging.

### 7. Rizika

| Riziko | Dopad | Opatření |
|---|---|---|
| Značka zapsaná ze špatně nastaveného overlay při prvním běhu | dev databáze označená jako prod nebo naopak | hodnoty jsou v overlay pod revizí PR (ADR-117, ADR-126). Neshoda při dalších bězích zastaví migrace. Kontrola značky v logu jobu je součást přijetí |
| Prod databáze už má aktivity | migrace skončí chybou a nasazení stojí | správné chování podle ADR-140. Řešení je nový ADR s online převodem |
| Prometheus v clusteru nečte PrometheusRule | alert nevznikne | otevřený bod v 3.4 před nasazením |
| Kill switch aktivit zastaví úlohu (ADR-137) | data jdou do výchozí partition | alert, po zapnutí úloha řádky přesune |
| `lock_timeout` opakovaně vyprší kvůli dlouhým dotazům | partition nevznikne | ukazatel a alert, okno tří měsíců dává čas |
| Unikátnost `id` napříč partition nehlídá databáze | teoreticky dvě aktivity se stejným id v různých měsících | id jen z náhodného UUID v aplikaci, port i `createActivity` stejně. Pravděpodobnost kolize je zanedbatelná |
| Dotazy jen podle `id` procházejí index každé partition | latence `getEmailBody` a příloh aktivit roste s počtem měsíců | 12 partition za rok, měřit latenci z metrik. Kontrakt se nemění bez důvodu z měření |
| Převod v dev drží výhradní zámek po dobu kopie | krátký výpadek zápisu aktivit v dev | objem dev je malý, jen dev a staging |
| Import historických dat zapíše bez volání funkce | řádky ve výchozí partition | úloha je přesune a alert upozorní. Zadání C6 musí volání obsahovat |

### 8. Odhad

| Část | MD |
|---|---|
| Migrace 0002, převod, tabulka klíčů, funkce | 1,5 až 2 |
| `migrate.ts`, značka, výjimka, `grantRuntime`, `migrate-cli.ts`, overlay | 1 až 1,5 |
| Modul activities: úloha, ukazatele, port, výmaz | 1 až 1,5 |
| PrometheusRule, provozní postup, datový model | 0,5 |
| Testy | 1,5 až 2,5 |
| Celkem | 5,5 až 8 |

Backlog uvádí 3 až 5 MD. Rozdíl dělá port pro konektory, přesun řádků z výchozí partition, funkce se `SECURITY DEFINER` (bez ní úloha pod rolí API partition založit nemůže) a alert, který repozitář zatím nemá v žádné podobě. Odhad je rozpětí, ne závazek.

---

## B8 Chybějící indexy pro filtry kontraktu a řazení (ADR-125)

### 1. Cíl

Každý filtr operací seznamu v kontraktu v1.21, každé dohledání ve výmazu a sloučení a každé řazení podle ADR-125 má index, který planner Postgresu 16 použije. Řazení textu používá index s kolací ICU, kterou řadí `sortedPage`.

### 2. Současný stav

Řazení (`apps/api/src/platform/sort.ts`):

- `sortedPage` řadí vždy výrazem „sloupec je null“, pak sloupcem s kolací a pak `id` (`sort.ts:97-100`). Kurzor skládá podmínku s OR včetně větve „sloupec je null“ (`sort.ts:89-94`).
- Kolaci volí podle politiky `default_locale` (výchozí cs-CZ, `crm-openapi-v1.21.yaml:1855-1858`) jako `cs-x-icu`, jinak `und-x-icu` (`sort.ts:60-68`, `:82-84`).
- Ani jeden index v migracích nemá kolaci ICU. Indexy `accounts_name_search` a `contacts_name_search` jsou nad `lower(...)` s `text_pattern_ops` (`apps/api/migrations/core/0001_accounts.sql:24`, `core/0002_contacts.sql:25`) a slouží filtru `q`, ne řazení.
- Indexy `*_list` nad `created_at DESC, id DESC` existují u firem, kontaktů, leadů a obchodů (`core/0001_accounts.sql:23`, `core/0002_contacts.sql:22`, `leads/0001_leads.sql:30`, `deals/0001_pipelines_deals.sql:61`). Výraz „sloupec je null“ na začátku řazení jim neodpovídá. `docs/data/datovy-model.md` (sekce 5.3) to označuje jako neověřené.
- Řazené sloupce podle specifikací: firmy `name`, `created_at` (`apps/api/src/modules/core/accounts.ts:12`), kontakty `last_name`, `created_at` (`core/contacts.ts:12`), leady `last_name`, `company_name`, `first_response_due_at`, `created_at` (`leads/index.ts:21-26`), obchody `name`, `amount`, `expected_close_date`, `created_at` (`deals/deals.ts:18-23`). Prázdné hodnoty mohou mít jen `leads.leads.company_name` (`leads/0001_leads.sql:8`) a `deals.deals.expected_close_date` (`deals/0001_pipelines_deals.sql:42`). Ostatní jsou NOT NULL.

Filtry a dohledání bez indexu (ověřeno proti migracím a modulům):

| Tabulka a sloupec | Použití | Kontrakt | Kód | Stav |
|---|---|---|---|---|
| `leads.leads.converted_account_id` | filtr listLeads, přepojení při sloučení firmy | `crm-openapi-v1.21.yaml:2459` | `leads/index.ts:204`, `:192` | chybí |
| `leads.leads.converted_contact_id` | leady z konverze do rozsahu výmazu (ADR-89) | | `leads/erasure.ts:39`, volá `privacy/index.ts:119` | chybí |
| `leads.leads.merged_into_id` | sloučené leady do rozsahu výmazu (ADR-83) | | `leads/erasure.ts:34`, volá `privacy/index.ts:124` | chybí |
| `core.contacts.merged_into_id` | sloučené kontakty do rozsahu výmazu (ADR-83) | | `core/erasure.ts:35`, volá `privacy/index.ts:118` | chybí |
| `core.accounts.ico` | filtr `q` v listAccounts: začátek názvu nebo přesné IČO spojené OR | `crm-openapi-v1.21.yaml:2209` (parametr Search) | `core/accounts.ts:105` | jen částečný unikátní index pro aktivní firmy (`core/0001_accounts.sql:20`). Dotaz stav nefiltruje, index nepoužije a kvůli OR nepoužije ani `accounts_name_search` |
| `deals.deals.pipeline_id` | filtr listDeals, kontrola cizího klíče při mazání pipeline | `crm-openapi-v1.21.yaml:2739` | `deals/deals.ts:270` | chybí |
| `deals.deals.primary_contact_id` | filtr contact_id v listDeals, obchody kontaktu ve výmazu, sloučení kontaktu | `crm-openapi-v1.21.yaml:2752` | `deals/deals.ts:273`, `deals/index.ts:113`, `:94` | chybí |
| `tasks.tasks.deal_id`, `account_id`, `lead_id` | filtry listTasks (ADR-118), výmaz, sloučení | `crm-openapi-v1.21.yaml:3593-3601` | `tasks/index.ts:143`, `:121`, `:132` | chybí |
| `tasks.tasks.created_by` | rozsah dat v listTasks, OR s `assignee_id in` | | `tasks/index.ts:140` | chybí, OR proto nepoužije ani `tasks_assignee` |
| `platform.audit_events.action` | filtr listAuditEvents | `crm-openapi-v1.21.yaml:5272` | `audit/index.ts:41` | chybí |
| `processes.instances.transferred_from_lead_id` | výmaz podprocesů přenesených z leadu | | `processes/index.ts:175` | chybí |
| `processes.history` výraz `from_parent->>'parent_id'` | výmaz podprocesů přesunutých z leadu | | `processes/index.ts:176` | chybí, historie roste bez retence (datový model 5.4) |
| `dedupe.candidates.candidate_id` | výmaz kandidátů | | `dedupe/index.ts:166` | unikátní index začíná `entity_type, record_id` (`dedupe/0001_dedupe.sql:17`), větev OR podle `candidate_id` index nemá |

Filtry s indexem, které se nemění: listContacts (`owner_id`, `account_id`, `q` přes `lower(last_name)`, `lower(email)`, `phone`), listLeads (`owner_id` včetně prázdného, `status`), listDeals (`owner_id`, `account_id`, stav přes fáze), listProcesses (`parent_type` a `parent_id`, fronta mine přes `instances_assignee`), listAttachments, listRecordLinks, listDedupeCandidates, listNotifications, listOrgAssignments, listErasureRequests, listAuditEvents podle entity, aktéra a času. listActivities řeší B14. listMailboxes a listProducts nejsou implementované.

### 3. Rozhodnutí a zdůvodnění

#### 3.1 Úprava sort.ts, aby indexy šly použít

Index pro řazení použije planner jen tehdy, když klauzule řazení odpovídá klíči indexu. Výraz „sloupec je null“ na začátku žádnému indexu neodpovídá a index se smíšeným směrem (null vzestupně, hodnota sestupně) z jednoho btree indexu nevznikne. Rozhodnutí:

- `SortColumn` dostane příznak, zda sloupec může být prázdný.
- U sloupce NOT NULL se řadí jen sloupcem s kolací a `id` ve stejném směru a kurzor je porovnání dvojice hodnoty a `id`. Jeden index nad sloupcem s kolací a `id` pak slouží oběma směrům, sestupnému průchodem pozpátku.
- U prázdného sloupce se řadí se `NULLS LAST` v obou směrech a kurzor zachová větev pro prázdné hodnoty. Vzestupný a sestupný směr potřebují každý svůj index, protože prázdné hodnoty jsou na konci v obou směrech (ADR-125).
- Chování API se nemění: prázdné hodnoty jsou dál na konci, shodné hodnoty rozhoduje `id`, kurzor jiného řazení se odmítne a kurzor z doby před řazením se čte jako výchozí (`sort.ts:45-47`). Ověřování kurzoru podle ADR-130 zůstává.

#### 3.2 Kolace

- Indexy textových sloupců se zakládají s kolací `cs-x-icu`, protože výchozí `default_locale` je cs-CZ a `collationFor` pro ni volí právě `cs-x-icu` (`sort.ts:63`). Index s jinou kolací by planner pro řazení nepoužil.
- Migrace kolaci vyžaduje. Bez ní skončí chybou. Postgres bez ICU je chyba nasazení, ne stav, kdy má migrace tiše vynechat index. Řazení samo dál padá na `und-x-icu` podle ADR-125.
- Změna `default_locale` na jiný jazyk zachová správné pořadí, jen bez indexu. Index pro další jazyk přidá nová migrace, pokud to ukáže latence z metrik.
- Filtr `q` dál používá indexy `lower(...)` s `text_pattern_ops`, ty kolaci nepotřebují.

#### 3.3 Seznam indexů

Indexy nad volitelnými odkazy jsou částečné jen pro vyplněné hodnoty, protože se hledá vždy podle konkrétní hodnoty. Migrace jsou po modulech (ADR-35), čísla souborů navazují na poslední existující.

| Migrace | Index (popis klíče) | Slouží |
|---|---|---|
| `core/0003_list_indexes.sql` | firmy: `name` s kolací `cs-x-icu`, `id` | řazení name oběma směry |
| | firmy: `ico`, částečný pro vyplněné | `q` v listAccounts, umožní spojení OR přes dva indexy |
| | kontakty: `last_name` s kolací `cs-x-icu`, `id` | řazení last_name |
| | kontakty: `merged_into_id`, částečný | rozsah výmazu |
| `leads/0003_list_indexes.sql` | leady: `last_name` s kolací `cs-x-icu`, `id` | řazení last_name |
| | leady: `company_name` s kolací vzestupně s prázdnými na konci, `id` vzestupně | řazení company_name |
| | leady: `company_name` s kolací sestupně s prázdnými na konci, `id` sestupně | řazení -company_name |
| | leady: `first_response_due_at`, `id` | řazení first_response_due_at |
| | leady: `converted_account_id`, částečný | filtr a sloučení |
| | leady: `converted_contact_id`, částečný | rozsah výmazu |
| | leady: `merged_into_id`, částečný | rozsah výmazu |
| `deals/0003_list_indexes.sql` | obchody: `name` s kolací `cs-x-icu`, `id` | řazení name |
| | obchody: `amount`, `id` | řazení amount číselně (ADR-77) |
| | obchody: `expected_close_date` vzestupně s prázdnými na konci, `id` vzestupně | řazení expected_close_date |
| | obchody: `expected_close_date` sestupně s prázdnými na konci, `id` sestupně | řazení -expected_close_date |
| | obchody: `pipeline_id` | filtr a cizí klíč |
| | obchody: `primary_contact_id`, částečný | filtr contact_id, výmaz, sloučení |
| `tasks/0003_record_indexes.sql` | úkoly: `deal_id`, `due_at`, `id`, částečný | filtr a řazení stránky záznamu, výmaz, sloučení |
| | úkoly: `account_id`, `due_at`, `id`, částečný | totéž |
| | úkoly: `lead_id`, `due_at`, `id`, částečný | totéž |
| | úkoly: `created_by` | rozsah dat |
| `platform/0006_audit_action.sql` | audit: `action`, `occurred_at DESC`, `id DESC` | filtr action s řazením seznamu |
| `processes/0005_erasure_indexes.sql` | instance: `transferred_from_lead_id`, částečný | výmaz |
| | historie: výraz `from_parent->>'parent_id'`, částečný pro vyplněné `from_parent` | výmaz |
| `dedupe/0002_candidate_index.sql` | kandidáti: `entity_type`, `candidate_id` | výmaz |

Indexy `created_at` se nepřidávají. Po úpravě 3.1 slouží stávající `*_list` oběma směrům.

Indexy se zakládají bez CONCURRENTLY, protože `migrate.ts` spouští každý soubor v transakci (`migrate.ts:61-74`) a CONCURRENTLY v transakci běžet nemůže. Před pilotem jsou tabulky malé. Pro budoucí indexy nad velkými produkčními tabulkami bude potřeba podpora CONCURRENTLY v `migrate.ts`, to je mimo B8.

Zvážené a nepřidané: fronta unassigned v listProcesses (`processes/instances.ts:214`) filtruje stav a příznak bez indexu, ale podprocesů je řádově jako obchodů a existující `instances_list` dává pořadí. listRolePermissionChanges podle stavu, tabulka má jen žádosti o změnu rolí. Přidá se, až to ukáže latence.

### 4. Změny po souborech

| Soubor | Změna |
|---|---|
| `apps/api/src/platform/sort.ts` | příznak prázdného sloupce, řazení a kurzor podle 3.1 |
| `core/accounts.ts:12`, `core/contacts.ts:12`, `leads/index.ts:21-26`, `deals/deals.ts:18-23` | doplnit příznak u každého řazeného sloupce podle migrací |
| nové migrace podle 3.3 | indexy |
| `apps/api/test/sort.test.ts` | rozšířit podle sekce 5 |
| nový test plánů dotazů, například `apps/api/test/indexes.test.ts` | EXPLAIN podle sekce 5 |
| `docs/data/datovy-model.md` | sekce 2 (indexy tabulek) a 5.3 (nesoulady vyřešené) |

### 5. Testy

1. `sort.test.ts`: pro každý seznam a každý řazený sloupec obou směrů projít všechny stránky po dvou, pořadí odpovídá kolaci cs-CZ (například Č za C, Ch za H), prázdné hodnoty u `company_name` a `expected_close_date` jsou na konci v obou směrech, shodné hodnoty rozhoduje `id`, žádný řádek se neopakuje ani nechybí.
2. Kurzor jiného řazení je 422, kurzor z doby před řazením se čte jako výchozí (stávající případy zůstávají zelené).
3. Test plánů: na tabulkách naplněných generovanými daty (tisíce řádků, aby planner index volil) a po ANALYZE ověří EXPLAIN, že každý dotaz z tabulky 3.3 používá zamýšlený index a řazení seznamů nemá uzel Sort nad celou tabulkou. Pro řazení textu s kolací `cs-x-icu`.
4. Migrace v databázi bez kolace `cs-x-icu` skončí chybou. Stačí ověřit dotazem do katalogu, že testovací Postgres kolaci má, a v testu migrace zkontrolovat srozumitelnou chybu.
5. Celá sada `pnpm -r test` zelená, výmaz a sloučení beze změny chování.

### 6. Kritéria přijetí

- Každý řádek tabulky 3.3 má migraci a test plánu, který by bez indexu selhal.
- Odpovědi všech seznamů jsou pro stejná data stejné jako před změnou, kromě pořadí, kde dnes rozhodovala chyba plánu (nemá nastat).
- `docs/data/datovy-model.md` sekce 5.3 nemá otevřené položky kromě hledání podle ADR-112, které ADR výslovně přijímá.

### 7. Rizika

| Riziko | Dopad | Opatření |
|---|---|---|
| Změna klauzule řazení v `sort.ts` změní pořadí | rozbité stránkování v UI | test 1 a 2 přes všechny seznamy a směry |
| Změna `default_locale` na jiný jazyk | řazení textu bez indexu | správné pořadí zůstane, index pro jiný jazyk novou migrací podle latence |
| Planner na malých datech index nezvolí | falešně neprůkazný test plánu | generovaná data a ANALYZE v testu |
| Indexy zpomalí zápis | vyšší latence zápisu | 26 indexů na tabulkách s desítkami tisíc řádků (ADR-112) je zanedbatelná zátěž, ověřit na metrikách po nasazení do dev |
| Index bez CONCURRENTLY zamkne zápis při budování | krátké blokování zápisu | jen před pilotem, objemy malé |

### 8. Odhad

| Část | MD |
|---|---|
| `sort.ts` a specifikace řazení | 0,5 až 1 |
| Migrace indexů | 0,5 |
| Testy včetně plánů dotazů | 1 až 1,5 |
| Celkem | 2 až 3 |

Backlog uvádí 1 až 2 MD. Rozdíl je úprava `sort.ts`, bez které by indexy pro řazení planner nepoužil.

---

## B13 Oprava CLAUDE.md řádek 19

### 1. Současný stav

`CLAUDE.md:19` v sekci Platforma končí výčtem „… ExternalSecrets, migrace jako pre-sync hook (ArgoCD), CronJob pro měsíční partition.“ ADR-140 rozhodl, že partition zakládá úloha plánovače aplikace pod advisory zámkem, ne CronJob v Kubernetes. V `deploy/` žádný CronJob není (`docs/data/datovy-model.md`, sekce 5.2).

### 2. Změna

- Na řádku 19 nahradit „CronJob pro měsíční partition“ textem ve smyslu: „měsíční partition aktivit zakládá úloha plánovače aplikace pod advisory zámkem, ne CronJob (ADR-140)“.
- Návrh pro vlastníka na řádku 96, kde stojí „Migrace jsou jen aditivní, hlídá to test“: doplnit „jedinou výjimkou je přestavba aktivit podle ADR-140, povolená jen v databázi bez produkčních dat podle značky prostředí“. Bez toho by pravidlo v CLAUDE.md odporovalo kódu po B14.
- Mimo rozsah B13, jen pro informaci: `CLAUDE.md:110` uvádí registr ADR-23 až ADR-134, schválené jsou už ADR-135 až ADR-142.

Text bez středníků podle `CLAUDE.md:9`. CLAUDE.md je zároveň dokument projektu, změnu provede vlastník (backlog B13).

### 3. Kritéria přijetí

- `CLAUDE.md` nezmiňuje CronJob pro partition a odkazuje na ADR-140.
- Pravidlo aditivních migrací v CLAUDE.md odpovídá stavu po B14, pokud vlastník návrh k řádku 96 přijme.

### 4. Riziko a odhad

Riziko: žádné technické. Pokud se B13 sloučí dřív než B14, CLAUDE.md popisuje cílový stav, ne kód. Doporučení je sloučit B13 spolu s B14.

Odhad: 0,5 MD podle backlogu včetně revize.

---

## Souhrn odhadů

| Bod | Vlastník | Odhad MD | Backlog MD |
|---|---|---|---|
| B14 | Dev A | 5,5 až 8 | 3 až 5 |
| B8 | Dev A | 2 až 3 | 1 až 2 |
| B13 | vlastník | 0,5 | 0,5 |
| Celkem | | 8 až 11,5 | 4,5 až 7,5 |

Oba vývojové body vlastní Dev A, souběžně je tedy nezpracuje jeden člověk. Pořadí: B14 před B8, protože B14 blokuje první nasazení do produkce.
