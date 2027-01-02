# Plán do pilotu – CRM F1

Stav k 10. 12. 2026. Řídí se ADR-52 a CLAUDE.md.

## 0. Výchozí podmínky a omezení

- Zdroj: snapshot větve `test/e2e` (commit 555eef2). Snapshot neobsahuje adresář `.git`, proto datum začátku projektu z gitu odvodit nejde. **Datum začátku projektu neznám.** Není tedy známo, kolik z plánovaných zhruba 5,5 měsíce F1 už uplynulo. Plán níže je relativní v týdnech od začátku plánu (týden 1 je první celý týden po jeho schválení).
- Stav je zjištěný čtením kódu, kontraktu `docs/api/crm-openapi-v1.21.yaml`, migrací, testů, manifestů a workflow. Testy jsem nespouštěl (ve snapshotu nejsou nainstalované závislosti). Položka „hotovo“ znamená, že implementace a testy v kódu existují, ne že prošly.
- Kontrakt má 120 operací. Implementováno je 108. Chybí těchto 12: `listProducts`, `getDealLineItems`, `replaceDealLineItems`, `requestSignature`, `changeProcessSubject`, `receiveDocusignConnect`, `receiveGraphNotifications`, `receiveGraphLifecycle`, `listMailboxes`, `setMailbox`, `receiveEshopWebhook`, `receiveTelephonyWebhook`. Poslední dvě patří do F2 a F3.
- Všechny odhady v tomto dokumentu jsou **odhad** v člověkodnech (MD) jako rozpětí. Nejsou to závazky.

## 1. Stav implementace F1

Legenda stavu: **hotovo**, **částečně**, **chybí**.

### 1.1 Doména

