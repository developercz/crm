# Zadání: zneplatnění cache, feature flagy, stav uživatelů a audit odmítnutí (B2, B3, B4, B7)

Implementační zadání pro vývojový tým CRM. Zdroj: kód v commitu 555eef2, registr ADR s ADR-135 až ADR-144, backlog `docs/plan/backlog-po-revizi.md`, registr modulů `docs/architektura/registr-modulu.md`, threat model `docs/bezpecnost/threat-model.md` a katalog obrazovek `docs/ux/obrazovky.md`.

Zadání nepřikazuje kód ani migrace. Popisuje, co se má změnit, kde a proč. Kód se začne psát až po pokynu vlastníka „kóduj“ (CLAUDE.md, Závazná pravidla). Cesty v kódu jsou relativní ke kořeni repozitáře, `api/` znamená `apps/api/src/`, `web/` znamená `apps/web/src/`. Čísla řádků odpovídají commitu 555eef2.

## 0. Společné pro všechny čtyři úkoly

**Kontrakt.** B3, B4 a B7 mění kontrakt. Vznikne jeden soubor `docs/api/crm-openapi-v1.22.yaml` se všemi změnami, v1.21 zůstává jako historický. Do popisu verzí v hlavičce kontraktu přibude řádek „Verze 1.22“ s odkazy na ADR-136, ADR-137 a ADR-138. Validace přes `openapi-spec-validator`, nulovatelnost jen zápisem `type: [string, 'null']`. Výchozí cesta ke kontraktu v `api/platform/config.ts:45` a `apps/api/test/helpers.ts:23` se přepne na v1.22. Typy webu se přegenerují (`pnpm --filter @crm/web gen:api`). B2 kontrakt nemění.

**Katalog událostí.** B3 a B4 přidávají události. Katalog `docs/events/README.md` přejde na verzi 0.8 se záznamem v changelogu. Žádný producent zatím není nasazený, takže změny v1 jsou podle ADR-75 povolené.

**Migrace.** Platí pravidlo aditivních migrací. `api/platform/migrate.ts:25` až `30` zakazuje DROP, změnu typu sloupce, `SET NOT NULL` na existujícím sloupci, přejmenování a TRUNCATE. Kontrola běží při migraci (`:59` až `60`) i v testu `apps/api/test/architecture.test.ts:55` až `56`. Všechny migrace v tomto zadání jsou nové tabulky, nové nulovatelné sloupce nebo nové sloupce s výchozí hodnotou. Žádná nepotřebuje výjimku podle ADR-140. Práva role crm_app dostanou nové tabulky automaticky z `grantRuntime` (`migrate.ts:85` a dál, ADR-131).

**Pořadí.** B2 jde první, protože B3 na jeho mechanismu staví rychlé projevení flagů (ADR-137 odkazuje na ADR-136). B7 je nezávislý a může běžet souběžně s B2. B4 je nezávislý na B2 a B3.

**Souvislosti s jinými úkoly backlogu.** B6 (ADR-142) mění zápis `last_error` v inboxu na kód chyby. B3 do stejného místa přidává kód `module_disabled`, proto B3 a B6 musí mít stejný tvar zápisu. B5 (ADR-139) mění injekci mezi moduly na porty, přes které vede i napojení flagu margin_rules na brány obchodu. B1 (ADR-135) mění úklid outboxu, B3 na něj navazuje u událostí, které čekají na vypnutý modul.

---

## B2. Zneplatnění cache přes pg_notify (ADR-136)

### Cíl a ADR

ADR-136 nahrazuje mechanismus zneplatnění z ADR-101. Změna oprávnění rolí, politik nebo feature flagů má v téže transakci zvýšit čítač verze nastavení a poslat `pg_notify` na kanál `crm_settings`. Každý pod kanál poslouchá a své cache zahodí. Po ztrátě a obnovení spojení pod cache zahodí hned. Doba platnosti 60 s zůstává jen jako pojistka. Kritérium z backlogu: odebrané oprávnění přestane platit ve všech podech do 5 sekund, ověřeno testem se dvěma instancemi.

### Současný stav

- `api/platform/permissions.ts:28` drží cache oprávnění rolí v paměti podu. Obnoví se až po `cacheSeconds` (`:40`), výchozí 60 s z `PERMISSION_CACHE_SECONDS` (`api/platform/config.ts:51`, `deploy/base/kustomization.yaml:25`).
- `PermissionService.invalidate()` (`permissions.ts:67` až `69`) nikdo nevolá (threat model O3, T03).
- `api/platform/policies.ts:32` až `45` drží cache politik 60 s. `invalidate()` volá jen `updatePolicies` v `api/modules/settings/index.ts:146`, a to uvnitř transakce před commitem a jen v podu, který požadavek obsloužil. Jiný souběžný požadavek si může cache naplnit starou hodnotou ještě před commitem.
- Změna oprávnění rolí zapisuje v `api/modules/access/index.ts:68` až `89` (`applyRole`), událost `settings.role_permissions_changed` (`:78` až `86`) zpracuje podle ADR-101 jen jeden handler v jednom podu, takže ostatní pody zneplatnit nemůže. Žádný handler na ni v kódu ale neexistuje.
- `api/main.ts:25` až `26` vytváří `PermissionService` a čtečku politik, `:51` až `63` řídí ukončení podu.
- Feature flagy zatím neexistují (B3).
- Katalog událostí uvádí u `settings.policies_changed` a `settings.role_permissions_changed` příjemce „zneplatnění cache do 60 s“ (`docs/events/README.md:94` až `95`).

### Změny po souborech

**`api/platform/settings-version.ts` (nový).** Funkce platformy `settingsChanged(tx, scope)`, kde scope je `permissions`, `policies` nebo `flags`. V předané transakci zvýší čítač v tabulce `platform.settings_version` a zavolá `pg_notify('crm_settings', …)` s malým JSON obsahem: nová verze a scope. Žádné hodnoty politik, oprávnění ani identifikátory uživatelů. Notifikace se v Postgresu doručí až po commitu a při rollbacku se zahodí, takže zneplatnění je atomické se změnou. Podle ADR-139 je to jediná cesta, jak moduly do tabulky `platform.settings_version` sahají.

**`api/platform/settings-listener.ts` (nový).** Třída `SettingsListener`. Drží vlastní spojení `pg.Client` mimo pool Kysely (LISTEN v poolu nefunguje, protože spojení se vrací a sdílí). Při startu se připojí, provede `LISTEN crm_settings`, přečte aktuální čítač a zavolá registrované zneplatnění všech cache. Na každou notifikaci zavolá zneplatnění všech registrovaných cache a zapamatuje si verzi. Selektivní zneplatnění podle scope se nedělá, protože cache jsou levné a jednoduchost snižuje riziko chyby.
- Při chybě nebo ukončení spojení (události `error` a `end` klienta) se připojí znovu s rostoucím odstupem do 30 s. Po úspěšném `LISTEN` zahodí všechny cache hned, ještě před první notifikací (ADR-136).
- Kontrolní dotaz každých 30 s na vlastním spojení přečte čítač z `platform.settings_version`. Když se liší od poslední známé verze, cache zahodí (zachytí ztracenou notifikaci). Když dotaz selže, spojení zavře a připojí se znovu (odhalí polootevřené TCP spojení). Jde o jeden dotaz na pod za 30 s, ne o kontrolu u každého požadavku, kterou ADR-136 zamítá.
- Metriky: stav připojení posluchače (0 nebo 1), počet zneplatnění a počet nových připojení. Do `api/platform/metrics.ts` se přidají jako čítače a ukazatel ve stejném formátu jako stávající.
- Metoda `stop()` pro řízené ukončení.

**`api/platform/permissions.ts`.** `invalidate()` (`:67`) zůstává jako jediná cesta zneplatnění a volá ho jen posluchač. TTL v `byRole()` (`:40`) zůstává jako pojistka.

**`api/platform/policies.ts`.** `invalidate()` u `storedPolicies` (`:41` až `43`) zůstává a volá ho jen posluchač.

**`api/modules/settings/index.ts`.** V `updatePolicies` (`:113` až `149`) se místo `ctx.policies.invalidate()` na `:146` zavolá v téže transakci `settingsChanged(tx, 'policies')`. Lokální zneplatnění před commitem se odstraní, protože vlastní pod dostane notifikaci jako ostatní a zneplatnění před commitem je chybné.

**`api/modules/access/index.ts`.** `applyRole` (`:68` až `89`) zavolá v téže transakci `settingsChanged(tx, 'permissions')`. Pokryje tím přímou změnu (`:165`) i schválení citlivé žádosti (`:229`). Události `settings.role_permissions_changed` a `settings.role_change_requested` se publikují dál podle ADR-101 pro audit a upozornění, ke zneplatnění se nepoužívají.

**`api/modules/settings` nebo platforma pro flagy (B3).** Změna flagu zavolá `settingsChanged(tx, 'flags')`. Popis v B3.

**`api/main.ts`.** Vytvoří `SettingsListener` nad `config.databaseUrl`, zaregistruje do něj zneplatnění `permissions`, `policies` a po B3 i služby flagů. Spustí ho před `app.listen` (`:47`) a zastaví při ukončení podu (`:54` a dál) po zastavení relay a plánovače.

