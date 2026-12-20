# Stav uživatelů z Keycloaku

Nastavení realmu a postup při alertu synchronizace stavu uživatelů. Řídí se ADR-138, ADR-150, ADR-152 a ADR-156.

## Jak to funguje

Zdrojem stavu uživatele je Keycloak. Úloha plánovače `platform.user_status_sync` v procesu API běží každých 300 sekund jen v jedné replice. Neběží v obalující transakci, exkluzivitu mezi pody drží lease v `platform.job_leases` (délka podle dávky, souběhu a limitu volání, pro výchozí hodnoty 120 s). Volání Keycloaku probíhá bez otevřené transakce a výsledky se zapíší jednou krátkou transakcí, která nejdřív ověří, že úloha lease ještě drží. Vezme dávku 50 uživatelů z registru `platform.users` s nejstarší úspěšnou kontrolou (nezkontrolovaní napřed) a pro každého přečte `GET /admin/realms/{realm}/users/{id}` přes Admin API s účtem služby.

- Odpověď 200 s `enabled` false (zakázaný) nebo 404 (smazaný) u aktivního uživatele: `active` false, `deactivated_at`, `deactivation_cause`, nová verze řádku, audit `user.deactivated` a událost `user.status_changed`.
- Odpověď 200 s `enabled` true u neaktivního uživatele: `active` true, audit `user.reactivated` a `user.status_changed`.
- Beze změny se zapíše jen čas kontroly `status_checked_at`.
- Jakákoli jiná odpověď, odmítnutý token, vypršení limitu 5 sekund nebo nedostupný Keycloak je chyba, ne stav. Nic se nezmění ani se nezapíše čas kontroly, takže výpadek Keycloaku nikoho nedeaktivuje. Chyba se započítá do metriky a zapíše do logu jen s kódem, nikdy s tělem odpovědi.

Přihlášení s platným tokenem stav `active` nepřepíše. Znovu povolený uživatel se vrátí do stavu aktivní až další kontrolou, nejpozději za 10 minut. Do té doby se může přihlásit a pracovat, jen ho nejde vybrat jako vlastníka, řešitele ani schvalovatele.

Po deaktivaci modul procesů podle události `user.status_changed` přeřadí čekající úrovně schválení slevy a aktivní předprodej a právní kontrolu tohoto uživatele (ADR-150) podle ADR-76 a ADR-156. U schválení slevy rozhoduje `approver_unavailable_action` ze snapshotu podprocesu: escalate eskaluje v hierarchii, reject_start nechá úroveň bez schvalovatele (ADR-86). U předprodeje a právní kontroly se řešitel určí znovu podle definice fáze, jinak fáze zůstane bez řešitele pro držitele crm:processes:manage. Záznamy neaktivního vlastníka zůstávají jeho a manažer je najde filtrem `owner_inactive=true` v seznamech firem, kontaktů, leadů a obchodů.

Neaktivní uživatel nemůže být vlastníkem, řešitelem úkolu ani schvalovatelem. Zápis takového `owner_id` nebo `assignee_id` vrací 422 (ADR-138). CRM požadavky neaktivního uživatele s platným tokenem neodmítá. Přístup ukončí Keycloak, protože přístupový token platí 5 minut a obnovení zakázaný uživatel nedostane (ADR-152). CRM samo odmítne s 401 token s platností exp minus iat delší než 300 s nebo bez iat či exp, takže změna realmu relace tiše neprodlouží (ADR-156).

## Nastavení realmu (Terraform, mimo repozitář CRM)

Nastavuje správce Keycloaku v repozitáři realmu s povinnou revizí druhou osobou (ADR-23, ADR-90).

1. **Délka přístupového tokenu 5 minut** (ADR-152): `access_token_lifespan = "5m"` v realmu `crm`. Klient `crm-web` ani `crm-api` ji nesmí přepisovat delší hodnotou v nastavení klienta.
2. **Zakázaný uživatel nedostane nový token**: Keycloak odmítá obnovení tokenu i nové přihlášení zakázaného uživatele. Při zakázání se zároveň ukončí jeho relace (v administraci akce Sign out, v Admin API `POST /admin/realms/crm/users/{id}/logout`), takže obnovovací tokeny přestanou platit hned. Ověřit ve staging: zakázat testovacího uživatele a zkontrolovat, že obnovení tokenu v UI selže a nejpozději po 5 minutách API vrací 401.
3. **Klient účtu služby `crm-user-status`**: důvěrný klient, zapnuté ověření klienta a role účtu služby (grant client credentials). Vypnutý standardní tok, přímé udělení přístupu i implicitní tok, takže se pod ním nikdo nepřihlásí.
4. **Role účtu služby jen `view-users`** klienta `realm-management`. Žádná další, zejména ne `manage-users`, `view-realm`, `manage-realm` ani `impersonation`. Užší vestavěná role neexistuje. Pokud nasazená verze nabízí jemná administrátorská oprávnění, lze čtení omezit na skupinu uživatelů CRM.
5. **Výchozí client scope `kc-admin-api`** u klienta `crm-user-status`. Keycloak 26.8 přijme na Admin API jen token s audiencí Admin API realmu, kterou přidává tento scope. Bez něj Admin API vrací 401 a úloha hlásí `user_http_401`, i když má účet služby roli `view-users`. Ověřeno 20. 12. 2026 na Keycloaku 26.8.3 v lokálním prostředí (`docs/provoz/lokalni-prostredi.md`).
6. **Tajemství klienta** do správce klíčů s rotací pod klíčem `crm/keycloak-sync`, vlastnost `client_secret` (ADR-30). ExternalSecret `crm-api` ho předá jako `KEYCLOAK_SYNC_CLIENT_SECRET`. Nikdy do gitu. Tajemství musí existovat v každém prostředí, jinak ExternalSecret `crm-api` nevznikne.