| Položka rozsahu | Stav | Důkaz v kódu | Poznámka |
|---|---|---|---|
| Jádro: registr modulů, kategorie, acyklický graf, fáze výmazu | hotovo | `apps/api/src/platform/modules.ts`, `apps/api/src/modules/index.ts`, `apps/api/test/architecture.test.ts` | Registr kontroluje závislosti, cykly, fázi a obsluhu výmazu a jedinečnost poskytovatelů hledání (ADR-33, ADR-37, ADR-67). |
| Jádro: trasy jen z kontraktu, fail-closed oprávnění | hotovo | `apps/api/src/app.ts`, `apps/api/src/platform/contract.ts`, `apps/api/src/platform/permissions.ts`, `apps/api/test/contract.test.ts` | Trasa mimo kontrakt a operace mimo kontrakt zastaví start (ADR-94). |
| Jádro: outbox, inbox, dead letter, úklid po 30 dnech | hotovo | `apps/api/src/platform/events.ts`, `apps/api/src/platform/scheduler.ts`, `apps/api/test/outbox.test.ts` | Úklid mazáním po 30 dnech (ADR-61). Událost s položkou dead se neuklízí, replay-cli s auditem, metrika `crm_inbox_dead{handler}` a alert (ADR-135, B1, `docs/provoz/dead-letter-replay.md`). Měsíční partition s CronJob z CLAUDE.md v kódu ani v `deploy/` není. |
| Jádro: feature flagy a kill switch (ADR-34) | hotovo | `apps/api/src/platform/features.ts`, `apps/api/test/feature-flags.test.ts`, `apps/web/src/features/settings/FeaturesPage.tsx` | Kill switch každého modulu a funkční flag margin_rules v nastavení s důvodem a auditem, 503 module-disabled, čekající handlery a úlohy, výmaz běží vždy (ADR-137, ADR-151, B3). |
| Jádro: kvóty v Redisu (token bucket, denní čítače, pooly realtime a bulk) | hotovo, ověření ve staging čeká na Valkey od provozu | `apps/api/src/platform/quota.ts`, `quota-daily.ts`, `outbound.ts`, `apps/api/test/quota*.test.ts`, `outbound.test.ts`, `docs/provoz/kvoty.md` | Příchozí kvóta K1 s odpovědí 429, denní strop těla e-mailu a brána odchozích volání K2, adaptéry importu ji používají (ADR-163). Konektory M365, ERP a DocuSign ji použijí od začátku. |
| Firmy | hotovo | `apps/api/src/modules/core/accounts.ts`, `apps/api/test/accounts.test.ts`, `apps/web/src/features/accounts/` | IČO jen při vytvoření. Párování s ERP (`erp_id`, událost `account.erp_linked`) nemá producenta, `erp_id` vzniká vždy null. |
| Kontakty | hotovo | `apps/api/src/modules/core/contacts.ts`, `apps/api/test/contacts.test.ts`, `apps/web/src/features/contacts/` | |
| Leady včetně konverze a přenosu podprocesů | hotovo | `apps/api/src/modules/leads/index.ts`, `apps/api/src/modules/leads/processes.ts`, `apps/api/test/leads.test.ts`, `apps/api/test/convert.test.ts`, `apps/web/src/features/leads/` | Stavový model, znovuotevření, lhůta první reakce (ADR-44, ADR-66, ADR-73, ADR-105). |
| Obchody a pipeline | hotovo | `apps/api/src/modules/deals/deals.ts`, `apps/api/src/modules/deals/pipelines.ts`, `apps/api/test/deals.test.ts`, `apps/web/src/features/deals/` | Fáze, historie, uzavření, znovuotevření, změna pipeline, tabule. Žádná výchozí pipeline v migracích, admin ji musí založit. |
| Položky obchodu s produkty z ERP (ADR-53, ADR-64, ADR-77) | chybí | `apps/api/src/modules/deals/deals.ts` (`has_line_items` vždy false, řádek 243), `apps/api/src/modules/processes/discounts.ts` (`line_items_hash: null`, `margin_percent: null`) | Operace `getDealLineItems`, `replaceDealLineItems` a UI položek chybí. |
| Pozastavení obchodu | hotovo | `apps/api/src/modules/deals/deals.ts` (`setDealHold`), `apps/api/src/modules/deals/index.ts` (úloha `deals.hold_expiry`), `apps/api/src/modules/tasks/index.ts` (`tasks.hold_reminders`), `apps/web/src/features/deals/HoldDialog.tsx` | ADR-48, ADR-69, ADR-84. |
| Aktivity | částečně | `apps/api/src/modules/activities/index.ts`, `apps/api/test/activities.test.ts`, `apps/web/src/features/activities/Timeline.tsx` | Ruční aktivity hotové. E-maily z M365 nevznikají a `getEmailBody` vrací vždy 503 (řádek 166 až 178). |
| Úkoly | hotovo | `apps/api/src/modules/tasks/index.ts`, `apps/web/src/features/tasks/`, `apps/web/e2e/tasks.spec.ts` | Včetně anonymizace (ADR-128). |
| Přílohy | hotovo | `apps/api/src/modules/attachments/index.ts`, `apps/api/src/platform/storage.ts`, `apps/api/test/attachments.test.ts`, `apps/api/test/storage.test.ts`, `apps/web/src/features/attachments/` | Předpodepsané URL, dočasný klíč a kopie s SHA-256 (ADR-106, ADR-129). Funkčnost závisí na volbě úložiště s podporou SHA-256. |
| Deduplikace, sloučení a vazby | hotovo | `apps/api/src/modules/dedupe/index.ts`, `apps/api/src/modules/core/merge.ts`, `apps/api/test/dedupe.test.ts`, `apps/web/src/features/dedupe/DuplicatesPage.tsx`, `apps/web/src/features/links/RecordLinks.tsx` | ADR-68, ADR-79, ADR-82. Odklad příchozích dat při výmazu bude potřeba i v konektorech. |
| Audit | hotovo | `apps/api/src/platform/audit.ts`, `apps/api/src/modules/audit/index.ts`, `apps/web/src/features/settings/AuditPage.tsx` | Čtení auditu se samo audituje (ADR-108). |
| Hierarchie a týmy | hotovo | `apps/api/src/modules/org/index.ts`, `apps/api/test/org.test.ts`, `apps/web/src/features/settings/OrgPage.tsx` | ADR-58, ADR-70. |
| Procesy obchodu D8 a brány | částečně | `apps/api/src/modules/processes/instances.ts`, `apps/api/src/modules/processes/definitions.ts`, `apps/api/src/modules/deals/gates.ts`, `apps/api/test/processes.test.ts`, `apps/web/src/features/processes/` | Spuštění, přechod, zrušení, přeřazení, fronty, SLA, `getDealGates` hotové. Chybí `changeProcessSubject` (ADR-80, ADR-88). |
| Schvalování slev | částečně | `apps/api/src/modules/processes/discounts.ts`, `apps/api/test/discounts.test.ts`, `apps/web/src/features/settings/DiscountRulesPage.tsx` | Úrovně, eskalace, snapshot, zneplatnění, skrytá marže hotové. Chybí měření proti ceníkové ceně položek a marže, protože chybí položky a ERP. Flag margin_rules nemá mechanismus. |
| Předprodej | hotovo | `apps/api/src/modules/processes/instances.ts`, `apps/api/migrations/processes/0001_processes.sql` | Přenos z leadu při konverzi je v `apps/api/src/modules/leads/processes.ts`. |
| Právní kontrola a DocuSign (ADR-51, ADR-63, ADR-80, ADR-144) | částečně | `apps/api/src/modules/processes/instances.ts`, `apps/api/src/platform/config.ts` (skupina `docusign`), `apps/api/test/legal-review.test.ts`, `docs/provoz/docusign-pilot.md` | Spuštění právní kontroly s posuzovanou verzí smlouvy a definice bez fáze podpisu fungují vždy (C8). Prostředí DocuSign je v konfiguraci nasazení, v pilotu demo s vypnutým konektorem. Fázi signature lze použít jen se zapnutým konektorem. Konektor DocuSign, `requestSignature`, `receiveDocusignConnect` a `changeProcessSubject` chybí (C3). **Důsledek:** v pilotu je brána legal_review průchodná s definicí bez fáze podpisu, kterou admin nastaví podle `docs/provoz/docusign-pilot.md`. |
| Produkty a ceny z ERP (ADR-53, ADR-64, ADR-77) | chybí | `listProducts` není v `apps/api/src/`, `apps/api/src/modules/deals/deals.ts` (řádek 61, marže vždy null) | Adaptér ERP s cache 5 až 15 minut neexistuje. |
| M365 e-mail (ADR-57, ADR-27) | chybí | `apps/api/src/modules/activities/index.ts` (řádek 166, „Konektor M365 zatím není nasazený, proto 503“) | Chybí odběry Graph, notifikace, životní cyklus, delta, správa schránek, ukládání metadat a úryvku. |
| Náhled metadat e-mailů podřízených (ADR-42, ADR-109) | hotovo | `apps/api/src/modules/settings/index.ts`, `apps/api/test/mail-visibility.test.ts`, `apps/web/src/features/settings/MailVisibilityPage.tsx` | Bez konektoru M365 se ale nemá na čem projevit. Zapnutí podmiňuje stanovisko právníka. |
| Výmaz osobních údajů | částečně | `apps/api/src/modules/privacy/index.ts`, `apps/api/src/platform/erasure.ts`, `apps/api/src/modules/core/erasure.ts`, `apps/api/src/modules/leads/erasure.ts`, `apps/api/test/privacy.test.ts`, `apps/web/src/features/settings/PrivacyPage.tsx`, `apps/web/src/features/privacy/ErasureRequestDialog.tsx` | Fáze, zámky, lhůty, stažení, deník `erasure-journal/` a metrika po lhůtě hotové. Chybí obsluha výmazu a odklad příchozích dat v konektorech M365, DocuSign a ERP (ADR-89, ADR-95, ADR-98). Výjimky čekají na právníka (ADR-59). |
| Oprávnění, role, citlivá oprávnění se schválením druhou osobou | hotovo | `apps/api/src/platform/permissions.ts`, `apps/api/src/modules/access/index.ts`, `apps/api/src/platform/users.ts`, `apps/api/test/access.test.ts`, `apps/api/test/related-scope.test.ts`, `apps/web/src/features/settings/RolesPage.tsx` | `user.sensitive_access_changed` a audit jsou, i při schválené změně oprávnění role. Alert `CrmSensitiveAccessGranted` nad `crm_sensitive_access_grants_total` a upozornění adminů (A6, ADR-165, `docs/provoz/citliva-opravneni.md`). |
| Nastavení: politiky, číselníky, pipeline, definice, jazyky | hotovo | `apps/api/src/modules/settings/index.ts`, `apps/api/src/platform/policies.ts`, `apps/api/src/modules/i18n/index.ts`, `apps/web/src/features/settings/` | Sekce Schránky z UX 12 chybí (viz M365). |
| Globální hledání a uložené pohledy | hotovo | `apps/api/src/modules/search/index.ts`, `apps/api/src/platform/search.ts`, `apps/api/src/modules/views/index.ts`, `apps/api/test/search.test.ts`, `apps/api/test/views.test.ts`, `apps/web/src/features/search/`, `apps/web/src/features/views/ViewPicker.tsx` | ADR-112, ADR-121, ADR-125, ADR-130. |
| Upozornění v aplikaci | částečně | `apps/api/src/modules/notifications/index.ts`, `apps/web/src/features/notifications/NotificationBell.tsx` | V aplikaci hotové. E-mailové kopie u SLA a schvalování z UX 10 chybí, ADR-122 je odkládá až na odesílání přes M365. |
| Import dat z HubSpotu (ADR-143, ADR-146, ADR-147, C6) | částečně | `apps/api/src/modules/import/`, `apps/api/test/import-run.test.ts`, `apps/api/test/import-hubspot.test.ts`, `docs/provoz/import-dat.md` | Modul import s mapováním, zkušebním a ostrým během, deduplikací a adaptérem HubSpot hotový proti falešnému serveru podle dokumentace. Chybí ověření s testovacím účtem HubSpot a token aplikace (neověřené údaje API v `docs/provoz/import-dat.md`), egress na `api.hubapi.com` (D4), obrazovky C10 a adaptér Salesforce C7. Položky obchodů a přílohy se nepřevádějí. |