**`apps/api/test/helpers.ts`.** Pomocná funkce, která sestaví instanci aplikace s vlastním posluchačem, aby test mohl spustit dvě instance nad jednou databází.

**`docs/events/README.md`.** U `settings.policies_changed` a `settings.role_permissions_changed` (`:94` až `95`) se ve sloupci příjemců nahradí „zneplatnění cache do 60 s“ textem, že cache zneplatňuje `pg_notify` podle ADR-136 a událost slouží jen k oznámení.

**`CLAUDE.md` a ADR-101.** ADR-101 má ve stavu doplnit „mechanismus zneplatnění nahrazen ADR-136“. Registr ADR mění vlastník, zadání ho jen uvádí.

### Migrace

Nový soubor v `apps/api/migrations/platform` s dalším pořadovým číslem (dnes poslední je `0005_unaccent.sql`). Založí tabulku `platform.settings_version` s jedním řádkem: `id` (pevně 1, primární klíč s kontrolou hodnoty), `version` (bigint, výchozí 0) a `changed_at`. Řádek vloží sama migrace. Čistě aditivní, žádná změna existujících tabulek.

### Kontrakt

Beze změny. Popisy „projeví se do 60 sekund“ u `updatePolicies` a `PolicySet` zůstávají pravdivé jako horní mez. Zpřesnění textu na „do několika sekund“ je volitelné a patří do v1.22, pokud ji B3 vydá.

### Události

Žádné nové. Jen úprava textu v katalogu (viz výše).

### Testy

- **Dvě instance (nový soubor `apps/api/test/settings-invalidation.test.ts`).** Dvě aplikace s vlastní `PermissionService`, čtečkou politik a posluchačem nad stejnou testovací databází. TTL cache se v testu nastaví na 3600 s, aby test prokázal, že výsledek nezpůsobilo vypršení. Scénář: obě instance obslouží požadavek, který vyžaduje oprávnění role (cache naplněná). Přes instanci A se roli oprávnění odebere. Instance B do 5 s vrátí 403 na stejnou operaci. Stejný scénář pro změnu politiky (například `deal_reopen_enabled` na false, instance B do 5 s odmítne znovuotevření) a po B3 pro vypnutí modulu (instance B do 5 s vrátí 503).
- **Výpadek spojení.** Administrátorské spojení ukončí backend posluchače instance B přes `pg_terminate_backend`. Během výpadku se změní oprávnění role. Po obnovení posluchače instance B změnu respektuje bez čekání na TTL.
- **Rollback.** Změna v transakci, která skončí rollbackem, notifikaci nepošle a čítač se nezmění.
- **Ztracená notifikace.** Čítač se zvýší přímo v databázi bez `pg_notify`. Kontrolní dotaz posluchače cache zahodí do 30 s plus tolerance.
- **Architektonický test.** Každé místo, které zapisuje do `platform.role_permissions`, `settings.policies` nebo `platform.feature_flags`, volá `settingsChanged`. Stačí test nad zdrojovými soubory, který hledá zápisy do těchto tabulek a k nim volání ve stejné funkci.

### Kritéria přijetí

1. Odebrané oprávnění role přestane platit ve všech instancích do 5 s, ověřeno testem se dvěma instancemi.
2. Změna politiky a po B3 i flagu se projeví ve všech instancích do 5 s.
3. Po obnovení spojení posluchače pod zahodí cache okamžitě.
4. Notifikace nenese osobní údaje ani hodnoty nastavení.
5. `invalidate()` volá jen posluchač, žádné zneplatnění uvnitř nepotvrzené transakce nezůstane.
6. Metrika stavu posluchače je na portu 9000.

### Rizika

- **Pooler spojení.** LISTEN nefunguje přes PgBouncer v režimu transakcí. Dnes `deploy/` žádný pooler nemá. Kdyby se zavedl, posluchač musí jít přímo na Postgres. Zapsat do provozní dokumentace.
- **Další spojení.** Každý pod drží jedno spojení navíc, při `maxReplicas: 4` (`deploy/base/hpa.yaml:8`) čtyři.
- **Polootevřené spojení.** Bez kontrolního dotazu by výpadek sítě zůstal neodhalen až do TTL. Kontrolní dotaz a keepalive klienta to řeší.
- **Cache textů jazyků** (`api/modules/i18n/index.ts:71` až `105`) ADR-136 nezmiňuje a zůstává na TTL 60 s. Viz otevřený bod OB-1.

### Odhad

Dev A, 2 až 3,5 MD (backlog 2 až 3 MD). Rozdíl tvoří kontrolní dotaz a test výpadku spojení.

---

## B3. Feature flagy a kill switch (ADR-137, implementuje ADR-34)

### Cíl a ADR

ADR-137: flagy a kill switch jsou v tabulce schématu platform, mění je držitel `crm:settings:admin` přes nastavení s povinným důvodem a auditem. Změna se projeví do několika sekund podle ADR-136. Vypnutý modul vrací u svých operací 503 s typem `module-disabled`, jeho handlery čekají ve stavu failed bez započítání pokusů a jeho úlohy neběží. Obsluha výmazu běží dál podle ADR-83. Moduly platform, audit, access, settings a privacy vypnout nejde. Flag margin_rules z ADR-50 je první funkční flag. Úkol zahrnuje UI v `apps/web`.

### Současný stav

- `ModuleDefinition` (`api/platform/modules.ts:68` až `84`) nemá žádné pole pro vypnutí a v kódu není místo, které modul vypíná (registr modulů, nesoulad N1).
- Trasy se registrují v `api/app.ts:118` až `133`, obsluha `handle()` na `:137` až `229` ověří token, oprávnění (`:148`) a parametry a u zápisu otevře transakci s idempotencí (`:217` až `228`).
- Relay outboxu (`api/platform/events.ts:156` až `204`) volá handlery bez ohledu na modul. Handler (`:106`) nezná svůj modul. Selhání zvyšuje pokusy v inboxu (`:185` až `188`, `:213`) a v outboxu (`:197` až `198`) a po 5 pokusech přepne položku do dead.
- `eventHandlersOf` (`api/platform/erasure.ts:59` až `61`) spojí handlery modulů a účastníky výmazu `erasure:<modul>` (`:17` až `56`) do jednoho seznamu bez vazby na modul. Komentář na `:14` až `16` už počítá s tím, že výmaz běží i u vypnutého modulu.
- Plánovač (`api/platform/scheduler.ts:35` až `49`, `:57` až `75`) spouští všechny úlohy. Typ `Job` (`:17`) modul nezná.
- Hledání spojí poskytovatele všech modulů při sestavení registru (`api/modules/search/index.ts:10` až `18`, `:36` až `40`).
- Flag margin_rules je jen v komentáři `api/modules/processes/discounts.ts:151` až `153`. `evaluate()` (`:154` až `174`) přeskočí každé pravidlo s `max_margin_percent` natvrdo (`:160`). Snapshot má `margin_percent` vždy null (`:132`, `:144`). Kontrakt to popisuje u `DiscountRule` (`crm-openapi-v1.21.yaml:1181`).
- Na vypnutý modul už odkazují ADR-83, kontrakt (`crm-openapi-v1.21.yaml:1619`) a katalog událostí (`docs/events/README.md:30`).
- UI: navigace oblastí `web/app/Shell.tsx:20` až `29`, sekce nastavení `web/features/settings/SettingsLayout.tsx:7` až `19`, routy `web/app/App.tsx:36` až `51`, načtení relace s politikami `web/app/App.tsx:69`. `ProblemAlert` zná 503 jen obecně (`web/components/ProblemAlert.tsx:17`, `:30`). Pravidla slev ukazují maržovou podmínku bez informace, že je neaktivní (`web/features/settings/DiscountRulesPage.tsx:32` až `33`, threat model T13).

### Moduly, které nejde vypnout, a proč

Podle ADR-137:

| Modul | Proč nejde vypnout |
|---|---|
| platform | Outbox, inbox, idempotence, registr uživatelů, plánovač, úklid. Bez něj nefunguje žádný jiný modul. |
| audit | Čtení auditu. Vypnutí by ztratilo průkaznost a ADR-137 výslovně chrání audit. Zápis auditu je funkce platformy a běží vždy. |
| access | Oprávnění rolí a schvalování citlivých změn druhou osobou (ADR-78). Bez něj nejde oprávnění opravit ani odebrat. |
| settings | Politiky, číselníky, náhled e-mailů a po B3 i samotné flagy. Vypnutí settings by znemožnilo modul znovu zapnout. |
| privacy | Výmaz osobních údajů a jeho lhůty (ADR-59, ADR-83). Vypnutí by zastavilo zákonné povinnosti. |

Seznam se drží v kódu platformy jako konstanta, ne v databázi, aby ho nešlo vypnout přes API. Změna seznamu znamená nový ADR. Moduly org a i18n jsou zvláštní případ (viz OB-2): `getCurrentUser` a `listUsers` patří modulu org (`api/modules/org/index.ts:113`, `:139`) a `getMessageBundle` modulu i18n, a obě operace UI volá při startu (`web/app/App.tsx:69`). Jejich vypnutí by znemožnilo přihlášení do UI.

### Chování vypnutého modulu