## Konfigurace API

| Proměnná | Výchozí | Význam |
|---|---|---|
| `USER_STATUS_SYNC` | `enabled` | `disabled` synchronizaci výslovně vypne, jen pro lokální vývoj a testy. Bez konfigurace klienta API nenastartuje. |
| `KEYCLOAK_URL` | z `OIDC_ISSUER` | Základní adresa Keycloaku. V clusteru interní adresa služby, kterou propouští NetworkPolicy (namespace `keycloak`, port 8443). |
| `KEYCLOAK_REALM` | z `OIDC_ISSUER` | Realm. |
| `KEYCLOAK_SYNC_CLIENT_ID` | | Id klienta účtu služby, v base `crm-user-status`. |
| `KEYCLOAK_SYNC_CLIENT_SECRET` | | Tajemství klienta ze správce klíčů. |
| `USER_STATUS_SYNC_INTERVAL_SECONDS` | 300 | Interval úlohy. |
| `USER_STATUS_SYNC_BATCH` | 50 | Velikost dávky. Celý registr projde za `počet uživatelů / dávka × interval`. |
| `USER_STATUS_SYNC_TIMEOUT_MS` | 5000 | Limit jednoho volání Keycloaku. |
| `ACCESS_TOKEN_MAX_SECONDS` | 300 | Nejdelší povolená platnost přístupového tokenu, delší token CRM odmítne s 401. Jde jen zkrátit, hodnota nad 300 zastaví start (ADR-156). |

Při interní adrese musí Keycloak přijmout token získaný přes interní adresu. To platí, když má realm pevný hostname (`KC_HOSTNAME`), jinak Admin API token odmítne kvůli jinému vydavateli. Ověřit ve staging spolu s P1 z threat modelu (JWKS).

## Metriky a alerty

Ukazatele na portu 9000 (`/metrics`):

- `crm_user_status_oldest_check_age_seconds`: stáří nejstarší úspěšné kontroly v sekundách, uživatel bez kontroly se počítá od prvního přihlášení. Čte se z databáze, takže nezáleží na tom, ve kterém podu úloha běží.
- `crm_user_status_check_failures_total{code}`: neúspěšné kontroly podle kódu chyby v podu, kde úloha běžela.

- `crm_auth_token_lifetime_rejected_total`: přístupové tokeny odmítnuté s 401, protože jejich platnost je delší než `ACCESS_TOKEN_MAX_SECONDS` (výchozí 300) nebo nemají iat či exp (ADR-156). Každé odmítnutí je v auditu jako `auth.token_rejected` s id uživatele z tokenu, operací a id korelace, bez dalších údajů.

Alert `CrmUserStatusSyncStale` se spustí, když stáří nejstarší kontroly přesáhne 30 minut po dobu 15 minut. Alert `CrmUserStatusCheckFailures` hlásí opakované chyby kontrol a `CrmAccessTokenLifetimeRejected` (critical) odmítnuté tokeny. Uživatelé se v tu chvíli do CRM nedostanou. Opravit `access_token_lifespan` realmu a přepsání u klientů v Terraformu, limit v CRM se nezvyšuje (ADR-156). Pravidla platí jen tam, kde Prometheus čte PrometheusRule (otevřený bod v `CLAUDE.md`).

## Postup při alertu

1. V logu `crm-api` hledat „kontrola stavu uživatele v Keycloaku selhala“ s polem `code`, případně „chyba úlohy plánovače“ s `job` rovným `platform.user_status_sync`.
2. `token_http_401` nebo `token_http_400`: neplatné tajemství nebo vypnutý klient. Zkontrolovat klienta `crm-user-status` v Terraformu a hodnotu `crm/keycloak-sync` ve správci klíčů, po rotaci počkat na obnovení ExternalSecret (1 h) nebo ho vynutit.
3. `user_http_403`: účet služby nemá roli `view-users`.
4. `token_network`, `user_network`, `*_timeout`: Keycloak není dostupný z podu. Ověřit `KEYCLOAK_URL`, NetworkPolicy a stav Keycloaku.
5. `user_http_401` po novém tokenu: klient `crm-user-status` nemá výchozí scope `kc-admin-api` (bod 5 nastavení realmu), nebo Keycloak odmítá token vydaný přes interní adresu, viz pevný hostname výše.
6. Stáří roste bez chyb v logu: úloha neběží. Zkontrolovat, že API běží a že `USER_STATUS_SYNC` není `disabled`. Řádek `platform.job_leases` s `name` `platform.user_status_sync` a `lease_until` v budoucnosti znamená běh v jiném podu. Po pádu podu lease vyprší sám.
7. „Úloha platform.user_status_sync ztratila lease“: běh trval déle než lease a výsledky se nezapsaly. Hledat pomalé odpovědi Keycloaku a případně snížit `USER_STATUS_SYNC_BATCH`.

Dokud alert trvá, zakázaný uživatel zůstává v CRM aktivní a jde vybrat jako vlastník nebo schvalovatel. Přístup do CRM mu i tak skončí s tokenem do 5 minut. Deaktivace jednoho ze dvou pilotních adminů zablokuje schvalování druhou osobou (ADR-59, ADR-78).