### 1.2 UI

| Položka rozsahu | Stav | Důkaz v kódu | Poznámka |
|---|---|---|---|
| Stránky záznamů, seznamy, tabule, pruh fází, rychlé akce, zkratky | hotovo | `apps/web/src/app/App.tsx`, `apps/web/src/features/`, `apps/web/src/features/shortcuts/` | |
| Položky obchodu a výběr produktu | chybí | v `apps/web/src/features/deals/` není | UX 6.4. |
| Právní kontrola: odeslání k podpisu, nová verze smlouvy, stav obálky | chybí | `apps/web/src/features/processes/ProcessPage.tsx` (řádek 131 jen text o čekání na podpis) | UX 7. |
| Schránky M365 v nastavení | chybí | `apps/web/src/app/App.tsx` (pod `settings` jen `mail` pro náhled) | UX 12. |
| Tělo e-mailu na vyžádání | chybí | v `apps/web/src/` žádné volání `getEmailBody` | |
| Vizuální styl od grafika | chybí | `apps/web/src/styles/tokens.css` (vlastní tokeny), `docs/ux/ux-ui.md` oddíl 16 | Návrh a logo od grafika jsou otevřená otázka. |
| Přístupnost v prohlížeči (ADR-134) | částečně | `apps/web/e2e/`, `apps/web/test/axe.ts`, `.github/workflows/ci.yml` (job `e2e`) | Pokryto: založení leadu, konverze, pruh fází s branou, řazení, hledání, úkol, schválení slevy (schválení poslední úrovně a průchod bránou fáze, zamítnutí s povinným komentářem, nová žádost), detail podprocesu (posun předprodeje do dokončení, právní kontrola bez fáze podpisu podle ADR-144, zamítnutí s komentářem, přeřazení, zrušení) v `processes.spec.ts` a všechny obrazovky nastavení a detail podprocesu v `screens.spec.ts` s axe a reflow při 320 CSS px (C4). Chybí hlavní úloha 5 z UX 15 (odeslání k podpisu): UI odeslání není (C2) a API odešle jen z fáze signature se zapnutým konektorem DocuSign (C3), který ukázka nemá. Testy proti API s Keycloakem ADR-134 odkládá na staging. |
| Jazykové verze | hotovo | `apps/web/src/i18n/I18n.tsx`, `i18n/messages/cs-CZ.json`, `apps/web/src/features/settings/LanguagesPage.tsx` | |

### 1.3 Provoz