| Vstup do modulu | Chování při vypnutí |
|---|---|
| Operace API modulu (čtení i zápis) | Po ověření tokenu a oprávnění, před validací parametrů a před otevřením transakce vrátí 503 s typem `module-disabled`. Klíč idempotence se nerezervuje, takže opakování po zapnutí projde. 401 a 403 mají přednost, aby odpověď neprozradila stav modulu nepřihlášenému. |
| Handler události | Relay handler nevolá. Položku inboxu zapíše ve stavu failed s kódem `module_disabled`, pokusy nezvýší. Outbox zůstane nepublikovaný a další pokus naplánuje s pevným odstupem (návrh 60 s, konfigurace relay) bez zvýšení `attempts` v outboxu, aby se odstup nenafukoval po dobu vypnutí. Po zapnutí se zpracuje při nejbližším pokusu v pořadí outboxu. Do dead nikdy nepřejde jen kvůli vypnutí. |
| Úloha plánovače | Plánovač ji přeskočí. Po zapnutí poběží v nejbližším cyklu. Úloha nesmí dohánět zmeškané běhy jinak než svou vlastní logikou (například `processes.sla` najde všechny propadlé lhůty sama). |
| Obsluha výmazu `erasure:<modul>` | Běží vždy (ADR-83, ADR-137). Relay ji pozná podle příznaku, ne podle jména. Nástroj `reapply-erasures` (`api/platform/erasure.ts:96` a dál) flagy nečte. |
| Poskytovatel hledání | Hledání poskytovatele vypnutého modulu vynechá, jako by skupina neexistovala. Jinak by data vypnutého modulu dál vracelo `searchRecords`. Návrh, viz OB-3. |
| Účastník sloučení (`mergeParticipant`) | Běží dál, protože sloučení firmy nebo kontaktu musí přepojit všechny odkazy v téže transakci (ADR-68, ADR-82). Návrh, viz OB-3. |
| Veřejné funkce a porty volané jinými moduly v jejich transakci | Běží dál. Například brány obchodu vyhodnocuje modul processes (`api/modules/processes/index.ts:16`, `:37`) a převod podprocesů při konverzi leadu (`:71`). Kill switch zavírá vstupní body modulu, ne jeho funkce v transakci jiného modulu, jinak by se rozpadla konzistence (ADR-66, ADR-72). Důsledek: u vypnutého processes obchod bránou neprojde, protože podproces nelze spustit. Je to fail-closed a přijatelné. Viz OB-3. |
| Výjimka rozsahu dat (`scopeExceptions`) | Beze změny. Operace vypnutého modulu stejně vrací 503. |
| Ukazatele metrik (`gauges`) | Běží dál, metriky mají být vidět i u vypnutého modulu. |

### Funkční flag margin_rules a napojení na `processes/discounts.ts`

- Flag patří modulu processes, výchozí stav vypnuto.
- `evaluate()` (`discounts.ts:154`) dostane parametr, zda platí pravidla s marží. Podmínka na `:160` přeskočí pravidlo s `max_margin_percent` jen při vypnutém flagu. Při zapnutém flagu se maržová podmínka vyhodnotí podle ADR-81: splněna, když je marže nižší nebo rovna prahu, nebo když marži nelze spočítat. Do `triggered` se zapíše klíč maržové podmínky (návrh `margin`), který `approvalView` bez `crm:products:cost` dál skryje (`:233`).
- Hodnotu flagu čtou oba volající `evaluate()`: `startApproval` (`:288` až `289`) přes `RequestContext` a `discountGateState` (`:467` až `477`). `discountGateState` dnes dostává jen `db`, proto se do něj a do `discountGateStatus` (`:488`) a `discountGate` (`:480`) předá čtečka flagů. Vede to přes port bran obchodu, který mění B5, proto je nutné se s B5 sladit.
- Audit vyhodnocení podle ADR-93 (`:290` až `291`) zůstává. Kontrakt (`crm-openapi-v1.21.yaml:866`) podmiňuje audit při průchodu branou aktivním pravidlem s marží. Při vypnutém flagu takové pravidlo aktivní není.
- **Důsledek zapnutí před ERP.** `margin_percent` je dnes vždy null (`discounts.ts:144`), protože nákupní ceny neexistují (C4). Zapnutí flagu před C4 tedy podle ADR-81 splní maržovou podmínku u každého obchodu se slevou a každé maržové pravidlo vyžaduje svou úroveň. Zadání to technicky neblokuje, protože ADR-50 jen říká, kdy se má flag zapnout. UI zobrazí varování (viz UI). Viz OB-4.
- **Důsledek pro brány.** Brána se vyhodnocuje podle pravidel platných v okamžiku přechodu (kontrakt `:862` až `864`). Po zapnutí flagu může obchod, který dřív schválení nevyžadoval, při dalším přechodu vrátit 409 s branou missing. Schválení, jehož snapshot odpovídá obchodu, bránu dál splní, protože `sameSnapshot` (`:149`) porovnává částky, ne úroveň. Je to stejné chování jako při změně pravidla slevy.

### Změny po souborech (API)

**`api/platform/features.ts` (nový).** Služba `FeatureFlags` s cache 60 s jako pojistkou a se zneplatněním z posluchače B2. Rozhraní pro ostatní: `moduleEnabled(moduleId)` a `featureEnabled(key)`. Čte `platform.feature_flags` a chybějící řádek nahradí výchozí hodnotou (modul zapnutý, funkční flag podle katalogu v kontraktu). Konstanta nevypnutelných modulů. Funkce pro zápis změny, kterou volá jen operace modulu settings: ověří klíč, nevypnutelnost a verzi, zapíše řádek, zavolá `settingsChanged(tx, 'flags')`, publikuje `settings.feature_flag_changed` a zapíše audit s důvodem. Podle ADR-139 jde do tabulky platformy jen přes tuto funkci.

**`api/platform/contract.ts`.** Načte nový katalog funkčních flagů `x-feature-catalog` (klíč, modul, výchozí hodnota, popis). Rozšíření nezačíná hlídanými prefixy (`:45`), start tedy nezastaví, ale loader ho musí znát, jinak by katalog nebyl k dispozici. Operace dostane seznam dokumentovaných kódů odpovědí, aby architektonický test mohl ověřit 503 (viz Testy).

**`api/platform/modules.ts`.** `RequestContext` (`:14` až `38`) dostane čtečku flagů pro funkční flagy. `checkRegistry` (`:86` až `116`) ověří, že každý modul nevypnutelného seznamu v registru existuje a že modul každého funkčního flagu z katalogu je registrovaný.

**`api/app.ts`.** `buildApp` dostane službu flagů v `AppDeps` (`:18` až `30`). V `handle()` hned za `authorize` (`:148`) zkontroluje `moduleEnabled(module.id)` a při vypnutí vyhodí chybu 503 `module-disabled`. Do `base` kontextu (`:169` až `188`) přidá čtečku flagů.

**`api/platform/problem.ts`.** Nová chyba `moduleDisabled` se statusem 503 a slugem `module-disabled`, detail klíčem `api.platform.modul_je_vypnuty` s parametrem id modulu.

**`api/platform/events.ts`.** Typ `Handler` (`:106`) dostane id modulu a příznak „běží i u vypnutého modulu“. `HandlerTools` (`:105`) dostane čtečku flagů. `deliver()` (`:156` až `204`) před voláním handleru (`:182`) ověří modul. U vypnutého zapíše failed s kódem `module_disabled` bez zvýšení pokusů a označí událost jako čekající s pevným odstupem bez zvýšení `attempts` v outboxu (`:191` až `203`). `recordInbox` (`:206` až `219`) dostane variantu bez zvýšení pokusů. Tvar `last_error` sladit s B6.

**`api/platform/erasure.ts`.** `eventHandlersOf` (`:59` až `61`) doplní handlerům modulů id modulu a účastníkům výmazu příznak „běží vždy“.

**`api/platform/scheduler.ts`.** Typ `Job` (`:17`) dostane id modulu. `JobContext` (`:9`) dostane čtečku flagů. `run()` (`:57` až `75`) úlohu vypnutého modulu nespustí a vrátí null stejně jako u cizího zámku. `housekeepingJob` (`:79`) patří modulu platform.

**`api/main.ts`.** Vytvoří `FeatureFlags`, zaregistruje její zneplatnění do posluchače B2, předá ji do `buildApp`, `OutboxRelay` a `Scheduler`. Úlohám modulů doplní id modulu při sestavení seznamu (`:43`).

**`api/modules/search/index.ts`.** `searchRecords` (`:36` až `40`) vynechá poskytovatele, jehož modul je vypnutý. Mapa poskytovatelů (`:11` až `18`) si zapamatuje id modulu.

**`api/modules/settings/index.ts`.** Nové operace `listFeatureFlags` a `setFeatureFlag` (viz Kontrakt). Obě jen volají funkce `api/platform/features.ts`. Modul settings je nevypnutelný, takže nastavení flagů je vždy dostupné.

**`api/modules/processes/discounts.ts`.** Napojení margin_rules podle předchozí části. Komentář na `:151` až `153` se upraví.

