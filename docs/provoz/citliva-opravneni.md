# Nový držitel citlivého oprávnění

Jak CRM zjistí, že uživatel nově drží citlivé oprávnění, a co dělat při alertu `CrmSensitiveAccessGranted`. Řídí se ADR-56, ADR-78, ADR-90, ADR-101, ADR-122 a ADR-165.

## Jak to funguje

Citlivá oprávnění jsou v katalogu kontraktu označená `sensitive: true` (například `crm:settings:admin`, `crm:audit:read`, `crm:privacy:approve`, `crm:products:cost`, `crm:processes:queue`, `crm:reports:export_personal` pro export reportu s osobními údaji podle ADR-193). Citlivost má jen oprávnění, ne role. Role je citlivá tím, že citlivé oprávnění obsahuje, a stejně chráněná je i vlastní role se stejným oprávněním.

Role legal (posuzovatel smluv) je citlivá díky `crm:processes:queue`. Práce z fronty role otevírá podproces, obchod a posuzovanou smlouvu všech podprocesů ve frontě mimo rozsah dat, proto nového posuzovatele ověřuje pohotovost stejně jako nového admina (ADR-175). Totéž platí pro každou roli, které admin oprávnění fronty se schválením přidá. Uživatel je drží přes role. Role přiřazuje jen Terraform realmu Keycloaku s revizí druhou osobou a oprávnění rolím mění admin přes `/v1/settings/roles`, citlivou část jen se schválením druhou osobou (ADR-78, ADR-90).

CRM drží v `platform.users.sensitive_permissions` poslední známou sadu citlivých oprávnění každého uživatele. Sada se mění na dvou místech:

1. **Role v tokenu** (`UserRegistry.touch` v `apps/api/src/platform/users.ts`). Každý požadavek porovná role z tokenu s posledním známým stavem. Při změně rolí, jména nebo e-mailu a jinak jednou za hodinu zapíše stav v transakci se zámkem řádku uživatele. Citlivá oprávnění přitom počítá z oprávnění rolí čtených v této transakci, ne z cache podu, takže pod, který ještě nedostal zneplatnění cache (ADR-136), nezapíše falešnou ztrátu. Aktér změny je `system`.
2. **Schválená změna oprávnění role** (`syncRoleHolders`, volá ji modul access při každém zápisu oprávnění role). V transakci schválení přepočte všechny známé uživatele s touto rolí, takže nový držitel je zapsaný hned, ne až při svém dalším přihlášení. Aktér je schvalovatel a id korelace je id korelace schválení.

Každá změna sady zapíše audit `user.sensitive_access_changed` (v `changed_fields` získaná i ztracená oprávnění) a událost `user.sensitive_access_changed` se seznamy `gained` a `lost`. O počet získaných oprávnění se zvýší čítač `platform.users.sensitive_grants`. Ztráta oprávnění čítač nezvyšuje a alert nespouští.

Role přiřazená v Keycloaku se v CRM projeví až prvním požadavkem uživatele s novým tokenem, nejpozději 5 minut po přihlášení (ADR-152). Dřív ji CRM nevidí, ale uživatel ji do té doby v CRM ani nemůže použít, protože každý požadavek prochází porovnáním. Úloha `platform.user_status_sync` role nečte, účet služby má jen `view-users` a čte jen stav uživatele (ADR-138). Sledování přiřazení přímo v Keycloaku (admin události) je otevřený bod T02 threat modelu.

## Metrika a alert

- `crm_sensitive_access_grants_total` (counter, bez štítků) na portu 9000: součet `platform.users.sensitive_grants`. Čte se z databáze, každý pod hlásí stejnou hodnotu a hodnota přežije restart podů. Štítky nenesou id uživatele ani oprávnění, kdo a co získal je jen v auditu.
- Záznam `namespace:crm_sensitive_access_grants:max` bere maximum přes pody. Alert `CrmSensitiveAccessGranted` (critical) se spustí, když záznam za posledních 15 minut vzrostl, a bez další změny po 15 minutách skončí. Jedna změna tak dá jedno upozornění. Záznam přes pody zachytí změnu i tehdy, když se během ní vymění všechny pody.
- Severity critical, protože nový držitel citlivého oprávnění je bezpečnostní incident, dokud se neověří schválení (ADR-165). Konec alertu po 15 minutách neznamená vyřešení, ověření se dokončí podle postupu níže i po něm.
- Upozornění v aplikaci (ADR-165, doplňuje ADR-122): modul upozornění odebírá `user.sensitive_access_changed` a při získání citlivého oprávnění upozorní všechny aktivní držitele `crm:settings:admin` kromě nového držitele. Upozornění druhu `sensitive_access_granted` nese jen id uživatele, odkaz vede do auditu jeho změn citlivých oprávnění.