| Položka rozsahu | Stav | Důkaz v kódu | Poznámka |
|---|---|---|---|
| Image API a webu, bez rootu, jen pro čtení | hotovo | `Dockerfile`, `Dockerfile.web`, `.github/workflows/ci.yml` (job `image`) | |
| Kustomize base a overlay, Pod Security, NetworkPolicy, HPA, PDB, ExternalSecrets, migrace PreSync | hotovo | `deploy/base/`, `deploy/check-pod-security.py` | |
| Overlay staging a prod připravené k nasazení | částečně | `deploy/overlays/staging/kustomization.yaml`, `deploy/overlays/prod/kustomization.yaml` | Digesty jsou nuly, hosty `*.example.cz` jsou zástupné. Jen dev má skutečný digest. |
| Tři hosty a egress allowlist (ADR-29) | částečně | `deploy/base/ingress.yaml`, `deploy/base/networkpolicy.yaml` | Jen host crm. Host inbound pro webhooky chybí. Egress k Graph, DocuSign a ERP chybí. |
| Release, podpis, povýšení | hotovo | `.github/workflows/release.yml`, `deploy/set-image-digest.py`, `deploy/check-release-paths.py` | ADR-126 je ve stavu navrženo. Ověření podpisu v clusteru je navazující krok (ADR-117). |
| Integrita pnpm a sken zranitelností (B11) | hotovo v kódu, první běh v CI čeká na PR | `tools/ci/install-pnpm.sh`, `pnpm-workspace.yaml`, `security/`, `deploy/check-vex.py`, `.github/workflows/ci.yml` (job `image`), `release.yml`, `security.yml`, `docs/provoz/sken-zranitelnosti.md` | Ověřená instalace pnpm, Grype a Syft ověřené podpisem a SHA-256, brána Critical a High s opravou v CI a v release před podpisem, SBOM jako attestace ověřovaná při povýšení, denní sken vydaných digestů s issue (ADR-166). Web na oficiálním nginx alpine-slim s upgradem balíčků distribuce, API bez npm, Node 26.15.1 (ADR-167 navrženo). Lokálně 22. 12. 2026 brána prošla u obou image i lockfilu. |
| Zálohy a obnova, opakování výmazů | částečně | `docs/provoz/obnova-ze-zalohy.md`, `apps/api/src/reapply-erasures-cli.ts`, `apps/api/src/erasure-journal-cli.ts`, `apps/api/src/modules/privacy/index.ts` (odběratel `privacy.erasure_journal`, úloha `privacy.erasure_journal_migrate`) | Postup a nástroje jsou, deník je v samostatném bucketu s klíči zapisovače a čtenáře a ověřením schématu (B12, ADR-148). Konfigurace WAL archivu a PITR 30 dní v repozitáři není a test obnovy neproběhl. |
| Databázové role crm_app a vlastník schémat (ADR-131) | hotovo v kódu | `apps/api/src/platform/migrate.ts`, `apps/api/test/runtime-role.test.ts`, `deploy/base/externalsecret.yaml` | Role a tajemství v prostředí musí založit provoz. |
| Metriky Prometheus | hotovo v kódu | `apps/api/src/platform/metrics.ts`, `apps/api/src/app.ts`, `apps/api/test/http-metrics.test.ts`, `deploy/base/podmonitor.yaml` | Endpoint `/metrics` na portu 9000. Metrika požadavků započítá každou odpověď včetně chyb vyhozených výjimkou a nese typ problému (OBS-K1). Sběr přes PodMonitor, anotace prometheus.io odstraněny. Nasazení čeká na bod 17. |
| OpenTelemetry | hotovo v kódu | `packages/tracing` (sdílený balíček s Marketingem, ADR-330), `apps/api/src/platform/tracing.ts`, `apps/api/test/tracing.test.ts`, `apps/api/migrations/platform/0014_outbox_traceparent.sql` | Ruční instrumentace: požadavky, Postgres, odchozí HTTP, doručení událostí a úlohy plánovače, traceparent, trace_id v logu, atributy bez osobních údajů hlídá test. Export OTLP podle OTEL_*, adresu sběrače nastaví overlay po bodu 17 (`docs/provoz/observabilita-slo.md`). Návrh ADR čeká na vlastníka. |
| SLO 99,5 % | hotovo v kódu | `deploy/base/prometheusrule-slo.yaml`, `deploy/prometheus/slo-test.yaml`, `deploy/check-prometheus-rules.py`, `docs/provoz/observabilita-slo.md` | Definice chyby, záznamy a alerty multi-window multi-burn-rate, alerty dostupnosti cílů, ověření promtool a jednotkovými testy v CI. SLO latence se stanoví po čtyřech týdnech pilotu. Platnost čeká na bod 17 a ověření, že cluster načítá PrometheusRule. |
| JSON logy bez osobních údajů | hotovo | `apps/api/src/app.ts`, `apps/api/test/log-error.test.ts`, `apps/web/nginx/nginx.conf` | ADR-116, ADR-128, ADR-132. |

### 1.4 Shrnutí stavu

Hotové je doménové jádro bez integrací. Do pilotu chybí všechny tři konektory F1 (M365, DocuSign, ERP), položky obchodu, feature flagy a kill switch, observabilita nad rámec endpointu metrik a připravená prostředí staging a prod. Bez konektoru DocuSign je výchozí brána právní kontroly neprůchodná.

## 2. Blokující body mimo tým