**`i18n/messages/cs-CZ.json`.** Klíče `api.problem.module_disabled`, `api.platform.modul_je_vypnuty`, chyby nastavení flagů (neznámý klíč, nevypnutelný modul) a texty UI (viz níže).

### Změny po souborech (UI, Dev C)

**`web/features/settings/FeaturesPage.tsx` (nová).** Sekce nastavení „Moduly a funkce“ na `/settings/features`. Tabulka s názvem modulu nebo funkce (přeložený klíč podle id, nikdy text natvrdo), typem (modul nebo funkce), stavem, štítkem „Nelze vypnout“ u nevypnutelných modulů a údajem Naposledy změnil přes `ChangedCell` (ADR-123). Akce Vypnout nebo Zapnout otevře `ConfirmDialog` s povinným důvodem. U vypnutí modulu dialog vyjmenuje důsledky: operace vrací chybu, handlery a úlohy čekají, výmaz běží dál. U zapnutí margin_rules dialog varuje, že bez nákupních cen z ERP se podmínka marže splní u každého obchodu se slevou (ADR-81). Odeslání s If-Match, 412 ukáže `ConflictAlert`, po uložení se zavolá `refresh()` relace (`web/app/Session.tsx:6`), aby se navigace přepočítala. Vzhled podle stávajících sekcí, žádné prvky převzaté ze Salesforce (ADR-71).

**`web/features/settings/SettingsLayout.tsx`.** Do `SECTIONS` (`:7` až `19`) přibude sekce features s oprávněním `crm:settings:admin`. Sekce modulů, které lze vypnout (pipelines patří deals, discount-rules a definitions patří processes, org patří org, languages patří i18n), dostanou id modulu a při vypnutém modulu se nezobrazí.

**`web/app/App.tsx`.** Route `features` vedle ostatních sekcí (`:36` až `51`). `Bootstrap` načte při startu vedle politik i `listFeatureFlags` (`:69`) a relace dostane funkci `moduleEnabled(id)`.

**`web/app/Session.tsx`.** Typ `Session` (`:6`) rozšířit o `moduleEnabled`.

**`web/app/Shell.tsx`.** `AREAS` (`:20` až `29`) dostanou id modulu (work processes, tasks tasks, accounts a contacts core, leads leads, deals deals, duplicates dedupe) a filtr na `:118` skryje oblast vypnutého modulu. Stejně tlačítko Nový (`CREATE`, `:32` a dál).

**`web/components/ProblemAlert.tsx`.** Pro 503 s typem končícím `module-disabled` vlastní text „Tato část aplikace je dočasně vypnutá.“ bez tlačítka Zkusit znovu (`:17`, `:30`).

**`web/features/settings/DiscountRulesPage.tsx`.** U pravidla s maržovou podmínkou nebo s `margin_condition_hidden` (`:32` až `33`) štítek „Neaktivní, dokud není zapnuta funkce Pravidla podle marže“, když je margin_rules vypnutý. Řeší doporučení T13 z threat modelu.

**`apps/web/test/fakeApi.ts` a `apps/web/demo/main.tsx`.** Testovací API v paměti dostane obě nové operace, aby ukázka a testy v prohlížeči fungovaly (`fakeApi.ts:302`, `:675` jsou vzory pro politiky).

**`i18n/messages/cs-CZ.json`.** Klíče sekce, názvů modulů a funkcí, dialogů, štítků a varování.

### Migrace

Nový soubor v `apps/api/migrations/platform`. Tabulka `platform.feature_flags`: `key` (text, primární klíč, například `module.deals` nebo `feature.margin_rules`), `enabled` (boolean, povinný), `version` (integer), `changed_by` (uuid, nulovatelný), `changed_at` (timestamptz, nulovatelný). Řádek vzniká až první změnou, chybějící řádek znamená výchozí hodnotu. Migrace žádné řádky nevkládá, aby výchozí stav určoval kontrakt a registr. Důvod změny je jen v auditu, ne v tabulce, stejně jako u politik. Aditivní, bez změny existujících tabulek.

### Kontrakt v1.22

**Nové rozšíření `x-feature-catalog`** na úrovni dokumentu: seznam funkčních flagů s položkami `key`, `module`, `x-default` a `description`. První položka `margin_rules`, modul processes, výchozí false, popis podle ADR-50, ADR-64 a ADR-81. Moduly se do katalogu nepíšou, kill switch má každý registrovaný modul, aby nový modul nevyžadoval změnu kontraktu.

**Nová schémata.**
- `FeatureFlag`: `key` (string, vzor `^(module|feature)\.[a-z_]+$`), `kind` (enum module, feature), `module_id` (string), `enabled` (boolean), `default_enabled` (boolean, jen pro čtení), `locked` (boolean, jen pro čtení, true u nevypnutelných modulů), `changed_by` (`[string, 'null']`, uuid), `changed_at` (`[string, 'null']`, date-time), `version` (integer, jen pro čtení).
- `FeatureFlagUpdate`: povinné `enabled` (boolean) a `reason` (string, minLength 1, maxLength 500).

**Nová odpověď `ModuleDisabled`:** 503, `application/problem+json`, schéma Problem, popis „Modul je vypnutý feature flagem nebo kill switchem (ADR-137). Typ module-disabled.“

**Nové operace.**

| Metoda a cesta | operationId | Oprávnění | Tělo | Odpovědi |
|---|---|---|---|---|
| GET `/v1/settings/features` | `listFeatureFlags` | `[]`, operace se přidá do `x-authenticated-only` | žádné | 200 objekt s `items` (pole `FeatureFlag`), 401 |
| PUT `/v1/settings/features/{key}` | `setFeatureFlag` | `[crm:settings:admin]` | `FeatureFlagUpdate` | 200 `FeatureFlag` s hlavičkou ETag, 401, 403, 404 neznámý klíč, 412 neshoda verze, 422 chyba těla nebo nevypnutelný modul, 428 chybí If-Match u flagu, který už má uložený řádek |

Čtení flagů pro každého přihlášeného je stejné jako u `getPolicies`, protože podle nich se chová UI. Flagy nenesou osobní údaje. Parametr cesty `key` se popíše jako string se stejným vzorem jako `FeatureFlag.key`. Hlavička If-Match se chová jako u `setMailVisibility`: první nastavení bez ní, změna uloženého flagu s ní. Odmítnutí nevypnutelného modulu je 422 podle vzoru „roli admin nelze odebrat crm:settings:admin“.

**Úpravy existujících míst.**
- Každá operace modulu, který lze vypnout, dostane odpověď `'503': { $ref: '#/components/responses/ModuleDisabled' }`. Operace, které už 503 mají (například `getEmailBody`), ponechají odkaz na Problem a do popisu se doplní module-disabled.
- `DiscountRule` (`crm-openapi-v1.21.yaml:1181`): odkaz na flag margin_rules z `x-feature-catalog` místo obecného ADR-34.
- `x-permission-rules.x-authenticated-only` (`:190` a dál): přidat `listFeatureFlags`.
- Popis na `:1619` (výmaz u vypnutého modulu) zůstává, doplní se odkaz na ADR-137.

### Události

Nová událost `settings.feature_flag_changed` verze 1 do `docs/events/schemas/` a do tabulky katalogu.
- Producent nastavení, agregát `feature_flags` s pevným `aggregate_id` `6f1c2a00-0000-4000-8000-000000000003` (další volné id v tabulce pevných agregátů v `docs/events/README.md:14` až `27`). `aggregate_version` je nová hodnota čítače verze nastavení z B2, která roste monotónně.
- `data` s `additionalProperties: false`: `key` (string), `kind` (module, feature), `enabled` (boolean), `settings_version` (integer). Důvod změny (volný text) do události nepatří.
- Hlavní příjemci: žádný povinný. Zneplatnění cache řeší `pg_notify` (ADR-136). Událost slouží k oznámení a pro budoucí alerting.
- V pravidlech katalogu u bodu Výmaz (`:30`) doplnit odkaz na ADR-137.

### Testy

**API (Postgres).**
- Vypnutý modul (například tasks): čtení i zápis vrací 503 s typem `.../module-disabled`, 401 a 403 mají přednost, klíč idempotence se nerezervuje a po zapnutí stejný požadavek se stejným klíčem projde jako nový.
- Nevypnutelné moduly: pokus o vypnutí každého z pěti vrací 422.
- Nastavení: bez důvodu 422, bez `crm:settings:admin` 403, neznámý klíč 404, první nastavení bez If-Match, další bez If-Match 428, se starou verzí 412. Změna zapíše audit s důvodem, publikuje `settings.feature_flag_changed` a zvýší čítač verze.
- Handler vypnutého modulu (dedupe s `dedupe.detect`, nebo leads s `leads.first_contact`): po deseti cyklech relay je položka inboxu failed s nulovým počtem pokusů a s kódem `module_disabled`, outbox nepublikovaný a ne dead. Po zapnutí se zpracuje a outbox se označí publikovaný. Ostatní handlery téže události se zpracují i během vypnutí.
- Úloha vypnutého modulu (`deals.hold_expiry`) neběží, po zapnutí poběží.
- Výmaz: žádost o výmaz projde všemi fázemi, i když jsou moduly tasks, activities a deals vypnuté (ADR-83).
- Hledání: při vypnutém deals nevrátí skupinu obchodů, ostatní skupiny ano.
- margin_rules: s vypnutým flagem se pravidlo s marží neuplatní (současné chování). Se zapnutým flagem obchod se slevou splní maržovou podmínku při chybějící marži (ADR-81), úroveň se vyžaduje, `triggered_by` bez `crm:products:cost` je null a `GET /v1/deals/{id}/gates` vrací stejný výsledek jako přechod (ADR-119).
- Dvě instance: vypnutí modulu přes instanci A se projeví 503 v instanci B do 5 s (společně s B2).