Pravidla jsou v `deploy/base/prometheusrule.yaml`, jednotkové testy v `deploy/prometheus/citliva-opravneni-a-vymaz-test.yaml`. Platí jen tam, kde Prometheus čte PrometheusRule (otevřený bod v `CLAUDE.md`).

## Postup při alertu

Alert řeší pohotovost spolu s druhým adminem CRM. Cílem je do hodiny potvrdit, že přidělení prošlo schválením druhou osobou, nebo ho odebrat.

### Ověření schválení

1. Admin v CRM otevře upozornění „Uživatel získal citlivé oprávnění“, odkaz vede do auditu (`/settings/audit`, oprávnění `crm:audit:read`) s filtrem akce `user.sensitive_access_changed` a uživatele. Bez upozornění vyfiltrovat akci za dobu alertu, přes API `GET /v1/audit?action=user.sensitive_access_changed&from=<začátek>`. Záznam nese id uživatele v `entity_id`, oprávnění v `changed_fields`, aktéra a id korelace.
2. **Aktér je uživatel (schvalovatel).** Změna přišla ze schválené změny oprávnění role. Podle id korelace najít v auditu `settings.role_change_approved` a `settings.role_permissions_changed`. Schválení je platné, když žadatel a schvalovatel jsou různí lidé, oba drželi `crm:settings:admin` oprávněně a žádost má důvod a odkaz na tiket. Pak je alert potvrzený, zapsat výsledek do tiketu a konec.
3. **Aktér je system.** Uživatel přišel s tokenem s novou rolí. V repozitáři Terraformu realmu najít PR, který roli přiřadil. Schválení je platné, když PR schválil jiný člověk než autor, je sloučený do chráněné hlavní větve a nasazený. Pak je alert potvrzený, zapsat odkaz na PR do tiketu a konec.
4. **Po nasazení, které přidá citlivé oprávnění do katalogu** (například `crm:processes:queue` v kontraktu v1.38), první požadavek každého držitele dotčené role zapíše jeho získání a alert se jednou spustí. Ověřit, že jde o výchozí přiřazení z nové verze kontraktu (ADR v registru), a držitele role zkontrolovat podle bodu 3.
5. **Po prvním nasazení nebo po obnově databáze ze zálohy** první přihlášení stávajících adminů zapíše získání všech jejich citlivých oprávnění, protože CRM o nich dosud nevědělo. Po obnově ze zálohy CRM vidí starší stav a změny od zálohy se zapíšou znovu. Ověřit každého uživatele podle bodu 3.

### Neschválené přidělení

Schválení se nenašlo, nebo je neplatné (stejná osoba, ruční přiřazení v administraci Keycloaku, PR bez revize, žádost bez tiketu). Postupovat jako u bezpečnostního incidentu:

1. **Zastavit přístup.** Správce Keycloaku odebere roli, a pokud nejde o prokazatelný omyl, uživatele zakáže a ukončí jeho relace (`POST /admin/realms/crm/users/{id}/logout`). Přístupový token přestane platit nejpozději za 5 minut (ADR-152). Úloha stavu uživatelů ho do 10 minut označí jako neaktivního (ADR-138). Při přidělení přes oprávnění role podá druhý admin žádost o odebrání citlivého oprávnění roli a jiný admin ji schválí (ADR-78).
2. **Zajistit stopy.** Exportovat audit CRM uživatele od první změny podle `actor_id` (čtení plného těla e-mailu, výmazy, změny oprávnění a rolí, import, čtení auditu) a admin události Keycloaku, ze kterých je vidět, kdo roli přiřadil. Audit CRM se nemaže ani neupravuje.
3. **Posoudit dopad.** Co uživatel s oprávněním udělal. U čtení osobních údajů (plné tělo e-mailu, export) rozhodne vlastník s právníkem o hlášení porušení zabezpečení osobních údajů do 72 hodin.
4. **Uzavřít příčinu.** Kompromitovaný účet správce Keycloaku nebo admina CRM zablokovat a vyměnit jeho tajemství, ruční přiřazení v produkčním realmu zakázat a ověřit ochranu hlavní větve repozitáře Terraformu (ADR-90). Zapsat incident a nápravná opatření.
5. Odebrání se v auditu zapíše jako ztráta oprávnění při dalším požadavku uživatele, nebo hned při schválení odebrání oprávnění roli. Ztráta alert nespouští.