| # | Bod | Kdo zařídí | Co blokuje | Zdroj |
|---|---|---|---|---|
| 1 | Stanovisko právníka k náhledu metadat e-mailů podřízených | interní právník, zadává vlastník | celý pilot | CLAUDE.md, ADR-27, ADR-28 |
| 2 | Stanovisko právníka k výjimkám z výmazu | interní právník | ostré použití výmazu v pilotu | ADR-59 |
| 3 | Posouzení podobnosti UI se Salesforce | právník, podklady dodá Dev C | spuštění pilotu, případné úpravy UI | ADR-71, UX 15 |
| 4 | Vizuální návrh a logo | grafik, zadává vlastník | finální vzhled a tím i posouzení právníkem v bodě 3 | UX 14 a 16 |
| 5 | Specifikace a sandbox ERP | vlastník ERP nebo jeho dodavatel | produkty, ceny, položky, maržová pravidla | CLAUDE.md, ADR-24, ADR-53 |
| 6 | Vývojový účet DocuSign v demo prostředí a Connect s HMAC, tajemství `crm/docusign` | vlastník, správce DocuSign | podpis smluv přes DocuSign v dev a staging (C3). Bránu legal_review v pilotu neblokuje, pilot má definici bez fáze podpisu (ADR-144, C8) | CLAUDE.md, ADR-51, ADR-144, `docs/provoz/docusign-pilot.md` |
| 7 | Admin consent v Entra ID a omezení aplikace na skupinu schránek v Exchange Online | správce M365 | konektor M365 | ADR-57 |
| 6a | Definice právní kontroly bez fáze podpisu podle `docs/provoz/definice/pravni-kontrola-pilot.json` s frontou role legal ve fázi Posouzení i Podpis mimo CRM v prostředí pilotu před prvním skutečným obchodem | admin pilotu, frontu legal rozhodl vlastník 23. 12. 2026 | bránu legal_review v pilotu | ADR-54, ADR-144, ADR-174, `docs/provoz/docusign-pilot.md` |
| 6b | Definice předprodeje s rolemi řešitelů admin, manager a sales podle `docs/provoz/definice/predprodej-pilot.json` v prostředí pilotu před prvním skutečným obchodem | admin pilotu, rozhodl vlastník 23. 12. 2026 | bez ní web i API přijmou posuzovatele smluv jako řešitele předprodeje | ADR-54, ADR-175, `docs/provoz/docusign-pilot.md` |
| 8 | Dva uživatelé s rolí admin | vlastník | schválení výmazu a změn citlivých oprávnění | ADR-59, ADR-78 |
| 8a | Aspoň jeden aktivní uživatel s rolí legal (posuzovatel smluv), který nevlastní obchody pilotu, přiřazený přes Terraform s revizí druhou osobou a jednou přihlášený do CRM | vlastník, správce Keycloaku přes Terraform (bod 9) | řešitele právní kontroly a tím bránu legal_review v pilotu, bez něj zůstane kontrola bez řešitele. Role legal má citlivé `crm:processes:queue`, přiřazení proto vyvolá alert a upozornění adminů, které se ověří podle `docs/provoz/citliva-opravneni.md` | ADR-90, ADR-165, ADR-174, ADR-175 |
| 9 | Repozitář Terraformu pro realm s ochranou větve a povinnou revizí | správce Keycloaku | přiřazení rolí pilotním uživatelům | ADR-90 |
| 10 | Veřejný klient crm-web s PKCE a přesměrováním na `/auth/callback` každého prostředí | správce Keycloaku přes Terraform | přihlášení do UI | ADR-111, ADR-116 |
| 11 | Úložiště S3 s SHA-256 u PutObject a CopyObject, adresa dostupná z prohlížeče, CORS. Samostatný bucket deníku výmazů bez pravidla mazání a bez CORS, v prod s Object Lock nebo verzováním, klíče zapisovače a čtenáře ve správci klíčů (`crm/erasure-journal-writer`, `crm/erasure-journal-reader`) | provoz | přílohy, smlouvy, deník výmazů | ADR-106, ADR-129, ADR-133, ADR-148 |
| 12 | Role Postgresu crm_app a vlastník schémat, tajemství `crm/api`, `crm/migrate`, `crm/storage` | provoz nebo DBA | start API a migrací | ADR-131, `deploy/base/externalsecret.yaml` |
| 13 | Postgres s WAL archivem a PITR 30 dní | provoz | provozní připravenost | CLAUDE.md |
| 14 | Prostředí staging a prod v GitHubu se schválením, přístup clusteru do ghcr.io, aplikace ArgoCD pro každé overlay | správce GitHubu a clusteru | nasazení staging a prod | ADR-117 |
| 15 | GitHub App pro PR s digesty, potom ochrana main | správce GitHubu | povinná revize a kontroly CI na main | ADR-126 |
| 16 | Skutečné DNS, TLS a host inbound dostupný z internetu pro webhooky | provoz | M365 a DocuSign v prostředí | ADR-29, overlay se zástupnými hosty |
| 17 | Prometheus v namespace monitoring a sběrač OpenTelemetry | provoz | SLO a alerty | CLAUDE.md, `deploy/base/networkpolicy.yaml` |
| 18 | Schválení ADR-126 až ADR-134 (stav navrženo) | vlastník | závaznost implementovaných pravidel | `docs/adr/adr-register.md` |
| 19 | Výběr 10 pilotních uživatelů, z nich 5 pro testy použitelnosti, jejich hierarchie, týmy a skupina schránek | vlastník a vedení obchodu | data pilotu, bod 7 | UX 15, ADR-57, ADR-58 |

Body, které pilot neblokují, ale mají běžet v F1: registrace addonu Shoptet (ADR-43), podání ověření Google OAuth pro scope Gmailu (CLAUDE.md), výběr výrobce PBX.