**Architektonické testy (`apps/api/test/architecture.test.ts`).**
- Každá operace modulu mimo nevypnutelný seznam má v kontraktu odpověď 503.
- Každý modul nevypnutelného seznamu existuje v registru a modul každého flagu z `x-feature-catalog` je registrovaný.
- Každý handler a úloha mají id existujícího modulu, účastníci výmazu mají příznak „běží vždy“.

**UI.** `apps/web/test/settings.test.tsx`: výpis, štítek nevypnutelného modulu, dialog s povinným důvodem, varování u margin_rules, 412. `apps/web/test/app.test.tsx`: skrytí oblasti navigace a sekce nastavení vypnutého modulu, text 503 module-disabled. `apps/web/e2e/screens.spec.ts`: kontrola axe a šířky 320 CSS px pro `/settings/features` a dialog (ADR-134).

### Kritéria přijetí

1. Admin vypne a zapne každý vypnutelný modul přes UI i API s důvodem a auditem, bez nasazení.
2. Vypnutí se projeví ve všech podech do 5 s, operace vrací 503 `module-disabled`.
3. Handlery vypnutého modulu čekají ve stavu failed bez započítání pokusů a po zapnutí doběhnou. Do dead se kvůli vypnutí nedostanou.
4. Úlohy vypnutého modulu neběží. Výmaz běží u všech modulů bez ohledu na flagy.
5. Pět nevypnutelných modulů vypnout nejde (API 422, UI bez akce).
6. margin_rules řídí uplatnění maržových pravidel při spuštění schválení i při vyhodnocení brány, výchozí stav vypnuto.
7. Kontrakt v1.22 projde validátorem a architektonické testy projdou.
8. Nová obrazovka projde kontrolou axe podle WCAG 2.2 AA.

### Rizika

- **Dlouhé vypnutí.** Nepublikované události vypnutého modulu se úklidem nemažou (`scheduler.ts:83` maže jen publikované), ale po 30 dnech už k nim nemusí existovat PITR. Návaznost na B1 a provozní pravidlo „kill switch je dočasný“.
- **Pořadí po zapnutí.** Handler vypnutého modulu zpracuje nahromaděné události v pořadí outboxu. Handlery musí dál zahazovat starší `aggregate_version`, než už zpracovaly (pravidlo katalogu).
- **Kaskáda závislostí.** Vypnutí modulu, na kterém závisí jiné (core, deals, processes), nechá závislé moduly běžet nad jeho funkcemi. U processes to zablokuje brány obchodu. Admin to musí vědět, proto dialog vyjmenuje závislé moduly z registru. Viz OB-3.
- **Zapnutí margin_rules před ERP** vyžádá maržové úrovně u každého obchodu se slevou. Viz OB-4.
- **Souběh s B5 a B6** ve stejných souborech (`events.ts`, porty bran). Nutná domluva pořadí slučování.

### Odhad

7 až 10 MD celkem (backlog 6 až 10 MD). Dev A 5 až 7 MD (služba flagů, relay, plánovač, hledání, margin_rules, kontrakt, události, testy). Dev C 2 až 3 MD (obrazovka, navigace, ProblemAlert, pravidla slev, testovací API, testy).

---

## B4. Stav uživatele z Keycloaku a ověření owner_id a assignee_id (ADR-138)

### Cíl a ADR

ADR-138 upřesňuje ADR-23, ADR-76 a ADR-90. Zdrojem stavu uživatele je Keycloak. Úloha plánovače čte přes Admin API s účtem služby, který má jen právo číst uživatele, a zakázané a smazané uživatele označí v `platform.users` jako `active false`. Přihlášení s platným tokenem stav nepřepíše, pokud ho úloha nastavila na false. Neaktivní uživatel nemůže být vlastníkem, řešitelem ani schvalovatelem. Zápis `owner_id` a `assignee_id` ověřuje známého aktivního uživatele, jinak 422. Neaktivní schvalovatel je nedostupný podle ADR-76. Synchronizace celého adresáře je zamítnutá, kontroluje se jen stav uživatelů, kteří se už přihlásili.

### Současný stav

- `UserRegistry.touch` zapisuje `active: true` při každém zápisu (`api/platform/users.ts:34` při vložení a `:36` při konfliktu). Nic jiného `active` nemění (threat model O5, T04).
- `knownUser` (`users.ts:59` až `63`) vrací `active`, `usersWithRole` (`:67` až `70`) a `PermissionService.usersWith` (`api/platform/permissions.ts:60` až `65`) filtrují aktivní. `listUsers` vrací jen aktivní (`api/modules/org/index.ts:139` až `141`). Kontroly existují, ale protože `active` je vždy true, nic neodfiltrují.
- Řešitelé a schvalovatelé už `active` ověřují: `eligible` (`api/modules/processes/instances.ts:101` až `105`), přidělení podle definice (`:110` až `123`), `resolveApprover` (`api/modules/processes/discounts.ts:187` až `213`, kontrola na `:189` až `193`), přeřazení schvalovatele (`:441`), uživatel ve fázi definice (`api/modules/processes/definitions.ts:84` až `85`).
- `owner_id` se neověřuje vůbec (threat model O7, T09): firma `api/modules/core/accounts.ts:52` až `63` a `:130`, kontakt `api/modules/core/contacts.ts:77` až `93` a `:156`, obchod `api/modules/deals/deals.ts:191` až `235` a `:336`, lead `api/modules/leads/index.ts:227` a `:266`. `assignee_id` úkolu se neověřuje: `api/modules/tasks/index.ts:166` a `:192`. Kontrakt hlídá jen formát UUID (`crm-openapi-v1.21.yaml:387` až `391` a další schémata Create a Update).
- Konverze leadu zakládá firmu, kontakt a obchod s vlastníkem leadu (`api/modules/leads/index.ts:383`, `:387` až `393`, `:399` až `407`).
- V repozitáři není klient Admin API Keycloaku ani konfigurace účtu služby. NetworkPolicy povoluje API spojení do namespace keycloak na portu 8443 (`deploy/base/networkpolicy.yaml:47` až `49`).
- Tabulka `platform.users` (`apps/api/migrations/platform/0002_users.sql`) má `active` s výchozí hodnotou true a nemá údaj o tom, kdy a proč se stav změnil.

### Práva účtu služby v Keycloaku

Nastavuje správce Keycloaku přes Terraform v repozitáři realmu s revizí druhou osobou (ADR-23, ADR-90). CRM v realmu nic nezakládá.

- **Klient:** důvěrný klient v realmu crm (návrh názvu `crm-user-status`). Zapnuté ověření klienta a role účtu služby. Vypnutý standardní tok, přímé udělení přístupu i implicitní tok, takže se pod ním nikdo nepřihlásí. Grant client credentials.
- **Role účtu služby:** jen klientská role `view-users` klienta `realm-management`. Žádná další, zejména ne `manage-users`, `view-realm`, `manage-realm` ani `impersonation`. Ve Keycloaku je `view-users` složená role, zahrnuje `query-users` a `query-groups`. Úloha volá jen čtení uživatele podle id.
- **Proč ne užší:** vestavěné role Keycloaku užší čtení než `view-users` nenabízejí. Role dovoluje číst všechny údaje uživatelů realmu, ne jen stav. Úloha z odpovědi použije jen příznak `enabled` a odpověď neloguje ani neukládá. Pokud nasazená verze Keycloaku nabízí jemná administrátorská oprávnění omezující čtení na skupinu uživatelů, správce Keycloaku je může použít, ověří se při nastavení.
- **Tajemství:** klientské tajemství ve správci klíčů s rotací (ADR-30), návrh klíče `crm/keycloak-sync`. Do `deploy/base/externalsecret.yaml` (ExternalSecret `crm-api`, `:14` až `26`) přibude položka pro tajemství klienta. Nikdy v gitu.
- **Síť:** Admin API přes interní adresu Keycloaku. Stávající pravidlo NetworkPolicy (`networkpolicy.yaml:47` až `49`) stačí, pokud Admin API běží na stejné službě a portu. Ověřit ve staging spolu s P1 z threat modelu (JWKS).

### Promítnutí do ADR-76 a dostupnosti schvalovatelů

