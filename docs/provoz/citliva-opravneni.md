# Nový držitel citlivého oprávnění

Jak CRM zjistí, že uživatel nově drží citlivé oprávnění, a co dělat při alertu `CrmSensitiveAccessGranted`. Řídí se ADR-56, ADR-78, ADR-90 a ADR-101.

## Jak to funguje

Citlivá oprávnění jsou v katalogu kontraktu označená `sensitive: true` (například `crm:settings:admin`, `crm:audit:read`, `crm:privacy:approve`, `crm:products:cost`). Uživatel je drží přes role. Role přiřazuje jen Terraform realmu Keycloaku s revizí druhou osobou a oprávnění rolím mění admin přes `/v1/settings/roles`, citlivou část jen se schválením druhou osobou (ADR-78, ADR-90).

CRM drží v `platform.users.sensitive_permissions` poslední známou sadu citlivých oprávnění každého uživatele. Sada se mění na dvou místech:

1. **Role v tokenu** (`UserRegistry.touch` v `apps/api/src/platform/users.ts`). Každý požadavek porovná role z tokenu s posledním známým stavem. Při změně rolí, jména nebo e-mailu a jinak jednou za hodinu zapíše stav v transakci se zámkem řádku uživatele. Citlivá oprávnění přitom počítá z oprávnění rolí čtených v této transakci, ne z cache podu, takže pod, který ještě nedostal zneplatnění cache (ADR-136), nezapíše falešnou ztrátu. Aktér změny je `system`.
2. **Schválená změna oprávnění role** (`syncRoleHolders`, volá ji modul access při každém zápisu oprávnění role). V transakci schválení přepočte všechny známé uživatele s touto rolí, takže nový držitel je zapsaný hned, ne až při svém dalším přihlášení. Aktér je schvalovatel a id korelace je id korelace schválení.

Každá změna sady zapíše audit `user.sensitive_access_changed` (v `changed_fields` získaná i ztracená oprávnění) a událost `user.sensitive_access_changed` se seznamy `gained` a `lost`. O počet získaných oprávnění se zvýší čítač `platform.users.sensitive_grants`. Ztráta oprávnění čítač nezvyšuje a alert nespouští.

Role přiřazená v Keycloaku se v CRM projeví až prvním požadavkem uživatele s novým tokenem, nejpozději 5 minut po přihlášení (ADR-152). Dřív ji CRM nevidí, ale uživatel ji do té doby v CRM ani nemůže použít, protože každý požadavek prochází porovnáním. Úloha `platform.user_status_sync` role nečte, účet služby má jen `view-users` a čte jen stav uživatele (ADR-138). Sledování přiřazení přímo v Keycloaku (admin události) je otevřený bod T02 threat modelu.

## Metrika a alert

- `crm_sensitive_access_grants_total` (counter, bez štítků) na portu 9000: součet `platform.users.sensitive_grants`. Čte se z databáze, každý pod hlásí stejnou hodnotu a hodnota přežije restart podů. Štítky nenesou id uživatele ani oprávnění, kdo a co získal je jen v auditu.
- Záznam `namespace:crm_sensitive_access_grants:max` bere maximum přes pody. Alert `CrmSensitiveAccessGranted` (warning) se spustí, když záznam za posledních 15 minut vzrostl, a bez další změny po 15 minutách skončí. Jedna změna tak dá jedno upozornění. Záznam přes pody zachytí změnu i tehdy, když se během ní vymění všechny pody.
- Severity warning, protože běžná příčina je schválená změna v Terraformu nebo v CRM. Ověření patří do pracovního dne. Neschválené přidělení se řeší jako bezpečnostní incident podle postupu níže.

Pravidla jsou v `deploy/base/prometheusrule.yaml`, jednotkové testy v `deploy/prometheus/citliva-opravneni-a-vymaz-test.yaml`. Platí jen tam, kde Prometheus čte PrometheusRule (otevřený bod v `CLAUDE.md`).

## Postup při alertu

1. V CRM otevřít Nastavení, Audit (`/settings/audit`, oprávnění `crm:audit:read`) a vyfiltrovat akci `user.sensitive_access_changed` za dobu alertu. Přes API `GET /v1/audit?action=user.sensitive_access_changed&from=<začátek>`. Záznam nese id uživatele v `entity_id`, oprávnění v `changed_fields`, aktéra a id korelace.
2. **Aktér je uživatel (schvalovatel).** Změna přišla ze schválení oprávnění role. Podle id korelace najít v auditu `settings.role_change_approved` a `settings.role_permissions_changed` a ověřit, že žádost má důvod a odkaz na tiket. Pokud ano, alert je potvrzený a končí.
3. **Aktér je system.** Uživatel přišel s tokenem s novou rolí. Ověřit v repozitáři Terraformu realmu, že přiřazení role prošlo revizí PR druhou osobou a je sloučené. Pokud ano, alert je potvrzený a končí.
4. **Přiřazení v Terraformu není** (ruční přiřazení v administraci Keycloaku, kompromitovaný účet správce): bezpečnostní incident.
   - Správce Keycloaku odebere roli, zakáže uživatele, pokud nejde o omyl, a ukončí jeho relace (`POST /admin/realms/crm/users/{id}/logout`). Přístupový token přestane platit nejpozději za 5 minut (ADR-152).
   - V auditu CRM projít akce uživatele od první změny podle `actor_id` (čtení plného těla e-mailu, výmaz, změny oprávnění, export).
   - V admin událostech Keycloaku zjistit, kdo roli přiřadil.
   - Ztráta oprávnění se v auditu zapíše při dalším požadavku uživatele.
5. Alert po prvním nasazení nebo po obnově databáze ze zálohy: první přihlášení stávajících adminů zapíše získání všech jejich citlivých oprávnění, protože CRM o nich dosud nevědělo. Po obnově ze zálohy CRM vidí starší stav a změny od zálohy se zapíšou znovu. Ověřit podle bodů 2 a 3.