Nerozhodnuté otázky, které nejsou v ADR ani v kódu: zda pilot potřebuje převod dat z HubSpotu, zda pilot poběží proti demo prostředí DocuSign, nebo proti produkčnímu účtu, a zda jsou e-mailové kopie upozornění z UX 10 podmínkou pilotu.

## 3. Plán zbývající práce

### 3.1 Seznam práce s odhadem

Odhady jsou **odhad** v MD. „Hned“ znamená bez externího vstupu. „Čeká“ uvádí číslo blokujícího bodu z oddílu 2.

| ID | Práce | Kdo | Odhad MD | Hned nebo čeká |
|---|---|---|---|---|
| A1 | Feature flagy a kill switch (ADR-34) včetně flagu margin_rules | Dev A | 4 až 7 | hned |
| A2 | Položky obchodu v API: `getDealLineItems`, `replaceDealLineItems`, list_unit_price, politika line_item_price_override, částka jako součet, měny (ADR-77), `line_items_hash` a marže ve snapshotu schválení, událost `deal.line_items_changed` | Dev A | 8 až 12 | hned proti rozhraní adaptéru s náhradou |
| A3 | `changeProcessSubject` a návrat do první ruční fáze (ADR-80, ADR-88), napojení na odvolání obálky | Dev A | 4 až 6 | hned |
| A4 | Příchozí kanál webhooků: ověření podpisu, inbox, 202, otisk těla, host inbound v ingress, egress allowlist (ADR-25, ADR-29) | Dev A | 5 až 8 | hned, ověření v prostředí čeká na 16 |
| A5 | Kvóty v Redisu: token bucket, denní čítače, pooly realtime a bulk. Rozhodnuto ADR-163, zadání v `docs/plan/zadani/zadani-kvoty.md`. Příchozí kvóty K1 a brána odchozích volání K2 hotové (KVOTY-K1, KVOTY-K2). Zbývá ověření ve staging: zastavení Redisu bez 5xx a alert `CrmQuotaBackendDown` (kritérium 5), Valkey s TLS a uživatelem ACL od provozu, limity podle X1 | Dev A | zbývá 0,5 až 1 | čeká na Valkey v prostředí od provozu |
| A6 | Observabilita: OpenTelemetry, ServiceMonitor, alerty (SLO 99,5 %, `crm_erasure_requests_overdue`, dead letter, citlivá oprávnění podle ADR-90). Hotovo (OBS-K1, B1, A6-K1 až A6-K6, ADR-165): OpenTelemetry, PodMonitor, SLO, dead letter, alert `CrmErasureRequestsOverdue` (`docs/provoz/zadosti-o-vymaz.md`) a alert nového držitele citlivého oprávnění `CrmSensitiveAccessGranted` (critical) s upozorněním adminů v aplikaci z role v tokenu i ze schválené změny oprávnění role (`docs/provoz/citliva-opravneni.md`) | Dev A | hotovo | nasazení čeká na 17 |
| A7 | Rozhodnout a dodělat měsíční partition z CLAUDE.md, nebo nový ADR, že stačí mazání | Dev A s vlastníkem | 1 až 4 | hned |
| A8 | Staging: testy proti API s Keycloakem (ADR-134), test obnovy včetně `reapply-erasures` | Dev A | 6 až 9 | čeká na 9 až 14 |
| B1 | Adaptér ERP pro produkty a ceny s cache 5 až 15 minut, 503, kontraktní testy proti náhradě | Dev B | 4 až 6 | hned |
| B2 | Adaptér ERP proti sandboxu, mapování cen po měnách a nákupních cen, zapnutí margin_rules | Dev B | 5 až 8 | čeká na 5 |
| B3 | Konektor DocuSign: `requestSignature`, `receiveDocusignConnect` s HMAC, stav obálky přes API, uložení podepsané verze jako přílohy, odvolání obálky, completed u ukončeného procesu (ADR-51, ADR-63, ADR-80) | Dev B | 12 až 18 | návrh a náhrada hned, ověření čeká na 6 |
| B4 | Konektor M365: odběry Graph s clientState, životní cyklus, obnova, delta, `listMailboxes`, `setMailbox`, ukládání metadat a úryvku do aktivit, `getEmailBody` přes Graph | Dev B | 18 až 28 | návrh a náhrada hned, ověření čeká na 7 a 16 |
| B5 | Výmaz v konektorech: obsluha výmazu, odklad a zahození příchozích dat (ADR-89, ADR-95, ADR-98) | Dev B | 4 až 6 | hned po B3 a B4 |
| B6 | E-mailové kopie upozornění u SLA a schvalování (UX 10) | Dev B | 3 až 5 | čeká na rozhodnutí vlastníka a na B4 |
| C1 | UI položek obchodu, výběr produktu, přepsání ceny podle politiky, potvrzení zneplatnění, režim čtení při 503 | Dev C | 6 až 9 | hned nad ukázkou |
| C2 | UI právní kontroly: odeslání k podpisu, nová verze smlouvy, stav obálky bez obnovení stránky | Dev C | 4 až 6 | hned nad ukázkou |
| C3 | UI schránek M365 v nastavení a tělo e-mailu na vyžádání v časové ose | Dev C | 4 až 7 | hned nad ukázkou |
| C4 | Rozšíření testů v prohlížeči: schválení slevy, odeslání k podpisu, obrazovky nastavení, detail podprocesu. Hotovo kromě odeslání k podpisu (`apps/web/e2e/processes.spec.ts`, `apps/web/e2e/screens.spec.ts`). Ukázka vyhodnocuje brány a úrovně schválení podle kontraktu a má pilotní definici právní kontroly. Opraveno: reflow obrazovek nastavení a detailu podprocesu při 320 CSS px, sémantika seznamu problémů v editoru pipeline a definice, zastaralý stav bran po rozhodnutí podprocesu, text nesplněné brány z API. Test odeslání k podpisu přijde s C2 a konektorem C3 | Dev C | hotovo, zbývá 0,5 na podpis | podpis čeká na C2 a C3 |
| C5 | Zapracování vizuálního návrhu grafika do tokenů a komponent | Dev C | 3 až 6 | čeká na 4 |
| C6 | Úpravy UI podle posouzení právníka | Dev C | 2 až 10 | čeká na 3 |
| C7 | Ruční test přístupnosti s klávesnicí a čtečkou, testy použitelnosti s 5 uživateli (UX 15) | Dev C | 3 až 5 | čeká na 19 a na staging |
| X1 | Příprava pilotu: konfigurace pipeline, definic, pravidel slev, týmů a hierarchie, výkonový test pro 10 uživatelů, oprava nalezených chyb | všichni | 8 až 15 | čeká na 19 a na staging |