- Po B4 začnou existující kontroly `active` skutečně fungovat. Deaktivovaný uživatel přestane být vybírán jako schvalovatel úrovně (`resolveApprover`), řešitel fáze (`assignmentFor`, `eligible`), držitel fronty role (`usersWithRole`) a příjemce upozornění podle oprávnění (`usersWith`, ADR-122).
- Nedostupnost se řeší podle `approver_unavailable_action` ze snapshotu: escalate přidělí dalšímu nadřízenému, reject_start spuštění odmítne (ADR-76). Fronta role, jejíž držitelé jsou všichni neaktivní, je nedostupná a eskaluje (ADR-97, `discounts.ts:205` až `211`).
- **Už přidělené kroky.** ADR-86 počítá s tím, že schvalovatel „vypadne až po spuštění“: s reject_start zůstane úroveň unassigned bez eskalace, s escalate se eskaluje. Dnes pro to v kódu není spouštěč. Zadání proto navrhuje novou událost `user.status_changed` a handler modulu processes, který při deaktivaci uživatele:
  - u čekající úrovně schválení slevy přidělené tomuto uživateli určí schvalovatele znovu podle snapshotu (escalate eskaluje, reject_start nechá úroveň unassigned),
  - u čekající úrovně s frontou role ověří, zda fronta má ještě aktivního oprávněného držitele, jinak postupuje stejně,
  - u aktivního předprodeje a právní kontroly přidělené tomuto uživateli nastaví unassigned s příčinou `no_eligible_assignee`, kterou `process.assignee_changed` už zná.
  Je to rozšíření nad doslovný text ADR-138, proto je zároveň otevřeným bodem OB-5. Bez něj zůstane úkol u neaktivního schvalovatele, dokud ho držitel `crm:processes:manage` ručně nepřeřadí.
- **Fronta role a platný token.** `isActor` (`instances.ts:95` až `99`) bere role z tokenu, ne z registru. Uživatel zakázaný v Keycloaku může do vypršení access tokenu ještě rozhodnout úkol ve frontě role. Viz OB-6.
- **Pilot a dva admini.** Deaktivace jednoho ze dvou pilotních adminů zablokuje schvalování citlivých oprávnění a výmazu druhou osobou (ADR-59, ADR-78). Provozní upozornění, ne změna kódu.

### Změny po souborech

**`api/platform/keycloak.ts` (nový).** Rozhraní `UserDirectory` s jedinou metodou, která pro id uživatele vrátí `enabled`, `disabled` nebo `deleted`. Implementace přes Admin API: token z koncového bodu tokenů realmu grantem client credentials, uložený do vypršení se rezervou, čtení `GET /admin/realms/{realm}/users/{id}`. Odpověď 200 s `enabled` true nebo false, 404 znamená smazaného uživatele. Jakákoli jiná odpověď nebo vypršení časového limitu (návrh 5 s) je chyba, ne stav. Do logu jen status a kód chyby, nikdy tělo odpovědi. V testech se rozhraní nahradí náhradou.

**`api/platform/users.ts`.**
- `touch()` (`:22` až `52`) při konfliktu nemění `active` (`:36`). Při prvním vložení (`:34`) zůstává true, protože nový uživatel se právě přihlásil.
- Nová úloha plánovače `platform.user_status_sync` patřící modulu platform. V jednom běhu vezme dávku uživatelů z `platform.users` s nejstarší poslední kontrolou (návrh 50), pro každého zjistí stav z `UserDirectory` a podle něj:
  - `disabled` nebo `deleted` u aktivního: `active false`, `deactivated_at`, `deactivation_cause`, zvýší `version`, zapíše audit `user.deactivated` (systém, `changed_fields` `active`) a publikuje `user.status_changed`,
  - `enabled` u neaktivního: `active true`, smaže příčinu deaktivace, zvýší `version`, audit `user.reactivated` a `user.status_changed`,
  - beze změny jen zapíše čas kontroly,
  - chyba u jednoho uživatele nic nemění, započítá se do metriky a dávka pokračuje. Úloha nikdy nedeaktivuje kvůli chybě nebo nedostupnosti Keycloaku.
- Metriky: počet neúspěšných kontrol a čas posledního úspěšného běhu, aby šlo nastavit alert na zastavenou synchronizaci.
- Nová funkce `requireActiveUsers(db, položky)` pro ověření zápisu, kde položka je název pole a id. Vyhodí 422 s chybou u každého pole, jehož id není v `platform.users` nebo má `active false`. Klíč chyby `api.platform.uzivatel_neni_aktivni`. Jeden dotaz pro všechna pole.

**`api/platform/config.ts`.** Nové proměnné: adresa Admin API (výchozí odvozená z `OIDC_ISSUER`, přepsatelná na interní adresu), realm, id klienta, tajemství klienta a interval úlohy (návrh 300 s). Bez konfigurace aplikace nenastartuje, ledaže prostředí výslovně nastaví vypnutí synchronizace (jen pro lokální vývoj a overlay dev). Tiché přeskočení by byla obezlička.

**`api/main.ts`.** Úlohu přidá do plánovače vedle `housekeepingJob` (`:43`).

**`deploy/base/kustomization.yaml`, overlay a `deploy/base/externalsecret.yaml`.** Nové proměnné prostředí a tajemství klienta. Overlay staging a prod se synchronizací zapnutou.

**Ověření vlastníka a řešitele.** Ověřuje se jen hodnota, která se zapisuje z těla požadavku. Úprava záznamu, jehož vlastník už neaktivní je, bez změny vlastníka projde, protože změny se počítají jen pro odlišnou hodnotu (například `accounts.ts:130`).
- `api/modules/core/accounts.ts`: `createAccount` (`:112`) a `updateAccount` (`:122`, změna na `:130`).
- `api/modules/core/contacts.ts`: `createContact` (`:138`) a `updateContact` (`:148`, změna na `:156`).
- `api/modules/deals/deals.ts`: `createDeal` (`:287`) a `updateDeal` (`:311`, změna na `:336`), před kontrolou aktivního schválení (`:338`).
- `api/modules/leads/index.ts`: `createLead` (`:210`, hodnota na `:227`) a `updateLead` (`:256`, změna na `:266`). Null vlastníka leadu se neověřuje.
- `api/modules/tasks/index.ts`: `createTask` (`:155`) jen při zadaném `assignee_id` (bez něj je řešitelem autor, `:166`) a `updateTask` (`:185`, změna na `:192`).
- `api/modules/leads/index.ts` `convertLead` (`:331`): před založením záznamů ověří vlastníka leadu a při neaktivním vrátí 422 s polem `owner_id`, protože konverze zapisuje `owner_id` do tří nových záznamů (ADR-138). Uživatel nejdřív změní vlastníka leadu. Viz OB-7.
- Podprocesy: `assignee_id` už ověřuje `eligible` (`instances.ts:261` až `263`, `:388` až `389`) a přeřazení schvalovatele (`discounts.ts:441`). Beze změny, po B4 začnou fungovat.

**`api/modules/processes` (handler `user.status_changed`).** Nový handler v `eventHandlers` modulu processes podle části o ADR-76. Pro každý dotčený podproces zapíše historii, audit a událost stejně jako stávající přeřazení (`discounts.ts:452` až `453`, `instances.ts:392` až `398`). Podléhá kill switchi modulu processes (B3).

**`i18n/messages/cs-CZ.json`.** Klíč `api.platform.uzivatel_neni_aktivni` (například „Uživatel neexistuje nebo není aktivní.“) a případně klíč pro konverzi.

**UI.** Výběr vlastníka, řešitele a schvalovatele bere uživatele z `listUsers`, který vrací jen aktivní. Změna UI není nutná. Chyba 422 u pole se zobrazí jako u ostatních chyb validace.

### Migrace

Nový soubor v `apps/api/migrations/platform`. Do `platform.users` přibudou nulovatelné sloupce `status_checked_at` (timestamptz), `deactivated_at` (timestamptz) a `deactivation_cause` (text s kontrolou hodnot disabled a deleted). Index nad `status_checked_at` pro výběr dávky. Sloupec `active` se nemění. Aditivní.

### Kontrakt v1.22

- **Žádná nová operace.**
- **Popisy polí:** `owner_id` v `AccountCreate`, `AccountUpdate`, `ContactCreate`, `ContactUpdate`, `LeadCreate`, `LeadUpdate`, `DealCreate`, `DealUpdate` a `assignee_id` v `TaskCreate` a `TaskUpdate` dostanou popis „Známý aktivní uživatel CRM, jinak 422 (ADR-138)“.
- **Odpovědi 422:** u `createAccount`, `updateAccount`, `createContact`, `updateContact`, `createLead`, `updateLead`, `convertLead`, `createDeal`, `updateDeal`, `createTask` a `updateTask` ověřit, že 422 je v odpovědích uvedená, a kde chybí, doplnit odkaz na `#/components/responses/Problem`.
- **`convertLead`:** popis doplní, že neaktivní vlastník leadu vrací 422 s polem `owner_id`.
- **`User.roles`** (`crm-openapi-v1.21.yaml:1423`) a `listUsers`: popis doplní, že seznam vrací jen uživatele aktivní podle Keycloaku (ADR-138).
- **Příčina přidělení (jen pokud vlastník schválí OB-5):** do výčtu `assignment_cause` (`:1099`, `:1268`) přibude hodnota `assignee_inactive`.

### Události

- Nová událost `user.status_changed` verze 1. Producent jádro (stejně jako `user.sensitive_access_changed`, `docs/events/README.md:98`), agregát `user`, `aggregate_id` id uživatele, `aggregate_version` nová verze řádku v `platform.users`. `data` s `additionalProperties: false`: `user_id` (uuid), `active` (boolean), `cause` (enum disabled, deleted, enabled). Bez jména a e-mailu. Hlavní příjemci: procesy D8 (přeřazení podle ADR-76 a ADR-86), audit a alerting.
- Jen pokud vlastník schválí OB-5: `discount_approval.step_assigned` dostane v `cause` hodnotu `assignee_inactive`. `process.assignee_changed` použije existující `no_eligible_assignee`.
- `user.sensitive_access_changed` se při deaktivaci nepublikuje, protože role se nezměnily. Ztrátu přístupu nese `user.status_changed` a audit. Viz OB-8.

### Testy

- **Úloha (náhrada `UserDirectory`):** disabled a deleted přepnou na `active false` s auditem a událostí. enabled vrátí `active true`. Chyba, vypršení limitu a 401 z koncového bodu tokenů nic nezmění a zvýší metriku. Dávka bere uživatele s nejstarší kontrolou.
- **Klient Admin API:** proti lokálnímu testovacímu HTTP serveru ověří grant client credentials, uložení tokenu, mapování 200 a 404 a to, že tělo odpovědi se nedostane do logu.
- **Přihlášení:** po deaktivaci úlohou `touch()` s platným tokenem `active` nepřepne zpět.
- **Ověření zápisu:** pro každou operaci ze seznamu neexistující id vrací 422 s polem a neaktivní uživatel vrací 422. Úprava jiného pole záznamu s neaktivním vlastníkem projde. Úkol bez `assignee_id` se přidělí autorovi.
- **Konverze:** lead s neaktivním vlastníkem vrací 422 a nic nezaloží.
- **Řešitelé a schvalovatelé:** deaktivovaný uživatel se nevybere jako schvalovatel ani řešitel, eskalace přejde na dalšího nadřízeného, fronta role bez aktivního držitele eskaluje, `listUsers` ho nevrací.
- **Handler `user.status_changed` (podle OB-5):** čekající úroveň s escalate se eskaluje, s reject_start zůstane unassigned, předprodej přejde na unassigned s `no_eligible_assignee`.
- **Test nálezu z threat modelu:** pokus nastavit `owner_id` na neexistujícího uživatele (threat model, plán testů bod 16).

### Kritéria přijetí

1. Uživatel zakázaný nebo smazaný v Keycloaku je v CRM neaktivní nejpozději po jednom intervalu úlohy pro celý registr (100 uživatelů, dávka 50, interval 300 s znamená do 10 minut).
2. Přihlášení stav neaktivního uživatele nepřepíše, opětovné povolení v Keycloaku ho úlohou vrátí.
3. Zápis neznámého nebo neaktivního `owner_id` a `assignee_id` vrací 422 ve všech uvedených operacích.
4. Neaktivní uživatel se nevybere jako vlastník, řešitel ani schvalovatel a schvalovatelé se řeší podle `approver_unavailable_action`.
5. Výpadek Keycloaku nikoho nedeaktivuje a je vidět v metrice.
6. Účet služby má v Terraformu jen `view-users` a tajemství je ve správci klíčů.

### Rizika

- **Šíře role `view-users`.** Kompromitace podu API dává čtení celého adresáře realmu. Zmírnění: oddělený klient, rotace tajemství, Admin API jen z interní sítě.
- **HTTP volání uvnitř transakce.** Plánovač spouští úlohu v transakci s advisory zámkem (`scheduler.ts:57` až `61`). Dávka 50 a limit 5 s na volání drží transakci krátkou, ale nejhorší případ je desítky sekund. Pokud to vadí, úloha může číst stav mimo transakci a zapisovat v krátké transakci, což vyžaduje rozšíření `JobContext`.
- **Prodleva.** Zakázaný uživatel má do další kontroly a do vypršení tokenu přístup. Viz OB-6.
- **Záznamy neaktivních vlastníků** zůstanou jejich, dokud je někdo nepředá. Rozsah dat se podle vlastníka nemění. Viz OB-9.
- **Import (ADR-143)** bude zapisovat `owner_id` hromadně a musí použít stejné ověření.

### Odhad

Dev A, 4 až 6,5 MD (backlog 3 až 5 MD). Navýšení tvoří handler `user.status_changed` pro už přidělené kroky (1 až 1,5 MD). Pokud vlastník OB-5 odmítne, platí odhad backlogu. Nastavení klienta v Terraformu je mimo tým (správce Keycloaku).

---

## B7. Audit odmítnutých pokusů (403)

### Cíl a ADR

Backlog B7: auditovat odmítnutí 403 aspoň u operací, kde to kontrakt požaduje, například tělo e-mailu. Kontrakt v1.21 u `getEmailBody` požaduje „každý přístup se zapíše do auditu včetně odmítnutých pokusů“ (`crm-openapi-v1.21.yaml:3564`). Souvisí s ADR-27 a s nálezy O6, T12 a T26 threat modelu. Samostatné ADR úkol nemá (viz OB-10).

### Současný stav

- `authorize` (`api/platform/permissions.ts:82` až `88`) vyhodí 403 a `handle()` (`api/app.ts:148`) ho jen propustí do obsluhy chyb (`:91` až `103`). Žádný audit.
- `getEmailBody` (`api/modules/activities/index.ts:167` až `179`) audituje jako `mail.body_read` s výsledkem denied nebo failed jen pokusy, které kontrolou oprávnění prošly. Pokus bez `crm:mail:body` nezanechá stopu.
- 403 vyhozené z obsluhy uvnitř transakce zápisu (například `crm:products:cost` u pravidel slev, `discounts.ts:89`, `:115`, nebo `notAllowed` u vlastní žádosti, `api/modules/access/index.ts:220`) by se při zápisu auditu v téže transakci vrátily rollbackem.
- Audit má sloupec `outcome` (`apps/api/migrations/platform/0001_init.sql:55`, `api/platform/audit.ts:68`), kontrakt ho v `AuditEvent` vrací, ale `listAuditEvents` podle něj neumí filtrovat (`crm-openapi-v1.21.yaml:5256` až `5283`).
- Role API smí do auditu jen přidávat (`api/platform/migrate.ts:105` až `106`, ADR-131).

### Změny po souborech

**`api/app.ts`.** Obsluha trasy (`:123` až `131`) obalí volání `handle()` (`:125`). Když z něj vyjde `ProblemError` se statusem 403 a přihlášený uživatel je známý (`requestUser`, `:33`), zapíše se audit přes `deps.db` mimo transakci požadavku, takže ho rollback zápisu nevrátí. Pak se chyba propustí dál. Tím se pokryje odmítnutí z vrstvy oprávnění i 403 z obsluh. 401 se neaudituje, protože uživatel není ověřený (patří do metrik O11).
- Obecný záznam: `actor_type` user, `actor_id` uživatel, `action` `permission.denied`, `outcome` denied, `entity_type` `operation`, `entity_id` operationId, `changed_fields` názvy chybějících oprávnění (jen názvy z katalogu, žádné hodnoty), `reason` null, `correlation_id` id požadavku.
- Operace s rozšířením `x-audit-denied` (viz Kontrakt) zapíše místo obecného záznamu akci a typ záznamu z rozšíření a `entity_id` z parametru cesty, ale jen když hodnota projde schématem parametru z kontraktu. Jinak `entity_id` null, aby do auditu nešel neověřený vstup.
- Selhání zápisu auditu se zaloguje (jen kód chyby podle `logError`) a odpověď zůstane 403.

**`api/platform/problem.ts`.** `forbidden` (`:43`) ponese seznam chybějících oprávnění i strojově, aby ho audit nemusel číst z textu detailu.

**`api/platform/contract.ts`.** Načte `x-audit-denied` u operace (akce, typ záznamu, název parametru cesty) a ověří, že parametr v operaci existuje, jinak start skončí chybou.

**`api/modules/activities/index.ts`.** Beze změny chování pro pokusy, které oprávněním projdou (`:171` až `177`). Komentář na `:166` doplní, že odmítnutí bez oprávnění audituje platforma podle `x-audit-denied`.

**`api/modules/audit/index.ts`.** `listAuditEvents` přijme filtr `outcome` z kontraktu.

**UI (Dev C, malé).** `web/features/settings/AuditPage.tsx`: sloupec Výsledek a filtr Výsledek (vše, úspěch, odmítnuto, selhání). Texty jako klíče v `i18n/messages/cs-CZ.json`.

### Migrace

Žádná. Sloupec `outcome` existuje. Index pro filtr podle výsledku se nepřidává, objem auditu u 100 uživatelů ho nevyžaduje. Pokud by byl potřeba, patří do B8.

### Kontrakt v1.22

- **Nové rozšíření operace `x-audit-denied`** s položkami `action`, `entity_type` a `entity_param`. Popis do `x-permission-rules` (`crm-openapi-v1.21.yaml:181` a dál): odmítnutí 403 se audituje u každé operace jako `permission.denied`, operace s `x-audit-denied` místo toho zapíše uvedenou akci a záznam.
- **`getEmailBody`** dostane `x-audit-denied` s akcí `mail.body_read`, typem `activity` a parametrem `id`.
- **`listAuditEvents`** dostane nepovinný parametr dotazu `outcome` (enum success, denied, failed).
- **`AuditEvent.action`** (`:1729`) doplní do příkladů `permission.denied`.
- **Odpověď `Forbidden`** (`:272` až `276`) doplní do popisu, že odmítnutí se audituje.