Součty (odhad): Dev A 38 až 62 MD, Dev B 46 až 71 MD, Dev C 26 až 49 MD, společná příprava 8 až 15 MD. **Celkem 118 až 197 MD.**

### 3.2 Sprinty

Předpoklad pro výpočet: 10 pracovních dní ve sprintu a efektivně 7 až 8 MD vývoje na osobu (zbytek revize, podpora a chyby). Nejvíc práce má Dev B, proto část práce B přebírá Dev A (A4 je u Dev A už v tabulce). Pokud plán začne v prosinci 2026, sníží kapacitu prvního sprintu svátky. Kapacita osmi sprintů je při tomto předpokladu zhruba 170 až 190 MD, takže horní hranice odhadu (197 MD) se do S8 nevejde.

| Sprint | Týdny | Dev A | Dev B | Dev C | Externí vstup potřebný do konce sprintu |
|---|---|---|---|---|---|
| S1 | 1 a 2 | A1, začátek A2 | B1, návrh rozhraní konektorů M365 a DocuSign | C1 nad ukázkou | zadat body 1, 2, 5, 6, 7, 18 a 19 |
| S2 | 3 a 4 | dokončení A2, A3 | B3 proti náhradě | C2, dokončení C1 | 6 (DocuSign), 11, 12 |
| S3 | 5 a 6 | A4, A5 | B3 proti demo účtu DocuSign, začátek B4 proti náhradě | C3, C4 | 7 (admin consent), 16 |
| S4 | 7 a 8 | A6, A7 | B4 proti testovacímu tenantu | C4, podklady pro právníka k bodu 3 | 4 (grafik), 9, 10, 14 |
| S5 | 9 a 10 | A8, převzetí ukládání e-mailů do aktivit z B4 | dokončení B4, B5 | C5 | 5 (ERP sandbox), 17 |
| S6 | 11 a 12 | podpora staging, opravy | B2, B6 podle rozhodnutí | C6 podle výsledku právníka | 1, 2, 3 (stanoviska právníka) |
| S7 | 13 a 14 | X1 | X1 | C7, X1 | 8, 19 |
| S8 | 15 a 16 | rezerva, start pilotu | rezerva | rezerva | |

Při horní hranici odhadu nebo při zpoždění bodu 7 o víc než jeden sprint se pilot posouvá za S8. Odhad termínu připravenosti pilotu je **14 až 20 týdnů od začátku plánu** (odhad) za podmínky, že externí vstupy přijdou podle sloupce vpravo. Jestli to odpovídá 5,5 měsíce z ADR-52, nejde ověřit, protože datum začátku projektu není známo.

### 3.3 Kritická cesta a závislosti

1. **M365 (nejdelší):** bod 7 a bod 16 → B4 (18 až 28 MD) → B5 → C3 → staging → X1. Admin consent je potřeba nejpozději na začátku S3, jinak se celý pilot posouvá.
2. **Právník:** body 1, 2 a 3 → C6 → start pilotu. Bod 3 závisí na bodu 4 (grafik), protože posuzuje se celek obrazovky. Stanovisko k bodu 1 blokuje pilot bez ohledu na stav kódu.
3. **DocuSign:** pro pilot stačí C8, tedy definice právní kontroly bez fáze podpisu, a brána legal_review je průchodná (ADR-144). Podpis přes DocuSign ve vývojovém a testovacím prostředí potřebuje bod 6 → B3 (C3) → C2.
4. **ERP:** bod 5 → B2 → margin_rules. A2 a C1 jdou dělat hned proti náhradě. Bez sandboxu lze pilot spustit jen s obchody bez položek a list_amount (ADR-64), což je odchylka od rozsahu F1 a musí ji schválit vlastník.
5. **Prostředí:** body 9 až 14 a 17 → A8 a C7 → X1. Testy proti skutečnému API a Keycloaku dnes neexistují.

Vnitřní závislosti: A2 → C1 a B2. A3 → B3 (odvolání obálky). A4 → B3 a B4. A5 → B4 (throttling Graph). A1 → B2 (flag margin_rules).

## 4. Kritéria připravenosti pilotu (definice hotovo)

### Funkční
- Všech 118 operací kontraktu v1.21 pro F1 je implementováno (120 bez `receiveEshopWebhook` a `receiveTelephonyWebhook`) a start aplikace to ověří.
- Pět hlavních úloh z UX 15 projde na staging se skutečným přihlášením: založení leadu, konverze, posun obchodu do výhry přes brány, schválení slevy, odeslání smlouvy k podpisu.
- Obálka DocuSign ve stavu completed posune právní kontrolu a podepsaná verze je uložená jako příloha.
- E-maily pilotních schránek se objevují jako aktivity jen s metadaty a úryvkem a tělo jde načíst na vyžádání s auditem.
- Položky obchodu berou ceny z ERP sandboxu, nebo je výjimka podle bodu 4 v 3.3 písemně schválená vlastníkem.