### Události

Žádné. Audit odmítnutí se nepublikuje jako událost, aby odběratelé nedostávali proud odmítnutí.

### Testy

- Uživatel bez `crm:mail:body` volá `getEmailBody`: 403 a v auditu jeden záznam `mail.body_read` s výsledkem denied a id aktivity. S neplatným id v cestě je `entity_id` null.
- Uživatel bez oprávnění volá libovolnou operaci zápisu (například `createAccount`): 403 a záznam `permission.denied` s operationId a názvy chybějících oprávnění. Žádný jiný zápis z požadavku nezůstane.
- 403 z obsluhy uvnitř transakce (`createDiscountRule` s maržovou podmínkou bez `crm:products:cost`): záznam auditu zůstane, pravidlo nevznikne.
- 401 nezapíše audit.
- `listAuditEvents` s `outcome=denied` vrátí jen odmítnutí.
- Architektonický test: `x-audit-denied` odkazuje na existující parametr cesty a `getEmailBody` ho má.

### Kritéria přijetí

1. Každé 403 přihlášeného uživatele zanechá právě jeden auditní záznam s výsledkem denied.
2. Odmítnuté čtení těla e-mailu je v auditu jako `mail.body_read` denied s id aktivity, splňuje text kontraktu.
3. Audit odmítnutí nepřežije rollback jen proto, že se zapisoval v transakci požadavku, a nenese hodnoty polí ani neověřený vstup.
4. Audit lze filtrovat podle výsledku v API i v UI.

### Rizika

- **Objem auditu.** Skript, který opakuje zakázanou operaci, plní audit. U 100 uživatelů je to přijatelné, odhalení zajistí metriky 403 z O11, které tento úkol neřeší (OB-11).
- **Souběh s B3.** 503 `module-disabled` se kontroluje až za `authorize`, takže pořadí auditu a kontroly modulu musí obě změny v `app.ts` respektovat.

### Odhad

1,5 až 2,5 MD. Dev A 1 až 2 MD (backlog 1 až 2 MD), Dev C 0,5 MD za sloupec a filtr v auditu.

---

## Souhrn změn kontraktu v1.22

| Úkol | Změna |
|---|---|
| B3 | `x-feature-catalog` s margin_rules, schémata `FeatureFlag` a `FeatureFlagUpdate`, odpověď `ModuleDisabled`, operace `listFeatureFlags` (GET `/v1/settings/features`, v `x-authenticated-only`) a `setFeatureFlag` (PUT `/v1/settings/features/{key}`, `crm:settings:admin`), 503 u operací vypnutelných modulů, úprava popisu `DiscountRule` |
| B4 | popisy `owner_id` a `assignee_id`, doplnění chybějících 422, popis `convertLead` a `listUsers`, podle OB-5 hodnota `assignee_inactive` v `assignment_cause` |
| B7 | rozšíření `x-audit-denied` a jeho použití u `getEmailBody`, parametr `outcome` u `listAuditEvents`, popisy `Forbidden` a `AuditEvent.action` |

## Souhrn změn katalogu událostí 0.8

| Událost | Úkol | Poznámka |
|---|---|---|
| `settings.feature_flag_changed` v1 | B3 | nový pevný agregát `feature_flags` s id `6f1c2a00-0000-4000-8000-000000000003` |
| `user.status_changed` v1 | B4 | příjemce procesy D8 podle OB-5 |
| `discount_approval.step_assigned` v1 | B4 | podle OB-5 nová hodnota `cause` `assignee_inactive` |
| `settings.policies_changed`, `settings.role_permissions_changed` | B2 | jen text příjemců, zneplatnění přes `pg_notify` |

## Otevřené body

| Id | Úkol | Rozpor nebo chybějící rozhodnutí | Návrh | Kdo rozhodne |
|---|---|---|---|---|
| OB-1 | B2 | ADR-136 jmenuje oprávnění, politiky a flagy. Cache textů jazyků (`api/modules/i18n/index.ts:71` až `105`) zůstává na TTL 60 s, ačkoli ADR-96 slibuje přidání jazyků za běhu. | Zahrnout změny jazyků a textů do `settingsChanged` se scope `locales` novým ADR, nebo potvrdit, že 60 s stačí. | vlastník |
| OB-2 | B3 | ADR-137 nejmenuje org a i18n mezi nevypnutelnými moduly, ale `getCurrentUser`, `listUsers` a `getMessageBundle` UI volá při startu. Vypnutí org nebo i18n znemožní přihlášení do UI. | Novým ADR přidat org a i18n mezi nevypnutelné moduly, nebo přesunout operace startu UI do nevypnutelného modulu. Do rozhodnutí zadání org a i18n nechává vypnutelné podle ADR-137. | vlastník |
| OB-3 | B3 | ADR-137 říká jen „operace, handlery a úlohy“. Chování poskytovatelů hledání, účastníků sloučení a portů volaných jinými moduly neurčuje. | Hledání vynechat, sloučení a porty nechat běžet (tabulka v B3). Potvrdit ADR nebo upřesněním ADR-137. Zvážit, zda vypnutí modulu, na kterém jiné závisí (core, deals, processes), nemá být zakázané nebo vyžadovat vypnutí závislých. | vlastník |
| OB-4 | B3 | ADR-50 zapíná margin_rules „až poběží nákupní ceny z ERP“, ale nic to technicky nevynucuje. Zapnutí před C4 vyžádá maržové úrovně u každého obchodu se slevou (ADR-81). | Varování v UI (v zadání). Rozhodnout, zda API má zapnutí odmítnout, dokud adaptér ERP nedodává nákupní ceny. | vlastník |
| OB-5 | B4 | ADR-138 neurčuje, co se stane s krokem schválení nebo podprocesem, který je už přidělený uživateli, když ho úloha deaktivuje. ADR-86 počítá se schvalovatelem, který vypadne po spuštění, ale spouštěč neexistuje. | Událost `user.status_changed` a handler v processes (v zadání), nová hodnota `assignee_inactive` v kontraktu a katalogu. Potvrdit novým ADR. | vlastník |
| OB-6 | B4 | Uživatel zakázaný v Keycloaku má do další kontroly a do vypršení access tokenu plný přístup. `isActor` bere role z tokenu. ADR-138 požadavky neaktivního uživatele neodmítá. | Odmítnout požadavek uživatele s `active false` (401) a sladit délku access tokenu v realmu s intervalem úlohy. Vyžaduje ADR. | vlastník, správce Keycloaku |
| OB-7 | B4 | Konverze leadu zapisuje vlastníka leadu do tří nových záznamů. Doslovné použití ADR-138 ji pro neaktivního vlastníka odmítne 422. | Odmítnout 422 (v zadání), alternativa je dovolit v konverzi zadat nového vlastníka, což mění `LeadConvert`. | vlastník |
| OB-8 | B4 | ADR-90 alertuje změnu citlivých oprávnění. Deaktivace držitele citlivého oprávnění dnes žádný alert nevyvolá a `user.sensitive_access_changed` se nepublikuje. | Ztrátu přístupu nese `user.status_changed` a audit. Rozhodnout, zda deaktivace má publikovat i `user.sensitive_access_changed` s `lost`. | vlastník |
| OB-9 | B4 | Záznamy a úkoly neaktivních uživatelů zůstávají jejich a nikdo na ně neupozorní. Threat model T09 navrhuje i politiku, komu smí role záznam předat. | Mimo rozsah ADR-138. Navrhnout pohled nebo upozornění na záznamy neaktivních vlastníků v dalším ADR. | vlastník |
| OB-10 | B7 | B7 nemá ADR. Obecný audit každého 403 a nové rozšíření `x-audit-denied` jsou architektonické rozhodnutí. | Zapsat ADR před implementací. | vlastník |
| OB-11 | B7 | Metriky 401 a 403 (O11) a alert na nárůst odmítnutí nejsou v B7 ani v jiném úkolu backlogu. Pravidla alertů v `deploy/` vůbec nejsou, týká se i metrik B2 a B4. | Doplnit úkol do backlogu. | vlastník |
| OB-12 | B2, B3 | Backlog chce u B2 „odstranit nevolané `invalidate()`“, ADR-136 ale zneplatnění podem vyžaduje. | Metody zůstávají a volá je jen posluchač, odstraní se lokální volání v `updatePolicies`. Potvrdit výklad. | vlastník |

## Souhrn odhadů

| Úkol | Vlastník | Odhad MD | Backlog MD |
|---|---|---|---|
| B2 | Dev A | 2 až 3,5 | 2 až 3 |
| B3 | Dev A, UI Dev C | 7 až 10 | 6 až 10 |
| B4 | Dev A | 4 až 6,5 | 3 až 5 |
| B7 | Dev A, UI Dev C | 1,5 až 2,5 | 1 až 2 |
| Celkem | | 14,5 až 22,5 | 12 až 20 |

Navýšení proti backlogu tvoří kontrolní dotaz posluchače (B2), handler pro už přidělené kroky (B4, podle OB-5) a malé UI auditu (B7). Odhady jsou rozpětí, ne závazek.