### Bezpečnostní
- Stanovisko právníka k bodům 1, 2 a 3 je kladné nebo je zapracované.
- Náhled metadat e-mailů podřízených je vypnutý, dokud právník nerozhodne jinak.
- Aplikace M365 má v Exchange Online omezení na skupinu pilotních schránek a mimo ni schránku nezapne.
- Role pilotním uživatelům jsou přiřazené jen přes Terraform s revizí. Existují aspoň dva admini.
- Webhooky odmítají neplatný HMAC a clientState. Tajemství jsou jen ve správci klíčů.
- ADR-126 až ADR-134 jsou schválené vlastníkem a main má ochranu s povinnou revizí.
- Architektonický test fail-closed oprávnění (ADR-94) a test běhu pod rolí crm_app (ADR-131) prochází v CI.

### Provozní
- Staging a prod běží z podepsaných digestů povýšených přes `release.yml`, žádné zástupné hosty ani nulové digesty.
- Image ve staging a prod mají attestaci SBOM a poslední denní sken `security.yml` prošel bez otevřeného issue s nálezem (ADR-166).
- Metriky sbírá Prometheus, alerty pro SLO 99,5 %, dead letter, žádosti o výmaz po lhůtě a změny citlivých oprávnění jsou nasazené a jednou vyzkoušené.
- OpenTelemetry stopy dorazí do sběrače.
- WAL archiv a PITR 30 dní běží a jedna obnova na staging podle `docs/provoz/obnova-ze-zalohy.md` včetně `reapply-erasures` proběhla úspěšně.
- Kill switch umí vypnout každý konektor bez nasazení.

### Přístupnost (ADR-134)
- Testy v prohlížeči pokrývají všech pět hlavních úloh z UX 15 a projdou v CI bez opakování.
- Každá hlavní obrazovka a dialog projde kontrolou axe podle WCAG 2.2 AA včetně kontrastu, a to i po zapracování vzhledu od grafika.
- Obrazovky se vejdou do 320 CSS px bez vodorovného posuvníku.
- Ruční kontrola s klávesnicí a čtečkou obrazovky u hlavních úloh je zapsaná s výsledkem.

### Data
- V prod je nastavená pipeline, definice podprocesů, pravidla slev, číselníky, týmy a hierarchie pilotních uživatelů.
- Pilotní uživatelé jsou ve skupině schránek a mají role.
- Data z HubSpotu se převádějí (ADR-143). Zkušební běh bez neočekávaných problémů, ostrý běh dokončený podle `docs/provoz/import-dat.md` a shody rozhodnuté ve frontě deduplikace.
- Deník výmazů je v samostatném bucketu bez pravidla mazání, v prod s Object Lock nebo verzováním, práva klíčů zapisovače a čtenáře jsou ve staging ověřená a `erasure-journal verify` vrací `ok` (ADR-148).

## 5. Rizika

| Riziko | Dopad | Opatření |
|---|---|---|
| Admin consent v Entra ID přijde pozdě | Posun pilotu o stejnou dobu, M365 je na kritické cestě | Zadat v S1 s termínem. Vyvíjet B4 proti náhradě podle dokumentace Graph a testovacímu tenantu, pokud bude dostupný dřív. |
| Právník rozhodne proti náhledu metadat podřízených nebo se nevyjádří včas | Pilot nesmí začít | Zadat v S1 s podklady z ADR-27, ADR-42 a ADR-109. Výchozí stav vypnuto už je, takže kód změnu nepotřebuje. |
| Právník najde přílišnou podobnost UI | Přepracování obrazovek v posledních sprintech | Předat podklady co nejdřív v S4, ne až po dokončení všeho. Grafika zadat v S1. |
| ERP sandbox nebude do S5 | Položky a marže bez ověření, odchylka od F1 | A2, B1 a C1 proti náhradě. Rozhodnutí vlastníka o pilotu bez položek s list_amount. |
| Konektor M365 je pod odhadem (throttling, obnova odběrů, delta) | Přetížení Dev B a posun | Dev A přebírá ukládání do aktivit a kvóty. Rezerva v S8. |
| Dev B je jediný nositel znalosti konektorů | Výpadek jedné osoby zastaví všechny integrace | Revize kódu konektorů Dev A, sdílené rozhraní a náhrady v testech. |
| Neznámé datum začátku projektu | Nelze říct, zda plán drží 5,5 měsíce z ADR-52 | Vlastník doplní datum začátku a porovná s 14 až 20 týdny tohoto plánu. |
| Testy nebyly spuštěny při sestavení plánu | Stav hotovo může skrývat chyby | První den S1 spustit `pnpm -r test` a e2e a stav tabulky v oddílu 1 opravit. |
| Úložiště bez SHA-256 u CopyObject | Nahrání příloh neprojde (fail-closed podle ADR-129) | Ověřit zvolené úložiště proti požadavku hned při výběru, ne až na staging. |
| Chybí kill switch | Chybný konektor nejde vypnout bez nasazení | A1 v S1 před prvním konektorem. |
| Svátky na začátku plánu | Nižší kapacita S1 | Počítat s ní v S1 a nezadávat do S1 práci na kritické cestě kromě zadání externích bodů. |
| ADR-126 až ADR-134 nejsou schválené | Implementace se může změnit po rozhodnutí vlastníka | Schválit nebo zamítnout v S1. |
