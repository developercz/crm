# Katalog obrazovek CRM podle implementace

Verze 0.1. Popisuje uživatelské rozhraní tak, jak je skutečně implementované ve větvi test/e2e (snapshot commitu 555eef2). Zdrojem je kód v `apps/web/src`, texty v `i18n/messages/cs-CZ.json` a testy v `apps/web/e2e`. Specifikace, se kterou se katalog porovnává, je `docs/ux/ux-ui.md` verze 0.1. Řídí se ADR-71, ADR-85, ADR-96, ADR-108, ADR-110, ADR-111, ADR-113, ADR-120 až ADR-125 a ADR-134.

Wireframy jsou nízké. Ukazují jen rozložení prvků a jejich pořadí v kódu, ne vzhled. Barvy, písmo a ikony určují design tokeny v `apps/web/src/styles/tokens.css` a finální vzhled navrhne grafik. Popisky ve wireframech jsou texty z `cs-CZ.json`, hranaté závorky znamenají tlačítko, `▾` výběr ze seznamu a `( )` přepínač.

Cesty k souborům jsou relativní ke kořeni repozitáře. Zkratka `web/` znamená `apps/web/src/`.

## Obsah

1. Mapa navigace a rout
2. Obrazovky
3. Porovnání s `docs/ux/ux-ui.md`
4. Kontrola proti ADR-71 a ADR-85
5. Otevřené otázky z ux-ui.md sekce 16
6. Pokrytí obrazovek testy v prohlížeči

---

## 1. Mapa navigace a rout

Routy definuje `web/app/App.tsx` (pole `routes`). Všechny obrazovky kromě rozvržení se načítají líně. Routy samy oprávnění nehlídají. Oprávnění v tabulce určuje, kdy se položka ukáže v navigaci (`web/app/Shell.tsx`, pole `AREAS`) nebo v navigaci nastavení (`web/features/settings/SettingsLayout.tsx`, pole `SECTIONS`). Oblast nebo sekce nastavení s uvedeným modulem se skryje, když je modul vypnutý kill switchem, podle flagů z `/v1/settings/features`, které načítá relace (`moduleEnabled`, ADR-137). Modul je uvedený jen u modulů, které vypnout jde, dnes u oblasti Úkoly a sekce nastavení Import dat (modul `import`). Oblasti, položky tlačítka + Nový a sekce jádra (core, deals, leads, processes, dedupe) se neskrývají, jádro vypnout nejde (ADR-155). Skryje se i hledání v liště (modul `search`), zvonek upozornění (`notifications`) a uložené pohledy (`views`, zůstanou výchozí pohledy). O přístupu k datům rozhoduje API, obrazovka pak ukáže 403 nebo 404 (UX 1, bod 4).

| Routa | Obrazovka | Komponenta | Oprávnění (viditelnost) | ux-ui.md |
|---|---|---|---|---|
| `/` | přesměrování na Firmy, bez `crm:accounts:read` na první oblast navigace, kterou uživatel smí otevřít (role legal na Ke zpracování, ADR-174) | `Home` v `web/app/Shell.tsx` | žádné | 3 |
| `/auth/callback` | dokončení přihlášení | `start()` v `web/main.tsx` | žádné | 9 (401) |
| (všechny) | rozvržení aplikace | `Shell` v `web/app/Shell.tsx` | přihlášený uživatel | 3 |
| `/accounts` | pohled Firmy | `AccountsView` v `web/features/accounts/AccountsView.tsx` | `crm:accounts:read`, tlačítko Nová firma `crm:accounts:write` | 5 |
| `/accounts/:id` | stránka firmy | `AccountPage` v `web/features/accounts/AccountPage.tsx` | API, části podle `crm:contacts:read`, `crm:deals:read`, `crm:leads:read`, `crm:attachments:read`, `crm:tasks:read`, `crm:activities:read` | 6, 6.1 |
| `/contacts` | pohled Kontakty | `ContactsView` v `web/features/contacts/ContactsView.tsx` | `crm:contacts:read` | 5 |
| `/contacts/:id` | stránka kontaktu, úkoly kontaktu s `crm:tasks:read` (ADR-316) | `ContactPage` v `web/features/contacts/ContactPage.tsx` | API, výmaz `crm:privacy:request` | 6, 6.2 |
| `/leads` | pohled Leady | `LeadsView` v `web/features/leads/LeadsView.tsx` | `crm:leads:read` | 5 |
| `/leads/:id` | stránka leadu | `LeadPage` v `web/features/leads/LeadPage.tsx` | API, znovuotevření `crm:leads:reopen` | 6, 6.3 |
| `/deals` | pohled Obchody, seznam | `DealsView` v `web/features/deals/DealsView.tsx` | `crm:deals:read` | 5 |
| `/deals?view=board` | Tabule obchodů | `DealsBoard` v `web/features/deals/DealsBoard.tsx` | `crm:deals:read`, přesun `crm:deals:write` | 6.4 Další akce |
| `/deals/:id` | stránka obchodu | `DealPage` v `web/features/deals/DealPage.tsx` | API, přechody `crm:deals:write`, znovuotevření `crm:deals:reopen` | 6, 6.4 |
| `/tasks` | Úkoly | `TasksView` v `web/features/tasks/TasksView.tsx` | `crm:tasks:read` | 2 (jen v názvosloví) |
| `/work` | Ke zpracování | `WorkQueue` v `web/features/processes/WorkQueue.tsx` | `crm:processes:read`, záložka Moje role `crm:processes:write`, Bez řešitele `crm:processes:manage` | 7 |
| `/processes/:id` | detail podprocesu | `ProcessPage` v `web/features/processes/ProcessPage.tsx` | API (ADR-99) | 7 |
| `/duplicates` | Duplicity | `DuplicatesPage` v `web/features/dedupe/DuplicatesPage.tsx` | `crm:dedupe:decide` | chybí |
| `/reports` | Reporty, seznam s pohledy podle viditelnosti a filtrem entity v URL (R3) | `ReportsView` v `web/features/reports/ReportsView.tsx` | `crm:reports:read` a zapnutý modul `reports`, tlačítko Nový report `crm:reports:write` | chybí (ADR-183, ADR-184) |
| `/reports/new`, `/reports/:id/edit` | editor reportu s náhledem, `?entity=` předvyplní entitu | `ReportEditorPage` v `web/features/reports/ReportEditor.tsx` | `crm:reports:write`, úprava jen pro toho, kdo report smí měnit (ADR-184) | chybí (ADR-187, ADR-188) |
| `/reports/:id` | uložený report, spuštění s rozsahem dat přihlášeného | `ReportPage` v `web/features/reports/ReportPage.tsx` | `crm:reports:read`, Upravit a Archivovat podle ADR-184 | chybí (ADR-185) |
| `/settings` | přesměrování na první dostupnou sekci | `SettingsIndex` v `web/features/settings/SettingsLayout.tsx` | kterékoli z `crm:settings:admin`, `crm:i18n:translate`, `crm:privacy:request`, `crm:privacy:approve`, `crm:audit:read` | 12 |
| `/settings/policies` | Politiky | `PoliciesPage` v `web/features/settings/PoliciesPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/privacy` | Soukromí, žádosti o výmaz | `PrivacyPage` v `web/features/settings/PrivacyPage.tsx` | `crm:privacy:request` nebo `crm:privacy:approve` | 12 |
| `/settings/reason-codes` | Číselníky | `ReasonCodesPage` v `web/features/settings/ReasonCodesPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/custom-fields` | Vlastní pole (P2, ADR-199) | `CustomFieldsPage` v `web/features/settings/CustomFieldsPage.tsx` | `crm:settings:fields` | 12 |
| `/settings/validation-rules` | Validační pravidla (P3, ADR-200, ADR-201) | `ValidationRulesPage` v `web/features/settings/ValidationRulesPage.tsx` | `crm:settings:fields` | 12 |
| `/settings/page-layouts` | Rozložení stránek (P4, ADR-202) | `PageLayoutsPage` v `web/features/settings/PageLayoutsPage.tsx` | `crm:settings:fields` | 12 |
| `/settings/lead-conversion` | Přenos při konverzi (P4, ADR-203) | `ConversionMappingPage` v `web/features/settings/ConversionMappingPage.tsx` | `crm:settings:fields` | 12 |
| `/settings/pipelines` | seznam pipeline | `PipelinesPage` v `web/features/settings/PipelinesPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/pipelines/:id` | editor pipeline, `new` pro novou | `PipelineEditorPage` v `web/features/settings/PipelinesPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/discount-rules` | Pravidla slev | `DiscountRulesPage` v `web/features/settings/DiscountRulesPage.tsx` | `crm:settings:admin`, maržová podmínka `crm:products:cost` | 12 |
| `/settings/definitions` | Definice podprocesů | `DefinitionsPage` v `web/features/settings/DefinitionsPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/definitions/:id` | editor definice | `DefinitionEditorPage` v `web/features/settings/DefinitionsPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/roles` | Role a oprávnění | `RolesPage` v `web/features/settings/RolesPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/features` | Moduly a funkce | `FeaturesPage` v `web/features/settings/FeaturesPage.tsx` | `crm:settings:admin` | chybí (ADR-137) |
| `/settings/org` | Organizace | `OrgPage` v `web/features/settings/OrgPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/calendars`, `/settings/calendars/:id` | Pracovní kalendáře a editor kalendáře (ADR-178) | `CalendarsPage`, `CalendarEditorPage` v `web/features/settings/CalendarsPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/exchange-rates` | Kurzy měn: stav s posledním automatickým během, kurzy k datu, vývoj kurzu, přepočet, ruční stažení (ADR-177, ADR-179) | `ExchangeRatesPage` v `web/features/settings/ExchangeRatesPage.tsx` | každý přihlášený a zapnutý modul `fx`, správce s `crm:settings:admin` oddíl vidí i s vypnutým modulem, ruční stažení jen s `crm:settings:admin` | chybí (ADR-177) |
| `/settings/import` | Import dat, zdroje a historie běhů | `ImportPage` v `web/features/settings/ImportPage.tsx` | `crm:settings:admin` a zapnutý modul `import` | chybí (ADR-143) |
| `/settings/import/sources/:source` | mapování zdroje a zkušební běh | `ImportSourcePage` v `web/features/settings/ImportSourcePage.tsx` | `crm:settings:admin` a zapnutý modul `import` | chybí (ADR-143) |
| `/settings/import/runs/:id` | detail běhu, výsledek, problémy, ostrý běh | `ImportRunPage` v `web/features/settings/ImportRunPage.tsx` | `crm:settings:admin` a zapnutý modul `import` | chybí (ADR-143) |
| `/settings/mail` | Náhled e-mailů | `MailVisibilityPage` v `web/features/settings/MailVisibilityPage.tsx` | `crm:settings:admin` | 12 |
| `/settings/audit` | Audit | `AuditPage` v `web/features/settings/AuditPage.tsx` | `crm:audit:read` | chybí |
| `/settings/languages` | Jazyky | `LanguagesPage` v `web/features/settings/LanguagesPage.tsx` | `crm:settings:admin` nebo `crm:i18n:translate` | 12, 13 |
| `/settings/languages/:code` | editor překladů | `TranslationEditorPage` v `web/features/settings/LanguagesPage.tsx` | `crm:i18n:translate` | 12 |
| `*` | neexistující stránka | `NotFound` v `web/components/NotFound.tsx` | žádné | 9 (404) |

Dialogy bez vlastní routy, které otevírají obrazovky výše:

| Dialog | Komponenta | Otevírá ho |
|---|---|---|
| Globální hledání | `GlobalSearch` v `web/features/search/GlobalSearch.tsx` | lišta, Ctrl+K |
| Nová firma, kontakt, lead, obchod | `CreateAccountDialog`, `CreateContactDialog`, `CreateLeadDialog`, `CreateDealDialog` | pohled, tlačítko + Nový v liště, klávesa N |
| Uložit pohled | `SaveViewDialog` v `web/features/views/ViewPicker.tsx` | výběr pohledu |
| Uložit report, Uložit změny reportu | `SaveReportDialog` v `web/features/reports/SaveReportDialog.tsx` | editor reportu |
| Archivovat report? | `ConfirmDialog` | uložený report |
| Sloupce seznamu | `ColumnChooser` v `web/components/ListColumns.tsx` | pohled |
| Změnit vlastníka (hromadně) | `web/components/BulkActions.tsx` | lišta hromadných akcí |
| Konverze leadu | `ConvertDialog` v `web/features/leads/ConvertDialog.tsx` | stránka leadu |
| Diskvalifikace leadu | `DisqualifyDialog` v `web/features/leads/DisqualifyDialog.tsx` | stránka leadu |
| Uzavřít obchod, Změnit výsledek, Znovu otevřít | `CloseDialog`, `ReopenDialog` v `web/features/deals/StageDialogs.tsx` | stránka obchodu |
| Pozastavit, Prodloužit pozastavení | `HoldDialog` v `web/features/deals/HoldDialog.tsx` | stránka obchodu |
| Změnit pipeline | `PipelineChangeDialog` v `web/features/deals/PipelineChangeDialog.tsx` | stránka obchodu |
| Spustit podproces | `StartProcessDialog` v `web/features/processes/StartProcessDialog.tsx` | stránka obchodu a leadu |
| Schválit, Zamítnout, Zrušit, Přeřadit | `CommentDialog`, `ReassignDialog` v `web/features/processes/ProcessPage.tsx` | detail podprocesu |
| Žádost o výmaz | `ErasureRequestDialog` v `web/features/privacy/ErasureRequestDialog.tsx` | stránka kontaktu a leadu |
| Propojit záznam, Zrušit vazbu (kód důvodu z číselníku nebo text, u zamčeného či anonymizovaného záznamu jen kód nebo bez důvodu, ADR-171) | `web/features/links/RecordLinks.tsx` | stránka firmy, kontaktu a leadu |
| Zapsat hovor, schůzku, poznámku | `LogDialog` v `web/features/activities/Timeline.tsx` | panel Aktivity |
| Nový úkol | `web/features/tasks/TaskList.tsx` | panel Úkoly |
| Jazyk, Hustota zobrazení, Klávesové zkratky | `LanguageDialog`, `DensityDialog`, `ShortcutsDialog` | nabídka profilu |
| Upozornění | `NotificationBell` v `web/features/notifications/NotificationBell.tsx` | zvonek v liště |

---

## 2. Obrazovky

Společné stavy, které platí pro všechny obrazovky, pokud není u obrazovky uvedeno jinak:

| Stav | Implementace |
|---|---|
| Načítání | Kostra obsahu `Skeleton` s `role="status"` a skrytým textem Načítám (`web/components/Skeleton.tsx`). Před načtením uživatele a textů je jen prázdný prvek `boot` bez textu (`web/app/App.tsx`). |
| Prázdný | `EmptyState` s textem a nejvýš jednou akcí (`web/components/EmptyState.tsx`). |
| Chyba | `ProblemAlert` s `role="alert"` (`web/components/ProblemAlert.tsx`). 403 ukáže „Na tuto akci nemáte oprávnění.“ a detail jen držiteli `crm:settings:admin`. 404 ukáže „Záznam neexistuje nebo k němu nemáte přístup.“ 503 ukáže „Služba je dočasně nedostupná.“ Tlačítko Zkusit znovu umí komponenta jen s `onRetry`, žádná obrazovka ho ale nepředává. Ostatní chyby ukážou přeložený titulek a detail z API (ADR-110). |
| 409 | `ProblemAlert` s titulkem a detailem z API. S `listErrors` vypíše i položky `errors`, například nesplněné brány. |
| 412 | `ConflictAlert` (`web/components/ConflictAlert.tsx`) s textem „Záznam mezitím změnil někdo jiný. Načtěte ho znovu.“, tlačítkem Načíst znovu a u formulářů s rozepsanými hodnotami i tabulkou Pole, Vaše hodnota, Aktuální hodnota a tlačítkem Přepsat mými hodnotami. |
| Bez oprávnění | Položka navigace, tlačítko nebo karta bez oprávnění se nevykreslí. Přímý vstup na routu bez oprávnění skončí chybou API 403 nebo 404. |
| 401 | Token obnovuje tiše `oidc-client-ts` (`automaticSilentRenew` v `web/auth/auth.ts`). Při 401 z API se spustí přihlášení s návratem na aktuální adresu (`web/main.tsx`). Rozepsaná změna se neuchová. |

Společné chování fokusu: po přechodu na jinou obrazovku jde fokus na nadpis `h1` a titulek karty je „nadpis · CRM“. Když zmizí prvek s fokusem, fokus přejde na nadpis (`web/app/useRouteFocus.ts`).

### 2.1 Rozvržení aplikace

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ [Nabídka]* CRM  [Hledat  Ctrl+K]           [+ Nový ▾] [🔔 3] [J. Novák ▾] │
├───────────────────┬──────────────────────────────────────────────────────┤
│ [« Sbalit navig.] │ <main id="content">                                  │
│ Ke zpracování  4  │                                                      │
│ Úkoly             │   obsah routy (Outlet)                               │
│ Firmy             │                                                      │
│ Kontakty          │                                                      │
│ Leady             │                                                      │
│ Obchody           │                                                      │
│ Duplicity         │                                                      │
│ Nastavení         │                                                      │
└───────────────────┴──────────────────────────────────────────────────────┘
 * tlačítko Nabídka je vidět jen pod 1024 px

 Sbalená navigace (Ke, Úk, Fi ...):    Nabídka + Nový:        Profil:
 ┌────┬───────────────────────┐        ┌─────────────┐        ┌──────────────────────┐
 │ »  │ obsah                 │        │ Firma       │        │ Jazyk                │
 │ Ke │                       │        │ Kontakt     │        │ Hustota zobrazení    │
 │ Úk │                       │        │ Lead        │        │ Klávesové zkratky    │
 │ Fi │                       │        │ Obchod      │        │ Odhlásit             │
 └────┴───────────────────────┘        └─────────────┘        └──────────────────────┘
```

- Odkaz Přeskočit na obsah je první prvek stránky.
- Pořadí položek navigace je pevné v `AREAS`. Položka se ukáže s kterýmkoli z uvedených oprávnění.
- Počet u Ke zpracování sčítá první stránky front Moje, Moje role a Bez řešitele podle oprávnění, nad 50 ukáže „50+“. Obnovuje se jednou za minutu (`web/features/processes/useWorkCount.ts`).
- Sbalení navigace si pamatuje `localStorage` (`crm.nav.collapsed`). Sbalená položka ukazuje první dvě písmena názvu, ne ikonu.
- Pod 1024 px se navigace skryje pod tlačítko Nabídka a výběr oblasti ji zavře. Pod 640 px se lišta zalomí do dvou řádků (`web/app/Shell.module.css`).
- Tlačítko + Nový přejde do oblasti se stavem `create` a pohled otevře svůj dialog založení (`web/app/useCreateRequest.ts`). Nabízí jen typy s oprávněním k zápisu.

**Stavy:** načítání je prázdný prvek `boot`. Chyba při startu ukáže titulek chyby z API bez dalších akcí. Uživatel bez jakéhokoli oprávnění ke čtení vidí prázdnou navigaci a výchozí přesměrování na Firmy skončí chybou API.

**Zkratky:** obsluhuje je `useShortcuts` v rozvržení, viz 2.19.

**Komponenty:** `web/app/Shell.tsx`, `web/app/useRouteFocus.ts`, `web/app/useCreateRequest.ts`, `web/app/Shell.module.css`.

### 2.2 Globální hledání

```text
 Lišta: [Hledat  Ctrl+K]
              │
              ▼
┌ Globální hledání (modální dialog) ─────────────────────────────┐
│ [ Název, jméno, e-mail, telefon nebo IČO                     ] │
├────────────────────────────────────────────────────────────────┤
│ Firmy                                                          │
│   Alfa s.r.o.                          IČO 12345678            │
│   Alfa servis                          Praha                   │
│   Zobrazit všechny firmy                                       │
│ Kontakty                                                       │
│   Jana Alfová                          Alfa s.r.o.             │
│ Obchody                                                        │
│   Licence Alfa                         Alfa s.r.o.             │
└────────────────────────────────────────────────────────────────┘

 Prázdný výraz:                         Méně než 2 znaky:
┌────────────────────────────────┐     ┌────────────────────────────────┐
│ Nedávno zobrazené              │     │ Zadejte aspoň 2 znaky.         │
│   Firma 01            Firma    │     └────────────────────────────────┘
│   Licence Alfa        Obchod   │
└────────────────────────────────┘
```

- Dotaz jde na `GET /v1/search` až 250 ms po psaní a od dvou znaků. Počet výsledků na typ určuje API. Položka Zobrazit všechny načte až 50 výsledků jednoho typu.
- Skupina se ukáže jen s výsledky. Typ bez oprávnění API nevrátí.
- Nedávno zobrazené je nejvýš 20 záznamů v `sessionStorage` pod klíčem s id uživatele, odhlášení je smaže (`web/features/search/recent.ts`). Záznam se zapíše při otevření stránky firmy, kontaktu, leadu a obchodu.
- Počet výsledků se oznamuje čtečce ve skrytém `role="status"`.

**Stavy:** načítání ukáže v nabídce text Načítám. Chyba ukáže „Hledání se nepodařilo. Zkuste to znovu.“ Prázdný výsledek ukáže „Nic nenalezeno.“ 409 a 412 nenastávají, hledání nic nemění. Bez oprávnění ke čtení typu se skupina neukáže.

**Zkratky:** Ctrl+K a Cmd+K otevřou, šipky vybírají, Enter otevře záznam a zavře hledání, Esc vymaže výraz a podruhé zavře dialog.

**Komponenty:** `web/features/search/GlobalSearch.tsx`, `web/features/search/recent.ts`. Test: `apps/web/e2e/search.spec.ts`.

### 2.3 Seznam s pohledy

Šablonu sdílejí Obchody a Leady. Firmy a Kontakty mají seznam bez výběru pohledu, s polem hledání.

```text
 Obchody (seznam)
┌──────────────────────────────────────────────────────────────────────────┐
│ Obchody                                    Seznam | Tabule  [Nový obchod] │
│                                                                          │
│ Pohled                                                                   │
│ [Moje otevřené obchody ▾] [Uložit pohled] [Uložit změny do pohledu]      │
│                           [Archivovat pohled]                            │
│                                                                          │
│ Stav            Pipeline               Vlastník                          │
│ [Otevřené ▾]    [Všechny pipeline ▾]   [Já ▾]          [Sloupce]         │
├──────────────────────────────────────────────────────────────────────────┤
│ Vybrány 2 záznamy  [Změnit vlastníka] [Exportovat do CSV] [Zrušit výběr] │
├───┬─────────────────┬───────────┬──────────┬────────────┬────────┬───────┤
│ ☐ │ Název ▲        ⇔│ Firma    ⇔│ Fáze    ⇔│ Částka    ⇔│Uzavření│Vlastn.│
├───┼─────────────────┼───────────┼──────────┼────────────┼────────┼───────┤
│ ☑ │ Licence Alfa    │ Alfa s.r.o│ Nabídka  │ 125 000 Kč │ 15. 12.│ J. N. │
│ ☑ │ ⏸ Servis 26     │ Beta a.s. │ Jednání  │  40 000 Kč │ 31. 1. │ J. N. │
└───┴─────────────────┴───────────┴──────────┴────────────┴────────┴───────┘
 [Načíst další]

 Výběr pohledu:                  Sloupce seznamu:
┌───────────────────────────┐   ┌────────────────────────────────┐
│ Neuložený filtr           │   │ Sloupce seznamu                │
│ Výchozí                   │   │ ☑ Název                        │
│   Otevřené obchody        │   │ ☑ Firma            [↑] [↓]     │
│   Moje otevřené obchody   │   │ ☑ Fáze             [↑] [↓]     │
│   Vyhrané obchody         │   │ ☐ Pravděpodobnost              │
│   Všechny obchody         │   │ ☐ Forecast                     │
│ Moje pohledy              │   │ [Obnovit výchozí sloupce]      │
│   ...                     │   └────────────────────────────────┘
│ Pohledy týmu              │
│   ...                     │
└───────────────────────────┘

 Firmy a Kontakty:
┌──────────────────────────────────────────────────────────────────────────┐
│ Firmy                                                        [Nová firma] │
│ Hledat podle názvu nebo IČO                                              │
│ [                              ]                             [Sloupce]    │
├───┬───────────────────┬──────────┬──────────┬──────────────┬─────────────┤
│ ☐ │ Název             │ IČO      │ DIČ      │ Vlastník     │ Stav        │
└───┴───────────────────┴──────────┴──────────┴──────────────┴─────────────┘
```

- Filtry a řazení jsou v URL (`status`, `pipeline_id`, `owner_id`, `filter`, `sort`, `q`). Vybraný pohled se pozná podle shody filtrů bez ohledu na řazení (`web/features/views/ViewPicker.tsx`).
- Výchozí pohledy Obchodů jsou Otevřené, Moje otevřené, Vyhrané a Všechny. Leady mají Otevřené a Všechny. Filtr stavu Leadů nabízí Otevřené, Nové, Kontaktované, Kvalifikované, Diskvalifikované, Konvertované a Všechny.
- Uložit pohled jde u neuloženého filtru a u výchozího pohledu s vlastními sloupci. Uložit změny do pohledu a Archivovat pohled se ukážou autorovi soukromého pohledu a u pohledu týmu jen držiteli `crm:settings:admin`. Volbu Celý tým v dialogu vidí jen držitel `crm:settings:admin`.
- Sloupce a šířky si pamatuje `localStorage` pro uživatele a seznam (`web/components/ListColumns.tsx`). Sloupec s názvem skrýt nejde. Šířka se mění tažením okraje záhlaví.
- Řadit jde jen podle sloupců označených `sortable`: Obchody název, částka, předpokládané uzavření. Leady příjmení, firma, lhůta první reakce. Firmy název. Kontakty příjmení (`web/components/ListSort.tsx`).
- Ikona ⏸ v řádku obchodu značí pozastavení. Ikona ⚠ ve sloupci lhůty první reakce leadu značí překročenou lhůtu. Ikony 🔒 a ⚠ pro zámek výmazu a nesplněnou bránu v seznamech nejsou.
- Hromadné akce: Změnit vlastníka (po jednom záznamu s If-Match, odmítnuté se vypíšou) a Exportovat do CSV (`web/components/BulkActions.tsx`, `web/components/csv.ts`).
- Stránkování je tlačítko Načíst další, ne načítání při posunu.

**Stavy:** načítání kostra s pěti řádky. Prázdný stav Obchodů „Žádné obchody neodpovídají filtru.“ a Leadů „Žádné leady neodpovídají filtru.“ bez akce. Firmy a Kontakty mají „Zatím žádné firmy.“ s tlačítkem Nová firma, při hledání „Hledání nic nenašlo.“ Chyba seznamu `ProblemAlert` nad tabulkou. Konflikt 412 u změny vlastníka se vypíše u přeskočeného záznamu. 412 u úpravy pohledu ukáže `ProblemAlert`, ne `ConflictAlert`. Bez `crm:*:write` chybí tlačítko Nový a změna vlastníka.

**Zkratky:** N otevře dialog nového záznamu, / zaměří pole hledání jen u Firem a Kontaktů (Obchody a Leady pole hledání nemají), J a K pohyb po řádcích, Enter otevře řádek.

**Komponenty:** `web/features/deals/DealsView.tsx`, `web/features/leads/LeadsView.tsx`, `web/features/accounts/AccountsView.tsx`, `web/features/contacts/ContactsView.tsx`, `web/features/views/ViewPicker.tsx`, `web/components/ListColumns.tsx`, `web/components/ListSort.tsx`, `web/components/BulkActions.tsx`, `web/components/BulkSelect.tsx`. Test: `apps/web/e2e/deals.spec.ts` (řazení).

### 2.4 Tabule obchodů

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Obchody                                    Seznam | Tabule  [Nový obchod] │
│ Pipeline [Hlavní ▾]                                                       │
├──────────────────┬──────────────────┬──────────────────┬─────────────────┤
│ Kvalifikace      │ Nabídka ◆        │ Jednání ◆        │ ...             │
│ 2 obchody        │ 1 obchod         │ 0 obchodů        │                 │
│ · 165 000 Kč     │ · 125 000 Kč     │                  │                 │
├──────────────────┼──────────────────┼──────────────────┤                 │
│ ┌──────────────┐ │ ┌──────────────┐ │ Žádné obchody    │                 │
│ │ Licence Alfa │ │ │ ⏸ Servis 26  │ │ v této fázi.     │                 │
│ │ Alfa s.r.o.  │ │ │ Beta a.s.    │ │                  │                 │
│ │ 125 000 Kč   │ │ │ 40 000 Kč    │ │                  │                 │
│ │ 15. 12. J.N. │ │ │ 31. 1. J.N.  │ │                  │                 │
│ │ [Přesunout▾] │ │ └──────────────┘ │                  │                 │
│ └──────────────┘ │                  │                  │                 │
└──────────────────┴──────────────────┴──────────────────┴─────────────────┘
 [Načíst další]
```

- Tabule ukazuje otevřené obchody jedné pipeline. Výběr pohledu, filtr stavu a vlastníka a volba sloupců se na tabuli nezobrazují.
- ◆ v záhlaví sloupce značí fázi s branou podle konfigurace pipeline, tooltip „Vyžaduje: …“.
- Součet sloupce je po měnách bez přepočtu (ADR-77).
- Přesun jde přetažením (myš i klávesnice přes React Aria) nebo tlačítkem Přesunout s nabídkou fází (WCAG 2.5.7). Pozastavený obchod tlačítko nemá. Uzavření výhrou nebo prohrou na tabuli není, zůstává na stránce obchodu.

**Stavy:** načítání kostra. Prázdný sloupec „Žádné obchody v této fázi.“ Odmítnutý přesun (409 brány nebo jiný důvod) nechá kartu na místě a ukáže „Obchod {name} zůstal ve své fázi.“ a `ProblemAlert` se seznamem `errors`. Přetažení pozastaveného obchodu ukáže „Obchod {name} je pozastavený. Fázi lze změnit až po obnovení na stránce obchodu.“ 412 se ukáže jako `ProblemAlert`. Bez `crm:deals:write` nejde táhnout a tlačítko Přesunout chybí.

**Zkratky:** Enter na kartě otevírá odkaz, tažení klávesnicí podle React Aria. J a K na tabuli nefungují, hledají `role="grid"` jen v tabulkách.

**Komponenty:** `web/features/deals/DealsBoard.tsx`, `web/features/deals/Board.module.css`, `web/features/deals/money.ts`.

### 2.5 Stránka firmy

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Firma                                                                    │
│ Alfa s.r.o.                                                              │
│ IČO 12345678 · Spárováno s ERP · vlastník J. Novák · [Archivovaná]       │
├────────────────────────────────────────────┬─────────────────────────────┤
│ [Podrobnosti] [Související]                │ Úkoly            [Nový úkol] │
│                                            │  ☐ Zavolat do 12. 12.       │
│ Podrobnosti:                               ├─────────────────────────────┤
│  Název      Alfa s.r.o.                    │ Aktivity                    │
│  IČO        12345678                       │ [Zapsat hovor]              │
│  DIČ        CZ12345678                     │ [Zapsat schůzku]            │
│  Vlastník   J. Novák                       │ [Přidat poznámku]           │
│  [Upravit]                                 │  ☎ Hovor  dnes 10:12        │
│                                            │  ✉ Nabídka  včera · M365    │
│ Související:                               │  [Načíst další]             │
│  Kontakty                  [Nový kontakt]  │                             │
│   Jméno | E-mail | Telefon                 │                             │
│  Obchody                   [Nový obchod]   │                             │
│   Název | Částka | Stav | Uzavření         │                             │
│  Leady z konverze                          │                             │
│  Příbuzné záznamy          [Propojit záz.] │                             │
│  Přílohy                   [Nahrát soubor] │                             │
└────────────────────────────────────────────┴─────────────────────────────┘
```

- Pravý panel je vpravo od 1280 px, pod tím je pod kartami (`web/components/record.module.css`).
- Poslední otevřená karta se pamatuje v `localStorage` pro typ záznamu (`web/components/useRememberedTab.ts`).
- Úprava v Podrobnostech mění název a vlastníka (`web/features/accounts/AccountForm.tsx`). IČO a DIČ jsou jen ke čtení bez štítku zdroje. IČO se zadává jen v dialogu Nová firma s nápovědou „IČO se zadává jen teď. Po spárování s ERP ho spravuje ERP.“
- Související: kontakty (filtr `account_id`), obchody (`RelatedDeals`), leady z konverze (`converted_account_id`, ADR-124), příbuzné záznamy (ADR-79) a přílohy.
- Archivovaná firma nemá úpravu a panely jsou jen pro čtení.
- Vlastní pole (P2, ADR-199): Podrobnosti končí sekcí Další údaje (h2) s aktivními poli a archivovanými poli, která záznam nese, se značkou archivované. Formulář úpravy i dialog Nová firma končí skupinou Další údaje se vstupy podle typu ze schématu `/v1/custom-fields/schemas/account`, nový záznam má předvyplněné výchozí hodnoty. Chyby z prohlížeče i z API jsou u pole (cesta `custom.<klíč>`). Stejně stránka kontaktu, leadu a obchodu (`web/features/customFields`).
- Rozložení (P4, ADR-202): Podrobnosti i formuláře firmy, kontaktu, leadu a obchodu skládá `LayoutDetail` a `LayoutFields` (`web/features/layouts`) podle rozložení přihlášeného z `/v1/page-layouts/{entity}`: sekce s nadpisem (h2 na detailu, legend ve formuláři), pořadí polí, dvousloupcová sekce se podle šířky formuláře nebo detailu (dotaz na kontejner) skládá do jednoho sloupce. Pole, které rozložení nemá, se neukáže, vlastní pole mimo rozložení jsou v sekci Další údaje. Vestavěné rozložení (bez nastavení) vypadá jako dřív, bez nadpisů sekcí. Pole povinné na rozložení formulář nepustí prázdné, API ho nevynucuje.
- Validační pravidla (P3, ADR-200): formuláře založení a úpravy vyhodnotí aktivní pravidla z `/v1/validation-rules/{entity}` balíčkem `@crm/conditions` před odesláním a chybu ukážou u pole `error_field` textem pravidla bez dotazu na API. Po první chybě se pravidla vyhodnocují při každé změně formuláře. Chyba pravidla z API (422) se ukáže u téhož pole.
- Historie vlastních polí (P6, ADR-207): s `crm:custom_fields:history` končí Podrobnosti firmy, kontaktu, leadu a obchodu sekcí s tlačítkem Historie změn vlastních polí (h2, `aria-expanded`), které historii načte z `/v1/custom-fields/history/{entity}/{id}` až po rozbalení. Položka: kdy, kdo, úprava nebo sloučení duplicit, pole a změna „stará → nová“ přes formátovače jazyka uživatele. Hodnota pole s osobním údajem bez `crm:custom_fields:history_personal` je text „hodnota osobního údaje je skrytá“, po výmazu „hodnoty odstraněny výmazem osobních údajů“, odkaz na záznam jen „odkaz na záznam“. Stránkování po 20. Řešitel mimo rozsah dat (ADR-175) sekci nemá (`web/features/customFields/CustomFieldHistory.tsx`).

**Stavy:** načítání kostra se šesti řádky. 404 `NotFound`. Jiná chyba `ProblemAlert`. Každá sekce Souvisejících má vlastní prázdný stav, například „Firma zatím nemá kontakty.“ 412 při uložení ukáže vlastní hlášení s tlačítky Načíst znovu a Přepsat mými hodnotami bez tabulky porovnání. Bez oprávnění ke čtení se sekce Souvisejících a panely nevykreslí.

**Zkratky:** E otevře úpravu Podrobností, Ctrl+S uloží formulář.

**Komponenty:** `web/features/accounts/AccountPage.tsx`, `web/features/accounts/AccountForm.tsx`, `web/features/accounts/CreateAccountDialog.tsx`, `web/features/deals/RelatedDeals.tsx`, `web/features/links/RecordLinks.tsx`, `web/features/attachments/Attachments.tsx`, `web/features/tasks/TaskList.tsx`, `web/features/activities/Timeline.tsx`.

### 2.6 Stránka kontaktu

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Kontakt                                                                  │
│ Jana Alfová                                                              │
│ Alfa s.r.o. · jana@alfa.cz · +420 600 000 000 · vlastník J. Novák        │
│ ┌──────────────────────────────────────────────────────────────────────┐ │
│ │ 🔒 Na kontakt běží žádost o výmaz osobních údajů. Záznam nelze měnit. │ │
│ └──────────────────────────────────────────────────────────────────────┘ │
│ [Archivovat] [Požádat o výmaz údajů]                                     │
├────────────────────────────────────────────┬─────────────────────────────┤
│ [Podrobnosti] [Přílohy]                    │ Aktivity                    │
│                                            │ [Zapsat hovor] ...          │
│  Jméno, Příjmení, E-mail, Telefon,         │  ✉ Nabídka  včera · M365    │
│  Firma, Zdroj, Vlastník                    │    úryvek e-mailu           │
│  [Upravit]                                 │                             │
│                                            │                             │
│  Obchody                                   │                             │
│   Název | Částka | Stav | Uzavření         │                             │
│  Příbuzné záznamy          [Propojit záz.] │                             │
└────────────────────────────────────────────┴─────────────────────────────┘
```

- Firma v souhrnu je `account_name` z kontaktu (ADR-120).
- Obchody jsou ty, kde je kontakt hlavním kontaktem (`contact_id`, ADR-120). Jsou v kartě Podrobnosti, karta Související na kontaktu není.
- Zámek výmazu: pruh 🔒 a skryté akce Archivovat, Požádat o výmaz a Upravit. Anonymizovaný kontakt ukáže Anonymizováno místo příjmení.
- Archivace má potvrzovací dialog s tlačítkem Archivovat (`web/components/ConfirmDialog.tsx`).
- Panel Úkoly na kontaktu není, jen Aktivity. Plné tělo e-mailu se z Průběhu otevřít nedá.

**Stavy:** načítání kostra. 404 `NotFound`. 412 při úpravě `ConflictAlert` s porovnáním polí, 412 při archivaci `ConflictAlert` jen s Načíst znovu. Prázdný seznam obchodů „Kontakt není hlavním kontaktem žádného obchodu.“ Bez `crm:contacts:write` chybí Archivovat a Upravit, bez `crm:privacy:request` chybí Požádat o výmaz.

**Zkratky:** E úprava, Ctrl+S uložení.

**Komponenty:** `web/features/contacts/ContactPage.tsx`, `web/features/contacts/ContactForm.tsx`, `web/features/privacy/ErasureRequestDialog.tsx`, `web/features/deals/RelatedDeals.tsx`, `web/features/links/RecordLinks.tsx`.

### 2.7 Stránka leadu a průvodce konverzí

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Lead                                                                     │
│ Jan Nový                                                                 │
│ Nová Šťastná s.r.o. · jan@novy.cz · +420 ... · Zdroj Web · vlastník J.N. │
│ ┌ Našli jsme 1 možnou duplicitu: Jan Nový, Nová Šťastná ─────────────┐  │
│ └────────────────────────────────────────────────────────────────────┘  │
│ ⚠ Lhůta první reakce uplynula 9. 12. 14:00.                             │
├──────────────────────────────────────────────────────────────────────────┤
│ ● Nový ▸ ○ Kontaktovaný ▸ ○ Kvalifikovaný ▸ ○ Konvertovaný                │
├──────────────────────────────────────────────────────────────────────────┤
│ [Označit jako kontaktovaný] [Kvalifikovat] [Spustit podproces]           │
│ [Diskvalifikovat] [Požádat o výmaz údajů]                                │
├────────────────────────────────────────────┬─────────────────────────────┤
│ [Podrobnosti] [Přílohy]                    │ Podprocesy                  │
│  Jméno, Příjmení, Firma, E-mail, Telefon,  │  Typ | Fáze | Stav          │
│  Zdroj, Lhůta první reakce, Vlastník       ├─────────────────────────────┤
│  [Upravit]                                 │ Úkoly            [Nový úkol] │
│                                            ├─────────────────────────────┤
│                                            │ Aktivity                    │
└────────────────────────────────────────────┴─────────────────────────────┘

 Konverze (modální dialog, Krok 1 ze 3 ... Krok 3 ze 3):
┌ Konvertovat lead ──────────────────────────────────────────┐
│ Krok 3 ze 3                                                │
│ ☑ Založit obchod                                           │
│   Název [               ]   Pipeline [Hlavní ▾]            │
│   Částka [        ]         Měna [CZK ▾]                   │
│ Podprocesy leadu                                           │
│   Předprodej: přenese se na obchod                         │
│ [Zpět]                                       [Konvertovat] │
└────────────────────────────────────────────────────────────┘
 Krok 1: ( ) Nová firma {název}  ( ) Existující firma [hledat]
 Krok 2: ( ) Nový kontakt        ( ) Existující kontakt [hledat]
```

- Pruh stavů má kroky Nový, Kontaktovaný, Kvalifikovaný a Konvertovaný a je jen informativní. Diskvalifikovaný stav je štítek v souhrnu, ne krok pruhu (`web/features/leads/status.ts`).
- Akce podle stavu: nový má Označit jako kontaktovaný, Kvalifikovat a Diskvalifikovat. Kontaktovaný má Kvalifikovat a Diskvalifikovat. Kvalifikovaný má Konvertovat a Diskvalifikovat. Diskvalifikovaný má Znovu otevřít jen s `crm:leads:reopen`. Kvalifikovat bez vlastníka je neaktivní s nápovědou.
- Konvertovaný lead ukáže odkazy na vzniklou firmu, kontakt a obchod.
- Upozornění na duplicity se ukáže jen hned po založení leadu z odpovědi API (stav routy `duplicateIds`).
- Diskvalifikace má povinný důvod z číselníku `lead_disqualification` (`web/features/leads/DisqualifyDialog.tsx`).
- Měna obchodu z konverze nabízí měny politiky `allowed_currencies`, výchozí je měna výchozího subjektu (ADR-181).
- Krok 3 konverze ukáže u každého podprocesu, zda se přenese, zůstane, zruší nebo konverzi zablokuje, podle politiky (ADR-66, ADR-73).

**Stavy:** načítání kostra. 404 `NotFound`. 409 a jiné chyby změny stavu `ProblemAlert`. 412 `ConflictAlert`. Zámek výmazu pruh 🔒 „Na lead běží žádost o výmaz osobních údajů. Záznam nelze měnit.“ a žádné akce. Sloučený nebo anonymizovaný lead je také jen pro čtení.

**Zkratky:** E úprava, Ctrl+S uložení, v průvodci Esc zavře.

**Komponenty:** `web/features/leads/LeadPage.tsx`, `web/features/leads/LeadForm.tsx`, `web/features/leads/ConvertDialog.tsx`, `web/features/leads/DisqualifyDialog.tsx`, `web/features/leads/CreateLeadDialog.tsx`, `web/features/processes/ProcessList.tsx`. Test: `apps/web/e2e/leads.spec.ts`.

### 2.8 Stránka obchodu s pruhem fází a branami

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Obchod                                                                   │
│ Licence Alfa                                                             │
│ Alfa s.r.o. · 125 000 Kč · uzavření 15. 12. · vlastník J. Novák [Otevř.] │
│ [Spustit podproces] [Pozastavit] [Změnit pipeline]                       │
├──────────────────────────────────────────────────────────────────────────┤
│ Pozastaveno do 31. 1. Fázi lze změnit až po obnovení.   (jen pozastavený)│
│ ✓ Kvalifikace ▸ ● Nabídka ▸ [○ Jednání 🔒] ▸ ○ Smlouva ◆ ▸ ○ Uzavření     │
│ Do vybrané fáze teď obchod nepustí brány:                                │
│  · schválení slevy chybí  otevřít podproces                              │
│ [Přesunout do fáze Jednání]                                              │
├────────────────────────────────────────────┬─────────────────────────────┤
│ [Podrobnosti] [Historie] [Přílohy]         │ Podprocesy                  │
│                                            │  Předprodej | Hotovo | Dok. │
│  Název, Firma, Pipeline, Fáze, Částka,     │  Schválení  | úr. 1  | Běží │
│  Částka před slevou, Sleva,                ├─────────────────────────────┤
│  Pravděpodobnost, Forecast, Uzavření,      │ Úkoly            [Nový úkol] │
│  Vlastník                                  ├─────────────────────────────┤
│  [Upravit]                                 │ Aktivity                    │
│                                            │ [Zapsat hovor] ...          │
│ Historie: Kdy | Změna | Fáze | Kdo         │                             │
└────────────────────────────────────────────┴─────────────────────────────┘

 Uzavřít obchod:                         Znovu otevřít:
┌───────────────────────────────────┐   ┌────────────────────────────────────┐
│ Výsledek ( ) Výhra ( ) Prohra     │   │ Znovu otevřít obchod               │
│ Datum uzavření [        ]         │   │ text s fází a názvem obchodu       │
│ výhra: skutečná částka = částka   │   │ Důvod [                          ] │
│ prohra: Důvod prohry [ ▾ ]        │   │ [Zrušit]           [Znovu otevřít] │
│         Poznámka [            ]   │   └────────────────────────────────────┘
│ [Zrušit]   [Uzavřít jako výhru]   │
└───────────────────────────────────┘
```

- Pruh fází ukazuje otevřené fáze pipeline v pořadí a uzavření jako jeden krok Uzavření na konci (ADR-113). U uzavřeného obchodu je poslední krok Vyhráno nebo Prohráno.
- Výběr fáze jen označí cíl. Přechod spustí tlačítko pod pruhem: Přesunout do fáze, Uzavřít obchod, Změnit výsledek nebo Znovu otevřít do fáze. Bez práva na znovuotevření se u uzavřeného obchodu ukáže „Uzavřený obchod nemůžete znovu otevřít.“
- Stav bran se čte z `GET /v1/deals/{id}/gates` (ADR-119). 🔒 má fáze s nesplněnou branou a tooltip „Chybí: …“. Bez přístupu k bránám se ukáže ◆ u fází s branou podle konfigurace a tooltip „Vyžaduje: …“.
- Seznam nesplněných bran vybrané fáze má odkaz otevřít podproces, pokud brána podproces má.
- Rychlé akce v souhrnu jsou jen u otevřeného obchodu: Spustit podproces (`crm:processes:write`), Pozastavit nebo Prodloužit pozastavení a Obnovit (`crm:deals:write`), Změnit pipeline (jen nepozastavený obchod).
- Obchod s `access` resolver (řešitel nebo člen fronty mimo rozsah dat, ADR-175) ukáže jen souhrn, text „Záznam vidíte jen jako řešitel podprocesu…“, neaktivní pruh fází bez stavu bran a Podrobnosti. Firma je jen názvem bez odkazu, nejsou záložky, rychlé akce, úprava ani boční panel. Stav bran, historie, podprocesy ani přílohy se nenačítají. Stejně se chová stránka leadu.
- Částka je zamčená, když obchod má položky nebo je uzavřený (`web/features/deals/DealForm.tsx`). Karta Položky a tabulka položek v UI nejsou.

**Stavy:** načítání kostra. 404 `NotFound`, u obchodu dřív načteného s `access` resolver „Přístup skončil“ (`AccessEnded`). Chybějící pipeline obchodu ukáže obecnou chybu. 409 při přechodu `ProblemAlert` se seznamem `errors` z odpovědi. 412 při přechodu, pozastavení, změně pipeline a úpravě `ConflictAlert`, u úpravy s porovnáním polí. Prázdná historie „Obchod zatím nemá historii.“ Pozastavený obchod má pruh neaktivní. Bez `crm:deals:write` je pruh neaktivní a chybí úpravy a rychlé akce.

**Zkratky:** E úprava (v kartě Podrobnosti), Ctrl+S uložení, Esc zavře dialog. Pruh fází se ovládá Tab a Enter nebo mezerníkem.

**Komponenty:** `web/features/deals/DealPage.tsx`, `web/features/deals/StageBar.tsx`, `web/features/deals/stages.ts`, `web/features/deals/StageDialogs.tsx`, `web/features/deals/HoldDialog.tsx`, `web/features/deals/PipelineChangeDialog.tsx`, `web/features/deals/DealForm.tsx`, `web/components/steps.module.css`. Test: `apps/web/e2e/deals.spec.ts`.

### 2.9 Úkoly

```text
┌──────────────────────────────────────────────────────────────┐
│ Úkoly                                                        │
│ Otevřené úkoly                                               │
│  ☐ Zavolat zpět        12. 12. 10:00   Obchod                │
│  ☐ Poslat nabídku      po termínu      Firma                 │
│  [Načíst další]                                              │
└──────────────────────────────────────────────────────────────┘
```

- Otevřené úkoly přidělené uživateli s odkazem na záznam. Zaškrtnutí úkol splní s If-Match.
- Stejný seznam je panel Úkoly na stránce firmy, leadu a obchodu s tlačítkem Nový úkol.

**Stavy:** kostra, „Žádné otevřené úkoly.“, chyba `ProblemAlert`. Anonymizovaný úkol ukáže Anonymizováno.

**Zkratky:** žádné vlastní.

**Komponenty:** `web/features/tasks/TasksView.tsx`, `web/features/tasks/TaskList.tsx`. Test: `apps/web/e2e/tasks.spec.ts`.

### 2.10 Ke zpracování

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Ke zpracování                                                        │
│ [Moje] [Moje role] [Bez řešitele]                                    │
├─────────────────┬────────────────┬──────────────────┬────────────────┤
│ Typ             │ Záznam         │ Fáze nebo úroveň │ Lhůta          │
├─────────────────┼────────────────┼──────────────────┼────────────────┤
│ Schválení slevy │ Licence Alfa   │ úroveň 1         │ zbývají 4 hod. │
│ Právní kontrola │ Servis 26      │ Posouzení        │ ⚠ po lhůtě     │
│ Předprodej      │ Anonymizováno  │ Analýza          │ zbývají 2 dny  │
└─────────────────┴────────────────┴──────────────────┴────────────────┘
 [Načíst další]
```

- Fronta je parametr `queue` u `GET /v1/processes` (ADR-115) a v URL. Záložka Moje role je jen s `crm:processes:write`, Bez řešitele jen s `crm:processes:manage`.
- Řádek otevře detail podprocesu.

**Stavy:** kostra se čtyřmi řádky. Prázdný stav podle fronty, například „Nemáte žádné přidělené úkoly.“ nebo „Všechny podprocesy mají řešitele.“ Chyba `ProblemAlert`. 409 a 412 nenastávají.

**Zkratky:** G potom Z sem přejde. J, K a Enter v tabulce.

**Komponenty:** `web/features/processes/WorkQueue.tsx`, `web/features/processes/due.ts`, `web/features/processes/useWorkCount.ts`.

### 2.11 Detail podprocesu a schválení slevy

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Podproces                                                                │
│ Schválení slevy                                                          │
│ Licence Alfa · [Běží] · řeší P. Svoboda · lhůta 12. 12. 16:00            │
│ Otevření podprocesu a jeho záznamu mimo váš rozsah dat se zapisuje do    │
│ auditu.                                                                  │
├──────────────────────────────────────────────────────────────────────────┤
│ ✓ Žádost ▸ ● Schvalování ▸ ○ Hotovo                                      │
├──────────────────────────────────────────────────────────────────────────┤
│ Úrovně schválení                                                         │
│  částka 112 500 Kč · před slevou 125 000 Kč · sleva 10 %                 │
│  úroveň 1 · přiděleno · P. Svoboda                                       │
│  úroveň 2 · čeká na nižší úroveň · fronta role Manažer                   │
├──────────────────────────────────────────────────────────────────────────┤
│ [  Schválit  ] [  Zamítnout  ]  [Zrušit podproces] [Přeřadit]            │
├──────────────────────────────────────────────────────────────────────────┤
│ Historie                                                                 │
│  Kdy | Změna | Podrobnosti | Kdo                                         │
└──────────────────────────────────────────────────────────────────────────┘

 Předprodej a právní kontrola (bez úrovní):
 [Posunout do fáze {další}] [Zamítnout]* [Zrušit podproces] [Přeřadit]
 * jen ve fázi s can_reject
```

- Schválit a Zamítnout jsou zvětšená tlačítka a vidí je jen schvalovatel aktuální úrovně (`approver_id` je přihlášený uživatel). Vlastník obchodu ani žadatel je tedy nevidí, pokud nejsou schvalovatelem.
- Schválení má dialog s nepovinným komentářem, zamítnutí s povinným. Text pod polem připomíná, že komentář nemá nést osobní údaje.
- Posunout dál a Zamítnout vidí řešitel (přidělený uživatel nebo člen role fronty). Zrušit vidí řešitel nebo držitel `crm:processes:manage` a vyžaduje důvod. Přeřadit vidí jen držitel `crm:processes:manage`. Dialog přeřazení nenabízí vlastníka rodiče podle `parent_owner_id` (ADR-97) a u schválení slevy ani žadatele a schvalovatele jiných úrovní (ADR-86). U předprodeje a právní kontroly nabízí jen držitele `crm:processes:write` s rolí fronty aktuální fáze, jinak s rolí z `resolver_roles` verze definice, stejně jako výběr řešitele v dialogu Spustit podproces pro první fázi (ADR-175). Hierarchii kontroluje API a odmítnutí ukáže u pole.
- Úrovně neukazují, kterou podmínkou úroveň vznikla, a to pro nikoho.
- Právní kontrola s posuzovanou verzí (`subject_attachment_id`) má pod pruhem fází část Posuzovaná smlouva s názvem souboru, verzí a tlačítkem Stáhnout. Řešitel a člen fronty ji stáhnou i mimo rozsah dat, protože seznam příloh obchodu výjimku nemá (ADR-99). Po skončení přidělení API vrátí 404 a část zmizí (ADR-174). Zobrazí se jen s `crm:attachments:read`.
- Fronta role se v souhrnu ukazuje českým názvem role (fronta role Právník), ne kódem role.
- Upozornění na audit je vidět vždy, ne jen u záznamu mimo rozsah dat.

**Stavy:** kostra. 404 `NotFound`. Krok, po kterém odpověď nese `access` none, nahradí detail oznámením „Váš krok je uložený. Podproces už neřešíte…“ s odkazem Zpět na Ke zpracování, podproces ani historie se znovu nenačítají. 404 při akci nebo novém načtení podprocesu viděného přes výjimku ukáže „Přístup skončil“ (ADR-175). 409 a jiné chyby akcí `ProblemAlert` se seznamem `errors`, chyby polí u komentáře a řešitele. 412 `ConflictAlert`. Ukončený podproces nemá akce ani řešitele v souhrnu. Bez `crm:processes:write` žádné akce.

**Zkratky:** Esc zavře dialog.

**Komponenty:** `web/features/processes/ProcessPage.tsx` (funkce `ProcessDetail`, `SubjectAttachment`, `ApprovalLevels`, `History`, `CommentDialog`, `ReassignDialog`), `web/features/processes/Process.module.css`.

### 2.12 Právní kontrola a podpis

```text
 Spuštění na obchodu (dialog Spustit podproces):
┌ Spustit podproces ──────────────────────────────────────────┐
│ Typ [Právní kontrola ▾]                                     │
│ Verze smlouvy k posouzení [smlouva.pdf · verze 2 ▾]         │
│ Řešitel [Podle pravidla definice ▾]                         │
│ [Zrušit]                                         [Spustit]  │
└─────────────────────────────────────────────────────────────┘
 Bez přílohy: „Obchod nemá žádnou přílohu. Smlouvu nahrajte na kartě Přílohy.“

 Detail podprocesu ve fázi podpisu:
┌──────────────────────────────────────────────────────────────┐
│ Právní kontrola · Licence Alfa · [Běží] · řeší ...           │
│ ✓ Posouzení ▸ ● Podpis ▸ ○ Hotovo                            │
│ Fáze čeká na podpis smlouvy. Posune ji dokončená obálka.     │
│ [Zrušit podproces] [Přeřadit]                                │
│ Historie: ... Odeslání k podpisu · Stav podpisu ...          │
└──────────────────────────────────────────────────────────────┘
```

- Právní kontrolu jde spustit jen na obchodu a jen s vybranou verzí přílohy (`attachment_id`).
- Detail právní kontroly nemá náhled posuzované smlouvy, stav obálky, tlačítko Odeslat k podpisu ani Nahrát novou verzi. Fáze s dokončením podpisem ukáže jen text o čekání na obálku. Historie umí zobrazit události odeslání k podpisu, stavu podpisu a nové verze smlouvy.
- Podepsaná smlouva se v Přílohách označí štítkem podepsáno (zdroj docusign).

**Stavy:** jako 2.11. Aktualizace stavu obálky bez obnovení stránky v kódu není, detail se obnoví jen po vlastní akci nebo novém načtení.

**Zkratky:** jako 2.11.

**Komponenty:** `web/features/processes/StartProcessDialog.tsx`, `web/features/processes/ProcessPage.tsx`, `web/features/attachments/Attachments.tsx`.

### 2.13 Přílohy

```text
┌ Přílohy ────────────────────────────────────────────── [Nahrát soubor] ┐
│ Název                 │ Verze    │ Velikost │ Nahráno      │ Akce       │
├───────────────────────┼──────────┼──────────┼──────────────┼────────────┤
│ smlouva.pdf podepsáno │ verze 3  │ 1,2 MB   │ 9. 12. J. N. │ [Stáhnout] │
│                       │          │          │              │ [Nová verze│
│                       │          │          │              │ [Archivovat│
└───────────────────────┴──────────┴──────────┴──────────────┴────────────┘
```

- Ukazuje nejnovější verzi každého dokumentu. Nová verze vzniká nahráním k existujícímu dokumentu. Mazání není, jen archivace s potvrzovacím dialogem.
- Nahrání jde ve třech krocích přes předpodepsanou URL (`web/features/attachments/upload.ts`, ADR-106). Limit 100 MB hlídá prohlížeč.
- Stažení otevře okno hned při kliknutí a přesměruje ho na krátkodobou URL.
- Je kartou na stránce kontaktu, leadu a obchodu a sekcí v Souvisejících na stránce firmy.
- Přílohy aktivit (`web/features/activities/ActivityAttachments.tsx`): v panelu Aktivity je u aktivity s `attachment_count` větším než 0 seznam souborů s velikostí, kliknutí soubor stáhne. Seznam se načte jen u aktivit, které přílohy mají. Aktivity z CRM mají Přiložit soubor, když je záznam zapisovatelný a uživatel má `crm:attachments:write`. Dlouhé názvy se zalamují, na 320 px se vše vejde.
- Zápis hovoru, schůzky a poznámky má Přidat soubor pro jeden nebo více souborů do 100 MB s možností soubor odebrat. Soubory se nahrají až po založení aktivity jako přílohy s `parent_type` activity. Když nahrání selže, aktivita zůstane uložená, pole se zamknou a dialog nabídne Nahrát znovu ke stejné aktivitě.
- Hlasová poznámka (ADR-169, `web/features/activities/VoiceRecorder.tsx`): jen v dialogu Poznámka. Nahrát hlasovou poznámku zapne mikrofon, během nahrávání je vidět tečka, Nahrávám a čas `0:12 / 5:00` (`role="timer"`) a fokus přejde na Zastavit nahrávání. Po zastavení je náhled v prvku audio a volby Přidat k poznámce a Zahodit nahrávku. Přidaná nahrávka je v seznamu souborů jako `Hlasová poznámka <datum>.webm` (Safari `.m4a`) a nahraje se s poznámkou. Dokud je nahrávka rozpracovaná, Uložit je zakázané s nápovědou. Nejdelší délka je politika `voice_note_max_seconds`, po ní se nahrávání samo zastaví. Zamítnutý mikrofon, chybějící zařízení a selhání hlásí `role="alert"`, prohlížeč bez MediaRecorder dostane jen poznámku, že nahrávat neumí. Změny kroku oznamuje skrytý `role="status"`.
- Zvuková příloha (mime `audio/`) má u aktivity tlačítko Přehrát. Teprve stisk vydá URL ke stažení s auditem a ukáže přehrávač. Po vypršení URL přehrávač nabídne Přehrát znovu, formát, který prohlížeč nepřehraje, nabídne jen stažení.
- Odmítnutí úložištěm (předpodepsané PUT) má vlastní text podle stavu (`attachments.storage_failed`, síťová chyba, 413, ostatní), chyby API (409 zámek, 412, 422 neshoda obsahu, 429, 503) ukáže `ProblemAlert`. Stav nahrávání oznamuje skrytý `role="status"`.

**Stavy:** kostra, „Zatím žádné přílohy.“, „příliš velký soubor“ jako `role="alert"`, chyba `ProblemAlert`. 412 při archivaci hlásí potvrzovací dialog. Bez `crm:attachments:read` karta chybí, záznam v zámku výmazu, anonymizovaný nebo sloučený kontakt nemá nahrání ani archivaci. Obchod a firmu API pro přílohy nezamyká.

**Zkratky:** žádné vlastní.

**Komponenty:** `web/features/attachments/Attachments.tsx`, `web/features/attachments/shared.tsx`, `web/features/attachments/upload.ts`, `web/features/activities/ActivityAttachments.tsx`, `web/features/activities/VoiceRecorder.tsx`.

### 2.14 Deduplikace

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Duplicity                                                                │
│ Přijetí shody záznamy sloučí. Odkazy sloučeného záznamu přejdou na       │
│ přeživší.                                                                │
├──────────────────────────────────────────────────────────────────────────┤
│ Možná duplicita kontaktu, shoda 92 %                                     │
│ ┌ Existující záznam ───────────┐ ┌ Nový záznam / Příchozí údaje ───────┐ │
│ │ Jana Alfová                  │ │ Jana Alfova                         │ │
│ │                              │ │ E-mail  jana@alfa.cz                │ │
│ └──────────────────────────────┘ └─────────────────────────────────────┘ │
│ Který záznam zůstane ( ) Existující záznam ( ) Nový záznam               │
│ [Sloučit] [Není to duplicita]                                            │
└──────────────────────────────────────────────────────────────────────────┘
```

- Fronta ukazuje nejvýš 50 otevřených shod bez stránkování. Text úvodu a tlačítka se řídí politikou `dedupe_accept_action` (Sloučit, nebo Propojit).
- Volba přeživšího je jen při sloučení dvou existujících záznamů.
- Vlastní pole (P6, ADR-205): při sloučení dvou existujících záznamů karta ukáže sekci Vlastní pole s poli, která mají hodnotu aspoň u jednoho záznamu. Pole s hodnotou jen u jednoho záznamu převezme přeživší („převezme se: …“), u pole s hodnotou u obou je skupina přepínačů Hodnota pole …, výchozí hodnota přeživšího. Hodnota pole s osobním údajem a odkaz na záznam se ukážou jen jako vyplněno. Volba jde do `custom_fields` rozhodnutí jako survivor nebo merged podle zvoleného přeživšího (`customChoices`). Na úzké obrazovce jsou záznamy pod sebou.

**Stavy:** kostra, „Fronta je prázdná. Žádné shody nečekají na rozhodnutí.“, chyba `ProblemAlert`. 409 a 412 u rozhodnutí ukáže `ProblemAlert` se seznamem `errors` v kartě shody. Bez `crm:dedupe:decide` chybí položka navigace a API odmítne.

**Zkratky:** žádné vlastní.

**Komponenty:** `web/features/dedupe/DuplicatesPage.tsx`, `web/features/dedupe/Duplicates.module.css`. Vazby bez sloučení: `web/features/links/RecordLinks.tsx`.

### 2.15 Upozornění

```text
 Lišta: ... [🔔 3] ...
              │
              ▼
┌ Upozornění ─────────────────── [Označit vše jako přečtené] ┐
│ Čeká na vás schválení slevy, úroveň 1                      │
│ 10. 12. 9:41 · nové                                        │
│ Lhůta podprocesu Právní kontrola vypršela                  │
│ 9. 12. 17:00                                               │
│ Žádost o změnu citlivých oprávnění role Manažer čeká ...   │
│ Uživatel Petr Svoboda získal citlivé oprávnění, ověřte ... │
└────────────────────────────────────────────────────────────┘
```

- Načítá posledních 20 upozornění a počet nepřečtených jednou za minutu (ADR-122). Odznak ukáže nejvýš 99+.
- Kliknutí označí upozornění jako přečtené, zavře panel a přejde na záznam. Text skládá UI z kódu upozornění.
- Nový držitel citlivého oprávnění (ADR-165): upozornění nese jen id uživatele. Jméno doplní UI ze seznamu uživatelů, jen když čtenář má `crm:users:read`, jinak text bez jména. Odkaz otevře Audit s filtrem typu `user`, id uživatele a akce `user.sensitive_access_changed`. Audit přebírá tyto filtry z adresy stránky.

**Stavy:** „Žádná upozornění.“, chyba `ProblemAlert` v panelu. Načítání nemá vlastní stav, do načtení panel ukazuje text Žádná upozornění.

**Zkratky:** žádné vlastní, panel zavře Esc.

**Komponenty:** `web/features/notifications/NotificationBell.tsx`, `web/features/notifications/Notifications.module.css`.

### 2.16 Nastavení a jeho sekce

Rozvržení nastavení:

```text
┌──────────────────────┬───────────────────────────────────────────────────┐
│ Nastavení  (h1)      │ Název sekce  (h2)                                 │
│  Politiky            │                                                   │
│  Soukromí            │ obsah sekce                                       │
│  Číselníky           │                                                   │
│  Vlastní pole        │                                                   │
│  Pipeline            │                                                   │
│  Pravidla slev       │                                                   │
│  Definice podprocesů │                                                   │
│  Role a oprávnění    │                                                   │
│  Moduly a funkce     │                                                   │
│  Organizace          │                                                   │
│  Pracovní kalendáře  │                                                   │
│  Import dat          │                                                   │
│  Náhled e-mailů      │                                                   │
│  Audit               │                                                   │
│  Jazyky              │                                                   │
│  Kurzy měn           │                                                   │
└──────────────────────┴───────────────────────────────────────────────────┘
```

Sekce jsou plochý seznam v pořadí z `SECTIONS`. Sekce může nést modul a skrýt se při jeho vypnutí. Import dat patří modulu `import` a při jeho vypnutí zmizí, ostatní sekce patří nevypnutelným modulům, proto se neskrývají. Pod 1024 px je navigace nastavení nad obsahem (`web/features/settings/Settings.module.css`). Údaj Naposledy změnil ukazuje sloupec změněno nebo věta „Naposledy změnil {name} {date}“ (`web/features/settings/ChangedCell.tsx`, ADR-123).

**Politiky** (`PoliciesPage.tsx`)

```text
 Politiky                                                     [Upravit]
 Naposledy změnil J. Novák 9. 12. 10:00
 ┌──────────────────────────────────┬──────────────────┬───────────────┐
 │ Název politiky (h3)              │ aktuální hodnota │ výchozí ...   │
 │ popis                            │ (při úpravě      │               │
 │ [Čte se v okamžiku akce]         │  ovládací prvek) │               │
 └──────────────────────────────────┴──────────────────┴───────────────┘
 při úpravě: Důvod změny [               ]  [Zrušit] [Uložit]
```

Štítek říká, zda se hodnota čte aktuálně, nebo ze snapshotu podprocesu (ADR-74). Uloží se jen změněné politiky s If-Match. 412 `ConflictAlert`. Měny obchodů (`allowed_currencies`) jsou skupina zaškrtávacích polí s kódem a názvem měny: měny politiky v jejím pořadí, CZK a měny posledního kurzovního lístku. Zaškrtnutá měna se přidá na konec, prázdný výběr formulář odmítne a měnu mimo lístek odmítne API s 422 u pole (ADR-181).

**Soukromí** viz 2.17.

**Vlastní pole** (`CustomFieldsPage.tsx`, ADR-197, ADR-199)

```text
 Vlastní pole
 Pole, která si firma přidá ... (nápověda)
 [Firmy] [Kontakty] [Leady] [Obchody]                       [Přidat pole]
 ┌──────────┬────────┬──────────┬──────────────────┬─────────┬────────┬──────────────────────┐
 │ Popisek  │ Klíč   │ Typ      │ Vlastnosti       │ Stav    │ Změnil │ Akce                 │
 │ Obor     │ obor   │ Číselník │ —                │ Aktivní │ ...    │ [Upravit][Archivovat]│
 └──────────┴────────┴──────────┴──────────────────┴─────────┴────────┴──────────────────────┘
```

- Dialog Nové pole a Upravit pole: klíč (jen při založení, pak jen ke čtení), typ (při úpravě jen převod textu na dlouhý text), popisek a popisek v každém dalším zapnutém jazyce, nápověda, odkaz na (jen u typu odkaz na záznam, po založení se nemění), nejvíc znaků, desetinná místa, volby číselníku s kódem, popiskem, překlady a aktivitou (uložená volba se nemaže, jen deaktivuje), výchozí hodnota stejným vstupem jako ve formuláři záznamu, povinnost a příznak osobního údaje (jen zapnout). Pravidla editoru jsou v `customFieldRules.ts` se stejnými cestami chyb jako API.
- Archivace a obnovení přes potvrzení s popisem důsledku, změna nese If-Match a konflikt 412 nabídne načíst znovu.
- Karty entit se na úzké obrazovce zalamují, tabulka se posouvá ve vlastním kontejneru.

**Validační pravidla** (`ValidationRulesPage.tsx`, ADR-200, ADR-201)

```text
 Validační pravidla
 Pravidlo popisuje chybu ... (nápověda)
 [Firmy] [Kontakty] [Leady] [Obchody]                         [Přidat pravidlo]
 Název | Kdy se kontroluje | Stav | Změnil | Akce [Upravit] [Zapnout/Vypnout]

 Dialog:
 Název [            ]  Popis pro správce [            ]
 Kdy se kontroluje ☑ Založení ☑ Úprava ☐ Změna stavu nebo fáze (jen leady a obchody)
 ┌ Chyba nastane, když ──────────────────────────────────────────┐
 │ Skupina platí, když platí [všechny podmínky ▾]  ☐ Opak skupiny  │
 │ 1. Pole [Částka ▾] Porovnání [je větší než ▾] Hodnota [1 000 000] Měna [CZK ▾] ☐ Porovnat s hodnotou před změnou [Odebrat] │
 │ 2. Pole [Očekávané uzavření ▾] Porovnání [je prázdné ▾]                │
 │ [Přidat podmínku] [Přidat skupinu]                                    │
 └───────────────────────────────────────────────────────────────┘
 Chybu ukázat u pole [▾]  Text chyby [   ]  Text chyby (en) [   ]  ☑ Pravidlo je aktivní
 [Zrušit] [Uložit]
```

- Editor je strom skupin a řádků (`ruleEditorModel.ts`), statická kontrola v prohlížeči i v API dává chyby se stejnou cestou (`condition.all.0.value`) a textem.
- Výběr záznamu (P5, ADR-209): u pole s odkazem se známým druhem (`RecordField.ref`) nabídne všechna porovnání. Firmu, kontakt, lead a obchod vybírá hledáním v rozsahu dat (`RecordPicker` a `RecordMultiPicker` s popisky z `/v1/custom-fields/ref-labels`), fázi, pipeline a právní subjekt ze seznamu, uživatele ze seznamu aktivních. Pravidlo ukládá jen id. Uložené id mimo rozsah, po výmazu nebo zaniklé ukáže jako Nedostupný záznam s možností nahradit ho.
- Hodnota podle typu: text, výběr hodnot výčtu a uživatele (u je jedna z zaškrtávací pole), ano a ne, číslo a částka podle jazyka, datum pevné nebo počet dní od dneška, datum a čas v pásmu uživatele.
- Zapnutí a vypnutí přes potvrzení, změna nese If-Match. Úprava skryje chyby posledního uložení.

**Rozložení stránek** (`PageLayoutsPage.tsx`, ADR-202)

```text
 Rozložení stránek
 [Firmy] [Kontakty] [Leady] [Obchody]                          [Přidat rozložení]
 Název | Role | Priorita | Stav | Změnil | Akce [Upravit] [Archivovat]

 Dialog:
 Název [      ]  ☐ Výchozí rozložení  Role ☐ Správce ☑ Obchodník ...  Priorita [0]
 ┌ Hlavní údaje ───────────────────────────────────────────────────┐
 │ Název sekce [Hlavní údaje] Šířka [2 sloupce ▾]                     │
 │ [⋮⋮] Název (vždy ve formuláři)          [Nahoru][Dolů][Do další sekce] │
 │ [⋮⋮] IČO  ☐ povinné ve formuláři        [Nahoru][Dolů][Odebrat]        │
 │ [Sekce nahoru][Sekce dolů][Odebrat sekci]                                │
 └──────────────────────────────────────────────────────────────────┘
 [Přidat sekci]   Pole mimo rozložení [▾] [Přidat do poslední sekce]
 Náhled: sekce s popisky polí v jednom nebo dvou sloupcích
 [Zrušit] [Uložit]
```

- Pole v sekci jsou `GridList` s přetažením myší (úchyt ⋮⋮) a tlačítky Nahoru, Dolů a do sousední sekce pro klávesnici a odečítač obrazovky (WCAG 2.5.7), přesun ohlásí oblast `role="status"`. Pole povinná pro API nejde odebrat a nemají volbu povinnosti.
- Pravidla editoru jsou v `layoutEditorModel.ts` se stejnými cestami chyb jako API.

**Přenos při konverzi** (`ConversionMappingPage.tsx`, ADR-203)

```text
 Přenos při konverzi
 1. Pole leadu [▾]  Kam [Firma ▾]  Cílové pole [jen pole se shodným typem ▾]  [Odebrat]
 [Přidat přenos]                                                             [Uložit]
```

Pole spravovaná integrací (owner_client_id) editor nenabízí jako zdroj ani cíl, uloženou položku s takovým polem ukáže s chybou Pole spravuje integrace, do mapování konverze nepatří (ADR-254). Uložení nese If-Match, konflikt 412 nabídne načíst znovu. Po konverzi dialog konverze ukáže hodnoty, které cílová pole nepřijala, a teprve pak přejde na obchod nebo firmu.

**Číselníky** (`ReasonCodesPage.tsx`)

```text
 Číselníky
 [Důvody diskvalifikace] [Důvody prohry]            [Nová položka]
 Popisek | Kód | Pořadí | Stav | Změněno | Akce [Upravit]
```

Kód je neměnný, položka se nemaže, jen deaktivuje. Důvod změny se nevyžaduje.

**Pipeline** (`PipelinesPage.tsx`)

```text
 Pipeline                                          [Nová pipeline]
 Název | Fáze | Změněno                 (řádek otevře editor)

 Editor:
 Název pipeline [             ]
 Fáze
 ┌──────────────────────────────────────────────────────────────────┐
 │ Název [      ] Pravděp. [ ] Forecast [▾] [↑] [↓] [Odebrat]        │
 │ ☐ Výhra ☐ Prohra ☐ Archivovaná                                    │
 │ ☐ Brána: předprodej ☐ Brána: schválení slevy ☐ Brána: právní k.   │
 └──────────────────────────────────────────────────────────────────┘
 [Přidat fázi]       hlášení pravidel ADR-72 a ADR-87    [Uložit]
```

Pořadí mění šipky, ne tažení. Pravidla hlídá `pipelineRules.ts` při úpravě. Uložená fáze nejde odebrat, jen archivovat. Důvod změny se nevyžaduje. 412 `ConflictAlert`.

**Pravidla slev** (`DiscountRulesPage.tsx`)

```text
 Pravidla slev                                       [Nové pravidlo]
 Úroveň | Podmínky | Schvalovatel | Lhůta | Stav | Změněno | Akce
   1    | sleva od 10 %, částka od ... CZK, EUR, PLN, GBP nebo USD | Manažer | 24 h ...
   2    | Podmínka marže, skryto | ...
   3    | sleva od ... CZK nebo EUR  [Bez prahu pro PLN, GBP a USD, sleva v této měně vždy vyžaduje schválení]
```

Prahy částek se zadávají pro každou měnu politiky `allowed_currencies`, prahy měn, které admin z politiky odebral, zůstávají jako nepovinná pole. Pravidlo bez prahu v později přidané měně má štítek a uložení si práh vyžádá, protože bez prahu splní podmínku částky každá kladná sleva (ADR-181). Bez `crm:products:cost` se maržová podmínka ukáže jako „Podmínka marže, skryto“ a při uložení se neposílá. Důvod změny se nevyžaduje.

**Definice podprocesů** (`DefinitionsPage.tsx`)

```text
 Definice podprocesů
 Typ | Název | Fáze | Verze | Změněno        (řádek otevře editor)

 Editor: {typ}, verze {n}                [Zpět na definice podprocesů]
 Uložení vytvoří novou verzi. Běžící podprocesy dobíhají podle verze...
 Lze spustit na ☐ Leadu ☐ Obchodu
 Role řešitelů ☐ Admin ☐ Manažer ☐ Obchodník ... ☐ Právník
 Fáze: Název, Řešitel, Lhůta, ☐ Řešitel může zamítnout,
       ☐ Fázi dokončí podpis smlouvy, Výsledek po dokončení, [↑] [↓]
 [Přidat fázi]                                [Uložit novou verzi]
```

U schválení slevy se fáze neupravují a role řešitelů nejsou, úrovně určují pravidla slev. Role řešitelů omezují, kdo smí řešit fáze bez fronty, fáze s frontou role připouští jen tuto roli a fronta mimo vybrané role je chyba editoru (ADR-175). Pravidla hlídá `definitionRules.ts`, oprávnění rolí fronty kontroluje API. 412 `ConflictAlert`.

**Role a oprávnění** (`RolesPage.tsx`). Matice ani editor role nenabízí oprávnění jen pro integrační klienty (x-client-only, ADR-252).

```text
 Role a oprávnění
 úvodní text o Terraformu a schválení druhou osobou
 ┌ Žádost o změnu role Manažer ──────────────────────────────────┐
 │ přidat ..., odebrat ...   [Schválit] [Zamítnout] | [Stáhnout] │
 └───────────────────────────────────────────────────────────────┘
 [Upravit roli Admin] [Upravit roli Manažer] [Upravit roli Obchodník] ...
 Oprávnění              │ Admin │ Manažer │ Obchodník │ Servis │ ...
 crm:deals:reopen citlivé│  ✓    │   ✓     │           │        │
```

Čekající žádosti jsou nad maticí. Editor role je formulář s důvodem. Změna citlivých oprávnění vrátí 202 a vytvoří žádost (ADR-78, ADR-90). Žadatel vidí Stáhnout, jiný správce Schválit a Zamítnout. 412 `ConflictAlert`.

**Organizace** (`OrgPage.tsx`)

```text
 Organizace
 Týmy                                                 [Nový tým]
  Název | Stav | Akce [Upravit]
 Lidé a hierarchie
  Uživatel | Tým | Nadřízený | Od | Akce [Změnit přiřazení] [Historie]
```

Přiřazení platí od data, zpětné datum vyžaduje důvod. Historie je dialog s časovou osou přiřazení a ukončením platného přiřazení s povinným důvodem.

**Moduly a funkce** (`FeaturesPage.tsx`, ADR-137, ADR-151)

```text
 Moduly a funkce
 Vypnutý modul je dočasně nedostupný pro všechny uživatele bez nového nasazení. ...
 Název | Druh | Stav | Naposledy změněno | Akce
 Organizace a uživatelé | Modul | Zapnuto [Nelze vypnout] | — | —
 Úkoly | Modul | Zapnuto | — | [Vypnout]
 Pravidla podle marže | Funkce | Vypnuto | — | Nejde zapnout, chybí předpoklad: nákupní ceny produktů z ERP
 Dialog: Vypnout: Úkoly, důsledky (operace, zpracování a úlohy počkají, výmaz běží dál),
         Na modulu závisí: ..., Důvod změny (povinný)  [Zrušit] [Vypnout]
 Dialog: Vypnout: Aktivity, Modul nejde vypnout, dokud jsou zapnuté moduly, které na něm
         závisí: Přílohy. Vypněte nejdřív je.  [Vypnout] zakázané
```

Názvy modulů a funkcí jsou přeložené klíče podle id. Nevypnutelné moduly včetně doménového jádra mají štítek Nelze vypnout a žádnou akci (ADR-155). Dialog vyjmenuje moduly, které na modulu závisí. Dokud je některý zapnutý, vypnutí nedovolí, a zapnutí nedovolí, dokud je vypnutá závislost (ADR-155). Funkce, jejíž předpoklad nedodává žádný zapnutý modul, nemá akci, jen vysvětlení. Pravidla podle marže tak nejde zapnout, dokud adaptér ERP nedodává nákupní ceny (ADR-81, ADR-155). První změna flagu jde bez If-Match, změna uloženého s ním a 412 ukáže `ConflictAlert`. Po uložení se relace načte znovu, takže se navigace přepočítá. U Pravidel slev má pravidlo s podmínkou marže štítek „Neaktivní, dokud není zapnuta funkce Pravidla podle marže“, když je funkce vypnutá.

Operace vypnutého modulu vrací 503 `module-disabled` a `ProblemAlert` ukáže „Tato část aplikace je dočasně vypnutá.“ bez tlačítka Zkusit znovu.

**Import dat** (`ImportPage.tsx`, `ImportSourcePage.tsx`, `ImportRunPage.tsx`, `importRules.ts`, ADR-143, ADR-146, ADR-147)

```text
 Import dat
 Převod firem, kontaktů, leadů, otevřených obchodů, aktivit a otevřených úkolů z jiného CRM...
 Zdroje
  Zdroj | Stav | Mapování | Akce
  HubSpot | Připraven | Mapování verze 1 | [Mapování a spuštění]
 Historie běhů
  Založeno | Zdroj | Druh | Stav | Problémy | Akce [Detail]
  [Načíst další]

 Import ze zdroje HubSpot                              Zpět na import dat
 Mapování verze 1 · 9. 12. 2026 10:00 · Petr Svoboda
 Mapování                                              [Načíst zdroj znovu]
 ┃ Nemapováno: 1 otevřená fáze obchodů, 1 fáze leadů, 2 vlastníci.
 ┃ Nemapovaná fáze zastaví ostrý běh. Nemapovaný vlastník ho zastaví, pokud...
 Fáze obchodů / Obchodní pipeline
  Fáze ve zdroji | Pravděpodobnost | Fáze v CRM
  Prezentace     | 60 %            | [Prodej · Nabídka ▾]  Fáze má bránu. Import v ní obchod založí s auditem...
  Uzavřeno vyhráno | 100 %         | Uzavřená, obchody se nepřevádějí
 Fáze leadů / Leady
  Fáze ve zdroji | Stav leadu v CRM | Důvod diskvalifikace
 Vlastníci
  Vlastník ve zdroji | Uživatel CRM [Nemapováno ▾]
 Jazyk komunikace
  Kontakty: Vlastnost s jazykem [hs_language]  Hodnota ve zdroji 1 [English] Kód jazyka 1 [en] [Odebrat]  [Přidat hodnotu]
  Leady:    Vlastnost s jazykem [hs_language]                                                              [Přidat hodnotu]
 Vlastnost firmy s IČO [        ]                           [Uložit mapování]
 Zkušební běh
  Druhy záznamů ☑ Firmy ☑ Kontakty ☑ Leady ☑ Obchody ☑ Aktivity ☑ Úkoly
  Aktivity od [2024-12-21]  ☐ Přílohy (zakázané)  Výchozí vlastník [Bez výchozího vlastníka ▾]
  Předvolba telefonu [+420]                               [Spustit zkušební běh]

 Zkušební běh ze zdroje HubSpot                        Zpět na import dat
 [Probíhá] Běh probíhá. Právě převádí: Kontakty.     [Obnovit stav] [Zrušit běh]
 Ostrý běh převezme rozsah, výchozího vlastníka...    [Spustit ostrý běh]
 Spustil, Založeno, Začátek, Konec, Mapování, Rozsah, Výchozí vlastník, Předvolba, Účet ve zdroji
 Počty po druzích záznamů
  Druh záznamů | Přečteno | Mimo rozsah | Založí se | Už existuje | Nepřevedeno | Zamčeno výmazem | Možné duplicity
 Problémy (57)                                       Závažnost [Vše ▾]
  Problém | Závažnost | Druh | Id ve zdroji | Pole
  [Načíst další]
```

Sekce je vidět jen s `crm:settings:admin` a se zapnutým modulem `import`. Zdroje se berou ze seznamu `listImportSources`, žádná obrazovka není psaná pro jeden zdroj. Název zdroje je klíč `import.source_name` s výběrem podle id, neznámý zdroj se ukáže pod svým id. Stav zdroje je Připraven, Vypnutý v nasazení nebo Chybí přístupový údaj. U nepřipraveného zdroje se katalog nečte a zkušební běh nejde spustit.

Katalog zdroje se čte živě (`getImportSourceCatalog`), 502 ukáže `ProblemAlert` s kódem z API a tlačítko Načíst zdroj znovu. Mapování se ukládá celé (`replaceImportMapping`), první uložení bez If-Match, další s If-Match a 412 `ConflictAlert`. Cílové fáze jsou otevřené nearchivované fáze CRM, fáze s branou je povolená a má upozornění (ADR-147). Uzavřené fáze zdroje se nemapují. Stav Diskvalifikovaný vyžaduje důvod z číselníku, do té doby nejde uložit. Upozornění na nemapované položky počítá `importRules.ts` stejně jako kontrola před během v API: otevřené fáze obchodů a fáze leadů v nearchivovaných pipeline a vlastníci bez uživatele. Položky mapování, které zdroj už nemá, zůstávají a obrazovka je spočítá.

Mapování vlastních polí (P5, ADR-204): oddíl Vlastní pole pod vlastníky má seznam mapování, každé s výběrem druhu záznamu (firmy, kontakty, leady, obchody), vlastnosti zdroje z `properties` katalogu (popisek a název) a vlastního pole cílové entity ze schématu, tlačítkem Odebrat mapování a nápovědou s typem pole a upozorněním na osobní údaj. U číselníku je tabulka hodnot zdroje s výběrem volby, výchozí Volba se stejným kódem. Chyby (pole neexistuje, pole už plní jiná vlastnost, mapa hodnot jen u číselníku, neaktivní volba) počítá `customMappingErrors` se stejnými cestami jako API a do opravy nejde uložit. Rozpracované mapování bez vlastnosti nebo pole se neukládá. Řádek se na úzké obrazovce zalomí.

Zkušební běh používá uložené mapování, s neuloženými změnami ho nejde spustit. Rozsah posílá jen rozdíly proti výchozímu rozsahu ADR-146, přílohy jsou zakázané s vysvětlením. Po založení přejde obrazovka na detail běhu. Běh čekající nebo běžící se dotazuje první půlminutu po sekundě, pak po 3 a nakonec po 10 sekundách, ukončený běh se nedotazuje a po opuštění obrazovky dotazování skončí (`pollInterval`). Stav je v `role="status"`. Zrušit běh jde jen u čekajícího nebo běžícího běhu, s potvrzením, If-Match a 412 v dialogu přes `ConflictAlert`. Zastavený a selhaný běh vysvětlí `stop_reason` a `error_code` a co dělat. Problémy jsou klíče textů přeložené z balíčku, se stránkováním po 50 a filtrem závažnosti. Spustit ostrý běh nabídne jen dokončený zkušební běh, jehož verze mapování se rovná aktuální verzi zdroje, jinak obrazovka řekne, že je potřeba nový zkušební běh. Zkušební běh, ze kterého už ostrý běh vznikl (`live_run_id`), místo tlačítka ukáže poznámku s odkazem Otevřít ostrý běh, ostrý běh zrušený před zahájením tlačítko vrátí (ADR-160). Název zdroje (HubSpot, Salesforce) se v UI objevuje jen jako název zdroje importu dat (ADR-160). V mapování leadů vysvětlí text podle zdroje, odkud leady jsou, a stav bez hodnoty ve zdroji (prázdný popisek v katalogu) se jmenuje Bez stavu. Potvrzení uvede verzi mapování a počet problémů. 409 a 422 z API ukáže `ProblemAlert` s textem API, 503 modulu „Tato část aplikace je dočasně vypnutá.“ Detail zkušebního běhu má pod počty oddíl Porušení validačních pravidel (P5, ADR-204): tabulka s názvem pravidla (zaniklé „Pravidlo už neexistuje“), druhem záznamů a počtem, bez hodnot záznamů, s vysvětlením, že import pravidla nevynucuje, a odkazem Otevřít validační pravidla.

**Náhled e-mailů** (`MailVisibilityPage.tsx`)

```text
 Náhled e-mailů
 Zapnutí náhledu metadat e-mailů podřízených podmiňuje stanovisko
 interního právníka. Do té doby nechte náhled vypnutý.
 Platí pro | Náhled | Podle | Změněno | Akce [Upravit]
  Firma    | vypnuto | výchozí | — |
  Tým A    | ...
 Dialog: ☐ Manažer vidí metadata e-mailů podřízených, Důvod změny
```

Zapnutí synchronizace schránek M365 tato sekce nemá.

**Audit** (`AuditPage.tsx`)

```text
 Audit
 Audit ukazuje, kdo co změnil, bez hodnot polí. Každé čtení auditu se
 také zapíše do auditu.
 Typ záznamu [   ] Id záznamu [   ] Akce [   ] Kdo [Kdokoli ▾]
 Od [    ] Do [    ]                               [Hledat v auditu]
 Kdy | Kdo | Akce | Záznam | Pole | Důvod
 [Načíst další]
```

**Jazyky a editor překladů** (`LanguagesPage.tsx`)

```text
 Jazyky                                               [Nový jazyk]
 Jazyk | Kód | Přeloženo | Fallback | Stav | Změněno | Akce
 English | en-GB | 85 % | cs-CZ | zapnutý | ... | [Přeložit texty] [Upravit]

 Editor překladů {kód}                                  [Zpět]
 Hledat podle klíče nebo textu [        ]  ☐ Jen nepřeložené
 zobrazeno 50 z 1 000
 klíč | zdrojový text | [překlad            ]  chyba ICU
 [Načíst další]                                [Uložit překlady]
```

Nový jazyk a Upravit vidí jen `crm:settings:admin`, Přeložit texty jen `crm:i18n:translate` a ne u výchozího jazyka firmy. Uložení je blokované, dokud má některý překlad chybu ICU nebo proměnných. 412 `ConflictAlert`.

**Stavy všech sekcí:** kostra, prázdný stav sekce (například „Zatím žádné …“), chyba `ProblemAlert`. Bez oprávnění sekce v navigaci chybí a přímý vstup skončí chybou API 403.

**Zkratky:** Ctrl+S uloží formulář s fokusem, Esc zavře dialog.

**Komponenty:** `web/features/settings/*.tsx`, `web/features/settings/pipelineRules.ts`, `web/features/settings/definitionRules.ts`, `web/features/settings/icu.ts`.

#### Pracovní kalendáře (ADR-178)

```text
 Pracovní kalendáře                                   [Nový kalendář]
 Název                     Kód     Rozšiřuje   Svátky  Stav
 Česko                     CZ      Žádný       13      Aktivní, používá ho právní subjekt
 Německo, Bavorsko         DE-BY   Německo     3       Aktivní

 Kalendář Česko
 Název [Česko]  Země [CZ]  Region [  ]  Rozšiřuje kalendář [Žádný ▾]
 Pracovní dny v týdnu [x] pondělí ... [ ] sobota [ ] neděle
 Začátek pracovní doby [08:00]  Konec pracovní doby [17:00]
 Svátky: Název | Pravidlo | Náhradní den | Platnost | [Upravit] [Odebrat]
 [Přidat svátek]  [ ] Archivovaný                               [Uložit]
 Svátky v roce 2026  [←] [→]   3. 4. 2026 Velký pátek ...
```

- Seznam kalendářů s kódem, rozšiřovaným kalendářem, počtem vlastních svátků a stavem. Řádek otevře editor.
- Editor ukládá celý kalendář s If-Match, kód se zadává jen při založení. Svátek se přidává a upravuje v dialogu s druhem pravidla (každý rok stejné datum, podle Velikonoc, den v týdnu v měsíci, jednorázové datum), náhradním dnem a roky platnosti. Názvy dnů a měsíců formátuje Intl podle jazyka uživatele.
- Náhled Svátky v roce ukazuje uložené svátky včetně zděděných a náhradních dnů (`GET /v1/settings/calendars/{id}/days`).
- Rozšiřovat lze jen aktivní kalendář, který sám nic nerozšiřuje. Rozšiřovaný kalendář pole Rozšiřuje kalendář nemá.

**Stavy:** kostra při načítání, `ProblemAlert` s chybami polí 422, `ConflictAlert` při 412, 409 při archivaci používaného kalendáře v `ProblemAlert`.

#### Kurzy měn (ADR-177, ADR-179)

```text
 Kurzy měn
 Stav kurzů
   Zdroj                       Česká národní banka, kurzy devizového trhu
   Stahování kurzů             Zapnuté
   Poslední kurzovní lístek    23. 12. 2026
   Kurz pro dnešek             Předběžný, platí poslední vyhlášený lístek ...   (ve svátek a o víkendu od 15:30 Potvrzený)
   Poslední automatický běh    Dokončeno, 24. 12. 2026 16:00
                               Lístek ze dne 23. 12. 2026, 30 měn
                               (při chybě správce: ČNB neodpověděla včas. Stahování se zopakuje samo ...)
   Poslední ruční stažení      Selhalo, 10. 12. 2026, ČNB neodpověděla včas.   (jen správce)
 Kurzy k datu      Datum [24. 12. 2026]
   Pro tento den platí lístek ze dne 23. 12. 2026 ...   (Předběžný kurz)
   Kód | Měna                  | Množství | Kurz v CZK
   EUR | euro  (Měna obchodu)  |        1 |     24,310
   JPY | japonský jen          |      100 |     13,481
 Vývoj kurzu       Měna [EUR – euro ▾]  Od [ ]  Do [ ]
   graf SVG s popisem, tabulka Den lístku | Množství | Kurz v CZK | Změna
 Přepočet měn      Částka [ ]  Z měny [▾]  Do měny [▾]  Datum [ ]        [Přepočítat]
   2 500,00 € = 60 775,00 Kč   Kurz 1 EUR = 24,3100 CZK. Podle lístku ze dne 22. 12. 2026.
 Ruční stažení kurzů (jen správce)                         [Stáhnout dnešní lístek]
   Doplnění historie  Od [ ]  Do [ ]                                     [Doplnit kurzy]
   stav úlohy (čeká, probíhá, dokončeno s počty, selhalo s příčinou)
   Historie ručních stažení: Období | Stav | Výsledek | Zadal | Dokončeno
```

- Oddíl je v navigaci nastavení pro každého přihlášeného, protože kurzy a přepočet jsou operace z `x-authenticated-only`. Položka Nastavení v hlavní navigaci se proto zobrazí všem, kdo smí otevřít aspoň jeden oddíl (`web/features/settings/sections.ts`, společný seznam pro hlavní navigaci i navigaci nastavení). Kurzy jsou poslední oddíl, aby výchozím oddílem správce, auditora a překladatele zůstal jejich vlastní.
- S vypnutým konektorem `fx` oddíl ostatním zmizí. Správce ho vidí se stavem Vypnuté a odkazem na Moduly a funkce a obrazovka operace kurzů nevolá.
- Stav bere poslední lístek a příznak `provisional` z `GET /v1/exchange-rates` bez data, poslední automatický běh denní úlohy `fx.cnb_daily` z `GET /v1/exchange-rate-runs` a poslední ruční stažení z `GET /v1/settings/exchange-rates/fetches`. Běh ukazuje výsledek (Dokončeno, Bez změny, Odloženo, Selhalo), čas dokončení a den a počet měn lístku. U selhaného běhu správce vidí příčinu podle kódu chyby a radu předat trvající chybu provozu, ostatní jen to, že se stahování zopakuje samo, protože API jim kód chyby nevrací (ADR-179).
- Ve svátek a o víkendu je kurz pro dnešek do 15:30 předběžný. Potom ho denní úloha potvrdí podle kalendáře CZ lístkem posledního pracovního dne, štítek Předběžný kurz zmizí a stav ukáže Potvrzený. V pracovní den zůstane kurz předběžný, dokud ČNB dnešní lístek nevyhlásí (ADR-179).
- Kurzy k datu řadí na začátek měny obchodu z politiky `allowed_currencies` v jejím pořadí (ADR-181), za ně měnu aktivních právních subjektů, ostatní podle kódu. Zvýrazněný řádek nese textový štítek Měna obchodu nebo Měna subjektu, barva není jediný nositel informace. Názvy měn, kurzy, množství a data formátuje společné `useI18n()` podle jazyka uživatele (`currencyName`, `number`, `date`), dnešek pro datum je dnešek v pásmu uživatele a den ručního stažení den ČNB v pražském čase. Den bez vyhlášení ukáže, ze kterého dne lístek platí, předběžný kurz štítek a vysvětlení.
- Vývoj kurzu načte jednu měnu za období nejvýš rok, delší období hlídá formulář dřív, než požadavek odejde. Graf je SVG bez knihovny a bez atributů `style`, takže splní CSP (ADR-157). Má roli obrázku s popisem (rozsah, první, poslední, nejnižší a nejvyšší hodnota), přesné hodnoty nese tabulka. Osa x jde podle kalendářních dnů, víkend a svátek jsou vidět jako delší úsek. Při změně množství v období se kurz přepočítá na poslední množství.
- Přepočet bere částku podle zvyklostí jazyka uživatele (v češtině 1 000,50), výchozí cílová měna je `group_currency`. Výsledek je v živé oblasti s kurzem jedné jednotky, dnem lístku a štítkem předběžného kurzu.
- Chybějící den (404 `exchange-rate-missing`) má vlastní hlášení u tabulky i přepočtu. Správci nabídne Doplnit kurzy k tomuto dni, které předvyplní doplnění historie a přesune na ně fokus.
- Ruční stažení i doplnění potvrzuje dialog s obdobím. Klíč idempotence patří jednomu potvrzení, opakování po 429 v dialogu nic nezdvojí. Stav úlohy se dotazuje z `GET /v1/settings/exchange-rates/fetches/{id}` po sekundě, později řidčeji, a po skončení obrazovka obnoví kurzy, stav i historii. Kódy chyb `unavailable`, `timeout`, `http_status` a `invalid_response` mají srozumitelný text a radu.

**Stavy:** kostra při načítání, `ProblemAlert` s odpočtem u 429 a zakázanými akcemi, 503 `module-disabled` jako vypnutá část aplikace, 422 u polí doplnění historie s textem API, prázdná historie a prázdné období.

### 2.17 Výmaz osobních údajů

```text
 Žádost ze stránky kontaktu nebo leadu:
┌ Žádost o výmaz osobních údajů ─────────────────────────────┐
│ vysvětlující text                                          │
│ Důvod [ ▾ ]                                                │
│ Odkaz na tiket [        ]  nápověda formátu                │
│ Propojené záznamy                                          │
│  nápověda                                                  │
│  ☐ Jana Alfová (lead z konverze)                           │
│ Do ukončení žádosti budou všechny zahrnuté záznamy zamčené.│
│ [Zrušit]                               [Podat žádost]      │
└────────────────────────────────────────────────────────────┘

 Nastavení, Soukromí:
┌──────────────────────────────────────────────────────────────────────────┐
│ Soukromí                                                                 │
│ Výmaz osobních údajů je anonymizace se schválením druhou osobou. ...     │
│ Stav [Ke schválení ▾]                                                    │
│ Subjekt       │ Důvod          │ Stav          │ Požádal       │ Lhůta   │
│ Jana Alfová   │ žádost subjektu│ Ke schválení  │ 9. 12. J. N.  │ 9. 1.   │
├──────────────────────────────────────────────────────────────────────────┤
│ Žádost, Ke schválení (h3)                                                │
│ požádal J. Novák 9. 12. 10:00 · tiket ABC-1                              │
│ Rozsah výmazu: Kontakt Jana Alfová · subjekt, Lead ... · z konverze      │
│ Průběh po modulech: Fáze | Modul | Stav | Počty                          │
│ [Schválit výmaz] [Zamítnout]   nebo   [Stáhnout žádost]  nebo  [Opakovat │
│                                                                výmaz]    │
└──────────────────────────────────────────────────────────────────────────┘
```

- Žádost nemá volný text, jen kód důvodu a odkaz na tiket. Propojené záznamy se zahrnou jen zaškrtnutím.
- Schvalovatel (`crm:privacy:approve`, ne žadatel) vidí rozsah a Schválit výmaz a Zamítnout. Zamítnutí má povinný komentář. Žadatel vidí Stáhnout žádost a text, že jde o jeho žádost. Selhaný výmaz jde opakovat.
- Schválit výmaz se odešle hned, bez potvrzovacího dialogu.

**Stavy:** kostra, „Žádné žádosti v tomto stavu.“, chyba `ProblemAlert`. 412 při rozhodnutí `ProblemAlert`. Zamčený subjekt má na své stránce pruh 🔒 (2.6, 2.7).

**Zkratky:** Esc zavře dialog.

**Komponenty:** `web/features/privacy/ErasureRequestDialog.tsx`, `web/features/settings/PrivacyPage.tsx`.

### 2.18 Profil

```text
 Nabídka profilu: Jazyk | Časové pásmo | Hustota zobrazení | Klávesové zkratky | Odhlásit

┌ Jazyk aplikace ─────────────────────┐   ┌ Hustota zobrazení ───────────────────────┐
│ Jazyk [Výchozí jazyk firmy ▾]       │   │ ( ) Kompaktní, víc řádků na obrazovce    │
│ [Zrušit]                  [Uložit]  │   │ ( ) Pohodlná, větší mezery               │
└─────────────────────────────────────┘   │                               [Zavřít]   │
                                          └──────────────────────────────────────────┘
```

- Jazyk nabízí jen zapnuté jazyky a ukládá se do nastavení uživatele. Po uložení se znovu načtou texty a formáty bez nového přihlášení (`Session.refresh`).
- Hustota se projeví hned a pamatuje si ji `localStorage`, ne nastavení uživatele na serveru.
- Časové pásmo (ADR-178) nabízí pásmo firmy (pásmo výchozího právního subjektu) a pásma IANA z prohlížeče s hledáním. Uloží se do nastavení uživatele spolu s nezměněným jazykem a určuje pracovní den a pracovní dobu lhůt, které uživatel řeší, a zobrazení času ve webu (ADR-180). Po uložení se relace načte znovu (`Session.refresh`) a časy se hned ukážou v novém efektivním pásmu z `/v1/users/me`.
- Samostatná stránka profilu není.

**Stavy:** dialog Jazyk má kostru a `ProblemAlert`. 412 při uložení jazyka hlásí `ProblemAlert`.

**Komponenty:** `web/features/profile/LanguageDialog.tsx`, `web/features/profile/TimeZoneDialog.tsx`, `web/features/profile/DensityDialog.tsx`, `web/features/profile/density.ts`.

### 2.19 Klávesové zkratky

```text
┌ Klávesové zkratky ──────────────────────────────────────────┐
│ [■] Zkratky jedním písmenem zapnuté                         │
│ Se čtečkou obrazovky může být lepší zkratky vypnout. Volba  │
│ platí v tomto prohlížeči. Zkratky nefungují při psaní do    │
│ pole.                                                       │
│ Klávesa │ Akce                                              │
│ Ctrl+K  │ Globální hledání                                  │
│ /       │ Hledat v aktuálním pohledu                        │
│ N       │ Nový záznam v aktuální oblasti                    │
│ E       │ Upravit otevřený záznam                           │
│ Ctrl+S  │ Uložit formulář                                   │
│ Esc     │ Zavřít dialog nebo zrušit úpravu                  │
│ J K     │ Další a předchozí řádek v pohledu                 │
│ Enter   │ Otevřít vybraný řádek                             │
│ G O     │ Přejít na Obchody                                 │
│ G L     │ Přejít na Leady                                   │
│ G Z     │ Přejít na Ke zpracování                           │
│ ?       │ Přehled zkratek                                   │
│                                                   [Zavřít]  │
└─────────────────────────────────────────────────────────────┘
```

- Obsluha je v `web/features/shortcuts/useShortcuts.ts`. Prvky se označují atributem `data-shortcut` (`search`, `new`, `edit`), zkratka použije viditelný a aktivní prvek, při otevřeném dialogu jen prvek v dialogu.
- Druhé písmeno po G musí přijít do 1,5 s.
- Vypnutí platí pro zkratky jedním písmenem i pro Ctrl+S, Ctrl+K funguje vždy. Volbu drží `localStorage`.

**Komponenty:** `web/features/shortcuts/ShortcutsDialog.tsx`, `web/features/shortcuts/shortcuts.ts`, `web/features/shortcuts/useShortcuts.ts`.

Počet obrazovek v katalogu: 19 oddílů s 29 wireframy, z toho 11 pro nastavení a jeho sekce.

### 2.20 Reporty (R3 až R5, ADR-183 až ADR-195)

**Seznam reportů** (`/reports`). Pohled s výchozími pohledy Všechny reporty, Moje reporty, Reporty týmu a Reporty firmy (parametr `visibility`) a filtrem Záznamy (parametr `entity`), oba v URL. API vrací jen reporty, které uživatel vidí. Tabulka Název, Záznamy, Kdo report uvidí, Změněno, řádek otevře report. Nový report jen s `crm:reports:write`. Prázdný stav podle pohledu s akcí Nový report.

```
┌ Reporty ─────────────────────────────────────────────── [Nový report] ┐
│ Pohled ▾ Všechny reporty   Záznamy ▾ Všechny druhy záznamů            │
├──────────────────────────────┬──────────┬──────────────┬──────────────┤
│ Název reportu                │ Záznamy  │ Kdo report…  │ Změněno      │
│ Otevřené obchody aktivních…  │ Obchody  │ Celá firma   │ 20. 12. 10:00│
└──────────────────────────────┴──────────┴──────────────┴──────────────┘
```

**Editor reportu** (`/reports/new`, `/reports/:id/edit`). Vlevo definice po oddílech, vpravo náhled. Na šířce pod 64 rem je náhled pod definicí.

```
┌ Nový report ───────── [Zobrazit náhled] [Uložit report] [Zrušit] ─────┐
├ Co report ukazuje ──────────┬ Výsledek ───────────────────────────────┤
│ Záznamy ▾ Obchody           │ Částky výpočtů jsou v měně CZK (…).      │
│ ( ) Souhrn se seskupením    │ Spočteno 26. 12. 2026 10:00. …           │
│ ( ) Seznam záznamů          │ ┌ Fáze ───────┬ Součet: Částka ┐         │
├ Seskupení ──────────────────┤ │ Jednání     │ 459 xxx,xx Kč  │         │
│ Úroveň 1 ▾ Fáze  [Odebrat]  │ │ Celkem      │ …              │         │
├ Výpočty ────────────────────┤ └─────────────┴────────────────┘         │
│ Výpočet ▾ Součet  Z pole ▾  │                                          │
├ Filtry ─────────────────────┤                                          │
│ Pole ▾ Firma › Stav  Podmínka ▾ je  Hodnota ▾ Aktivní  [Odebrat]       │
├ Období ─ Řazení ─ Další volby (limit řádků, měna výpočtů) ─────────────┤
```

- **Co report ukazuje:** výběr entity z katalogu (`GET /v1/reports/catalog`), u uloženého reportu zakázaný s vysvětlením, a podoba Souhrn se seskupením nebo Seznam záznamů. Přepnutí na seznam začne prvním polem entity.
- **Sloupce** (seznam): vybraná pole s tlačítky ↑ ↓ a Odebrat, výběr Přidat sloupec.
- **Seskupení** (souhrn): nejvýš dvě úrovně, jen pole s `groupable`, u data a okamžiku období den až rok.
- **Výpočty** (u seznamu Souhrny pod seznamem): počet záznamů, součet, průměr, nejmenší a největší podle agregací typu pole.
- **Filtry:** pole entity a ve skupinách Přes odkaz … pole odkazované entity jako Firma › Stav (ADR-187), podmínka podle typu pole a hodnota: text, výběr hodnot výčtu, ano a ne, fáze, pipeline, důvody, subjekt, uživatel, tým, číslo a částka čtené `parseDecimal` podle jazyka, datum, okamžik v efektivním pásmu uživatele, rozmezí od a do, relativní období. Odkaz na konkrétní firmu, kontakt, lead nebo obchod má výběr záznamu hledáním (pole Hledat firmu a podobně nad globálním hledáním v rozsahu dat, ADR-192) s podmínkami je, není, je mezi a není mezi, u je mezi seznam vybraných záznamů s Odebrat. Definice uloží jen id, popisek se načte z `GET /v1/reports/ref-labels`. Záznam mimo rozsah dat nebo po výmazu se ukáže jako Nedostupný záznam s vysvětlením a jde nahradit. Odkaz na aktivitu a úkol nabízí jen prázdné a vyplněné. Osobní údaj přes odkaz jen prázdné a vyplněné.
- **Zobrazení** (ADR-189): Podoba výsledku Tabulka, Sloupcový graf, Čárový graf v čase, Koláč, Prstenec nebo Číslo s trendem, nabízí jen podoby, které tvar souhrnu dovolí. Při více výpočtech Výpočet v grafu, u sloupcového grafu se dvěma úrovněmi Skládat sloupce podle druhé úrovně, u čísla Srovnat s předchozím obdobím. Zobrazení se uloží do definice, starší report bez něj je tabulka.
- **Období:** relativní filtr `in_period` nad zvoleným polem data (dnes, tento a minulý týden, měsíc, čtvrtletí a rok, příští), v definici poslední filtr.
- **Řazení:** nejvýš tři, u seznamu podle sloupců, u souhrnu podle seskupení a výpočtů.
- **Další volby:** limit řádků do politiky `report_max_rows` a u výpočtů s částkami měna výpočtů (měna právního subjektu nebo skupiny).
- **Validace** v prohlížeči hlídá stejná pravidla a cesty jako API (`web/features/reports/model.ts`): chyba je u pole, nahoře je počet chyb. Uložení navíc odmítne filtr osobního údaje podle hodnoty. Odpověď 422 z API se zobrazí u stejných polí podle `errors[].field`.
- **Náhled** se spouští jen tlačítkem, protože stojí kvótu (5 tokenů). Náhled vyžaduje `crm:reports:write`.
- **Uložení** otevře dialog Uložit nový report s názvem, popisem a viditelností: Jen já vždy, Můj tým s `crm:reports:share` pro tým z `team_id` přihlášeného (správce volí tým), Celá firma jen s `crm:settings:admin`. Uložený report viditelnost nemění, Uložit jako nový nabídne název s příponou (kopie). Změna posílá If-Match a konflikt 412 ukáže `ConflictAlert` s volbami Načíst znovu a Přepsat mými hodnotami.

**Uložený report** (`/reports/:id`). Záhlaví s názvem, štítky entity a viditelnosti, časem změny a popisem. Upravit report a Archivovat report jen pro toho, kdo report smí měnit. Otevření report spustí (`POST /v1/reports/{id}/run`), Spustit znovu ho spustí znovu. Text pod záhlavím říká, že report počítá jen se záznamy, které uživatel smí vidět. Archivovaný report otevřený přímým odkazem ukáže upozornění, nespustí se a úpravu ani archivaci nenabídne.

**Výsledek** (`web/features/reports/ReportResultView.tsx`) je tabulka se záhlavím sloupců podle pole, období a výpočtu (Součet: Částka), řádkem Celkem v patičce a u dvou úrovní seskupení s řádky Mezisoučet: … pod poslední skupinou první úrovně. Čísla, částky, data, okamžiky a období jsou formátované přes `useI18n()`, výčty přeloženými popisky. Odkaz mimo rozsah dat ukáže Skryto, anonymizovaný kontakt nebo lead a příjmení po výmazu Anonymizováno. Nad tabulkou je informace o cílové měně a přepočtu kurzem ČNB s rozsahem dat lístků, upozornění na předběžný kurz, upozornění na strop řádků (zobrazeno prvních N, celkové výsledky zahrnují všechny záznamy) a čas výpočtu s pásmem období. Tabulka je v posuvné oblasti s fokusem z klávesnice.

**Lišta výsledku** (`resultBar`) nese nadpis Výsledek, u reportu se zobrazením grafu přepínač Graf a Tabulka (skupina přepínačů, vybraná volba má výplň i tučné písmo) a akce obrazovky. R5 přidá export.

**Graf** (`web/components/chart/Chart.tsx`, společný pro reporty, nástěnky a kurzy měn) je SVG bez knihovny a bez atributu style. Obrázek (role img) má název Report: výpočet a popis s počtem skupin, nejvyšší a nejnižší hodnotou. Pod grafem je text s hodnotou, kterou uživatel prochází šipkami, Home a End po fokusu na grafu (nebo najetím myší), a legenda s názvy řad. Řady rozlišují barvy s kontrastem aspoň 3 : 1, vzory výplně a tvary značek, sloupce bez druhé úrovně nesou hodnotu, výseče podíl v procentech. Osy formátuje `useI18n()` (částky v cílové měně, počty, období podle jazyka). Koláč a prstenec s více než osmi skupinami nebo zápornou hodnotou, víc než osm řad a sloupcový graf s víc než 40 skupinami ukáže hlášku s doporučením a data jsou v tabulce. **Číslo s trendem** ukáže hodnotu, název výpočtu a řádek se šipkou a textem O 12 % více než za předchozí období 1. 11. až 30. 11.: 40, bez období hlášku, že trend potřebuje období.

| Stav | Chování |
|---|---|
| 422 `report-timeout` | Hlášení „Report trval příliš dlouho“ s detailem z API (zužte filtry nebo období) a tlačítko Spustit znovu. |
| 409 `exchange-rate-missing` | Hlášení s měnou a datem chybějícího kurzu. |
| 409 `conflict` (přepočet bez modulu fx) | Hlášení z API. |
| 429 | Odpočet do konce `Retry-After`, Spustit znovu a uložení jsou do té doby zakázané. |
| 503 `module-disabled` | „Tato část aplikace je dočasně vypnutá.“ Vypnutý modul `reports` skryje celou oblast. |
| 403 | Editor bez `crm:reports:write` nebo bez práva report měnit ukáže odmítnutí. |

**Export, odkaz, kopie a předání (R5, ADR-193, ADR-194).** Záhlaví uloženého reportu má vedle Upravit a Archivovat akce Exportovat (jen s `crm:reports:export`), Kopírovat odkaz, Vytvořit kopii (s `crm:reports:write`) a Předat vlastnictví (kdo report spravuje, správce i soukromý report neaktivního vlastníka). Pod záhlavím je oblast `role="status"`, která oznámí zkopírovaný odkaz, stažený soubor nebo předání.

- Dialog Export reportu: volba Formát souboru (Sešit pro tabulkový procesor XLSX, výchozí, nebo CSV pro další zpracování), text, že soubor obsahuje jen záznamy, které uživatel smí vidět, bez mezisoučtů, s auditem a denním limitem. U reportu s osobními údaji upozornění, že výmaz v CRM se na soubor nevztahuje, a bez `crm:reports:export_personal` vysvětlení a zakázané Stáhnout soubor. Chyby 422 `export-row-limit` a 429 v dialogu. Soubor se stáhne pod názvem z API (název reportu a den).
- Kopírovat odkaz vloží do schránky adresu reportu a oznámí, že příjemce report otevře jen tehdy, když ho smí vidět, a uvidí jen svá data.
- Vytvořit kopii založí soukromou kopii a otevře ji.
- Dialog Předat report: Nový vlastník (uživatelé s oprávněním upravovat reporty, u reportu týmu členové týmu se sdílením a správci), vysvětlení důsledku podle viditelnosti, Předat s If-Match a konfliktem 412. Po předání soukromého reportu se web vrátí na seznam.
- Seznam reportů má pro správce pohled Reporty neaktivních vlastníků (`visibility=inactive`, v API `owner_inactive=true`).

**Pevné období v editoru (R5, ADR-195).** Oddíl Období nabízí vedle relativních období volbu Pevné období od do se dvěma poli data Od a Do. Opačné pořadí ukáže chybu u pole a náhled se nespustí.

```
┌ Pipeline podle fáze ─ [Exportovat] [Kopírovat odkaz] [Vytvořit kopii] [Předat vlastnictví] [Upravit report] ┐
│ Odkaz na report je ve schránce. Příjemce ho otevře jen tehdy, když report smí vidět…                         │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
┌ Export reportu ───────────────────────────────┐
│ Formát souboru                                │
│ (•) Sešit pro tabulkový procesor (XLSX)       │
│ ( ) CSV pro další zpracování                  │
│ Soubor obsahuje jen záznamy, které smíte…     │
│                    [Zrušit] [Stáhnout soubor] │
└───────────────────────────────────────────────┘
```

### 2.21 Nástěnky (R4 a R5, ADR-190 až ADR-195)

Oblast Nástěnky (`/dashboards`) je v navigaci za Reporty se stejným oprávněním `crm:reports:read` a zapnutým modulem `reports`. Název Nástěnka je vlastní, zavedený vzor složení přehledu z uložených reportů zůstává.

**Seznam nástěnek** (`/dashboards`). Pohledy Všechny nástěnky, Moje nástěnky, Nástěnky týmu a Nástěnky firmy v URL, tabulka Název nástěnky, Počet dílů, Kdo report uvidí, Změněno. Nová nástěnka jen s `crm:reports:write`.

**Nástěnka** (`/dashboards/:id`). Záhlaví s názvem, viditelností, časem změny a popisem, akce Obnovit, Upravit nástěnku a Archivovat nástěnku (jen kdo smí měnit, potvrzení). Rozbalovací Filtr nástěnky (Období, Tým, Vlastník s volbou Já, Subjekt při více subjektech, Konkrétní záznam s výběrem druhu a hledáním) platí až tlačítkem Použít filtr a jde do adresy stránky, Výchozí filtr nástěnky ho vrátí na uložený. Díly v mřížce 12 sloupců (pod 48 rem jeden sloupec), každý s nadpisem odkazujícím na report, přepínačem Graf a Tabulka a výsledkem v podobě reportu. Díly se spouští při otevření a tlačítkem Obnovit, nejvýš dva naráz.

```
┌ Přehled obchodu ─────────────── [Obnovit] [Upravit nástěnku] [Archivovat] ┐
│ ▸ Filtr nástěnky                                                          │
├ Otevřené obchody za měsíc ┬ Pipeline podle fáze ─────────── [Graf|Tabulka]┤
│ 12                        │ ▇▇▇▇  ▇▇  ▇▇▇▇▇▇  ▇                           │
│ ▲ O 20 % více než …       │ Kvalifikace Nabídka Jednání …                 │
├ Vyhrané obchody podle měsíce ┬ Aktivity podle druhu ──────────────────────┤
```

| Stav dílu | Chování |
|---|---|
| Report nevidím nebo neexistuje | Nadpis Nedostupný report a text, že report dílu nevidíte, bez názvu reportu. |
| Report archivovaný | Text, že report dílu je archivovaný. Díl se nespouští. |
| Chybí oprávnění k údajům | Text, že k údajům reportu nemáte oprávnění. |
| Vypnutý modul zdroje | Text, že modul s daty reportu je vypnutý. |
| Filtr se nepoužil | Pod výsledkem Na tento díl se nepoužil filtr: období, subjekt. |
| 422, 409 | Hláška chyby jen v dílu a Spustit znovu, ostatní díly běží. |
| 429 | Díl počká podle Retry-After a zkusí to znovu, nejvýš dvakrát, pak hláška o limitu. |

**Odkaz, předání a pevné období (R5, ADR-194, ADR-195).** Záhlaví nástěnky má Kopírovat odkaz (adresa i s filtrem v adrese) a Předat vlastnictví se stejným dialogem jako u reportu. Filtr nástěnky nabízí v poli Období volbu Pevné období od do se dvěma povinnými poli data Od a Do, adresa nese `period=RRRR-MM-DD..RRRR-MM-DD`. Opačné pořadí ukáže u pole Do chybu a filtr se nepoužije. Seznam nástěnek má pro správce pohled Nástěnky neaktivních vlastníků.

**Editor nástěnky** (`/dashboards/new`, `/dashboards/:id/edit`). Oddíl Nástěnka (název, popis, Kdo nástěnku uvidí podle oprávnění jako u reportu, u uložené nástěnky jen informace), oddíl Díly (seznam v pořadí s Šířka Čtvrtina až Celá šířka, Výška Nízký až Nejvyšší, Období podle pole Výchozí, Období nepoužít nebo jiné pole data, ↑ ↓ a Odebrat, výběr Report jen z reportů, které uvidí každý čtenář, a Přidat díl) a oddíl Výchozí filtr. Pozice v mřížce se spočítají z pořadí po řádcích. Uložit nástěnku posílá u změny If-Match, konflikt 412 nabídne Načíst znovu a Přepsat, odmítnutí 422 ukáže důvody nad formulářem.

---

### 2.22 Konfigurace mezi prostředími (K1, ADR-211, ADR-212)

Oddíl nastavení Konfigurace (`/settings/config`) vidí držitel `crm:settings:config_export`, `crm:settings:config_import` nebo `crm:settings:admin` (schvalovatel), skryje se s vypnutým modulem `config`. Obrazovka a texty jsou vlastní, vzor přenosu sady změn s náhledem a potvrzením je běžný.

**Konfigurace** (`/settings/config`). Úvod s tím, co balíček nese a co nikdy. Stažení balíčku (`crm:settings:config_export`) uloží soubor JSON pod názvem podle dne exportu a ohlásí počet položek a vynechané druhy. Nahrání balíčku (`crm:settings:config_import`) přes výběr souboru zkontroluje, že jde o JSON s formátem balíčku, a otevře náhled. Historie importů v tabulce: Nahráno (čas a kdo), Stav, Balíček (soubor a prostředí zdroje), Rozdíl (počty přidat, změnit, archivovat, konflikty) a odkaz Otevřít.

**Náhled importu** (`/settings/config/imports/:id`). Souhrn (stav, balíček, verze API zdroje, nahráno, rozdíl, použito), vynechané položky, přepínač Jen změny a konflikty (výchozí zapnuto). Položky jako karty, konflikty první: štítek akce, název, druh, důvod, citlivá oprávnění, nepovolené změny s vysvětlením, chyby polí, zaškrtávací pole Přepsat změnu v tomto prostředí u konfliktu, který jde přepsat, a tlačítko Zobrazit změny s tabulkou Vlastnost, Teď, Po importu. Hodnoty jsou JSON konfigurace bez formátování podle jazyka, protože jde o technický rozdíl. Formulář Použití balíčku s důvodem, stavem konfliktů a upozorněním na schválení. Čekající import ukáže žadatele, důvody schválení a vypršení, žadateli stažení, jinému správci Schválit a použít a Zamítnout s komentářem.

```
┌ Náhled importu konfigurace ───────────────────────────────────────────────┐
│ Stav: Náhled · Balíček: crm-konfigurace.json (prostředí staging)          │
│ [x] Jen změny a konflikty            [Přepsat všechny konflikty změn]     │
│ ┌ Konflikt  Obor podnikání  Vlastní pole  Změněno v tomto prostředí ────┐ │
│ │ [ ] Přepsat změnu v tomto prostředí     [Zobrazit 1 změnu]            │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ ┌ Změnit  sales  Oprávnění role  Změněno ve zdroji ─────────────────────┐ │
│ │ Mění citlivá oprávnění: crm:products:cost. Schvaluje jiný správce.    │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ Použití balíčku  Důvod změny [..........]                [Použít balíček] │
└───────────────────────────────────────────────────────────────────────────┘
```

### 2.23 Integrace (I1 a I2, ADR-214 až ADR-219)

Oddíl nastavení Integrace (`/settings/integrations`) vidí držitel citlivého `crm:integrations:manage`, skryje se s vypnutým modulem `integrations`. Vzor registru aplikací s klíči a odběry událostí je běžný, názvy, texty a uspořádání jsou vlastní.

**Integrace** (`/settings/integrations`). Úvod, tabulka Integrační klienti (Název jako odkaz, Identifikátor klienta v Keycloaku, Stav, Rozsah dat, Vlastník, Naposledy použit) a formulář Registrace integračního klienta (název, identifikátor v Keycloaku, popis, vlastník, rozsah dat a zaškrtávací seznam oprávnění, který nabízí jen necitlivá oprávnění operací pro integrace).

**Detail klienta** (`/settings/integrations/:id`). Souhrn (identifikátor, stav, svázání s účtem služby, poslední použití), tlačítko Pozastavit klienta nebo Obnovit klienta s potvrzením, formulář Nastavení klienta (název, popis, vlastník, rozsah, oprávnění a Vlastní kvóty, prázdné pole znamená politiku), tabulka Spotřeba za posledních 7 dní s kvótou a Odběry webhooků (adresa zkrácená na hostitele a začátek cesty, protože cesta může nést tajný token, události, stav, poslední úspěšné doručení) s formulářem Nový odběr (adresa, popis, události jen s oprávněním klienta). Po založení se tajemství ukáže jednou v poli jen pro čtení s tlačítkem Zkopírovat tajemství a upozorněním, že ho později nikdo nezobrazí.

**Detail odběru** (`/settings/integrations/subscriptions/:id`). Souhrn (celá adresa, stav s důvodem automatického pozastavení, události, poslední úspěch, selhává od, platnost předchozího tajemství), tlačítka podle stavu (Pozastavit, Obnovit, Archivovat odběr), Vyměnit tajemství s potvrzením a jednorázovým zobrazením nového tajemství, Poslat testovací událost. Historie doručení s filtrem stavu: Událost, Vznik, Stav s důvodem přeskočení, Pokusy, Poslední výsledek (HTTP kód, kód chyby, doba) a Doručit znovu u nedoručených a doručených. Upozornění na automaticky pozastavený odběr vede sem.

```
┌ Odběr hooks.zapier.com/hooks/catch… ─────────────────────────────────────┐
│ Stav: Pozastavený automaticky · doručení trvale selhávají                │
│ [Obnovit odběr] [Archivovat odběr] [Vyměnit tajemství] [Poslat test]     │
│ Historie doručení   Stav doručení [Všechny v]                            │
│ Událost          Vznik        Stav         Pokusy  Výsledek      Akce    │
│ account.created  27. 12. 15:21 Doručeno     1      HTTP 200       [Doručit znovu] │
│ account.created  24. 12. 9:00  Nedoručeno  12      HTTP 503 (http_5xx) [Doručit znovu] │
└──────────────────────────────────────────────────────────────────────────┘
```

### 2.24 Změny pro Marketing (ADR-232 až ADR-238)

**Žádost o výmaz** (`/settings/privacy`, detail žádosti). Pod průběhem po modulech tabulka Potvrzení výmazu v dalších aplikacích (Aplikace, Potvrzení, Potvrdit do, Vymazáno v aplikaci) s úvodní nápovědou, že výmaz v CRM na potvrzení nečeká. Stav potvrzení Čeká na dokončení výmazu, Čeká na potvrzení, Potvrzeno s časem nebo Není potřeba, chybějící potvrzení po lhůtě s tučným označením po lhůtě. V seznamu žádostí nese sloupec stavu označení potvrzení po lhůtě. Bez modulu integrací nápověda, že stav potvrzení není dostupný. Tabulka je posuvná oblast s fokusem pro reflow. Sloupec Akce: u pozastaveného klienta (štítek pozastavený klient) ve stavu Čeká na potvrzení vidí držitel `crm:privacy:approve` tlačítko Prominout potvrzení, které pod tabulkou otevře formulář Prominutí potvrzení výmazu klientem X s povinným výběrem Důvod prominutí (tři kódy, žádný volný text) a tlačítky Zrušit a Prominout potvrzení. Prominuté potvrzení má stav Prominuto a pod ním důvod, kdo a kdy (ADR-250). Uživateli, který klienta pozastavil, se tlačítko nenabídne a ve sloupci Akce je vysvětlení, že prominutí musí schválit jiný schvalovatel výmazu, u pozastavení bez záznamu, kdo ho provedl, vysvětlení, že prominout nejde (ADR-257). Upozornění Integrace nepotvrdila výmaz osobních údajů ve lhůtě ve zvonku vede sem (ADR-251).

**Integrace** (`/settings/integrations` a detail klienta). Formulář registrace i nastavení klienta má zaškrtávací pole Účastník výmazu osobních údajů s nápovědou. Bez oprávnění `crm:privacy:participate` ukáže chybu u pole a uložení nedovolí. Souhrn klienta uvádí, zda je účastníkem. U pozastaveného klienta souhrn uvádí Pozastavil se jménem a časem, nebo že záznam o tom, kdo klienta pozastavil, chybí (ADR-257). Výběr událostí odběru nabídne události výmazu jen účastníkovi.

**Vlastní pole** (`/settings/custom-fields`, dialog pole). Výběr Zapisuje (Uživatelé CRM nebo integrační klient, jen pro správce integrací) s nápovědou. Pole spravované integrací nemá výchozí hodnotu a zaškrtávací pole Povinné je zakázané. V tabulce polí vlastnost spravuje integrace s názvem klienta.

**Stránka kontaktu a leadu.** Podrobnosti mají Jazyk komunikace (název jazyka a kód). Pole spravované integrací má u popisku (spravuje integrace) a ve formuláři úpravy se ukáže jen jako text s nápovědou, že hodnotu spravuje integrace, bez vstupu. Formulář má výběr Jazyk komunikace (Neuvedeno a jazyky variant zpráv Marketingu, uložený jiný kód také). Pod podrobnostmi sekce Souhlasy s marketingem: účely s popiskem v jazyce uživatele, stavem (Bez souhlasu, Čeká na potvrzení, Udělen, Odvolán, Námitka) a časem změny, upozornění na blokovanou adresu, nápověda, že souhlasy spravuje Marketing. Marketing záznam nezná: věta, že žádný souhlas neeviduje. Nedostupný Marketing nebo vypnutý konektor: klidná věta Stav souhlasu není dostupný. Anonymizovaný záznam a lead viděný jen výjimkou řešitele sekci nemají.

**Průběh (časová osa).** Dialog Zapsat hovor a Zapsat schůzku má nepovinnou volbu Směr (příchozí od kontaktu, odchozí od nás) s nápovědou, že příchozí znamená odpověď a zastaví automatické e-maily Marketingu. Poznámka volbu nemá. Položka průběhu ukazuje směr v řádku metadat.

## 3. Porovnání s docs/ux/ux-ui.md

### 3.1 Ve specifikaci, v UI chybí

| ux-ui.md | Co chybí | Soubor |
|---|---|---|
| 6.4 Položky | Karta Položky s tabulkou produktů z ERP, ceníkovou a jednotkovou cenou, slevou a součtem. Upozornění na zneplatnění schválení při změně položek. Režim jen pro čtení při 503 z ERP s časem posledních dat. UI jen zamkne částku u obchodu s položkami. | `apps/web/src/features/deals/DealPage.tsx`, `apps/web/src/features/deals/DealForm.tsx` |
| 7 Právní kontrola | Náhled posuzované verze smlouvy (stažení už je v části Posuzovaná smlouva), stav obálky DocuSign, akce Odeslat k podpisu a Nahrát novou verzi v detailu podprocesu, aktualizace stavu obálky bez obnovení stránky. | `apps/web/src/features/processes/ProcessPage.tsx` |
| 6 Souhrn | Menu ⋯ a rychlé akce Zapsat hovor a Nový úkol v souhrnu. Zápis aktivit a úkolů je v pravém panelu. Změna pipeline je tlačítko v souhrnu, ne položka menu ⋯. | `apps/web/src/features/deals/DealPage.tsx`, `apps/web/src/features/activities/Timeline.tsx` |
| 6 Karty | Karta Související na stránce kontaktu, leadu a obchodu. Karta Historie na firmě, kontaktu a leadu. | `apps/web/src/features/contacts/ContactPage.tsx`, `apps/web/src/features/leads/LeadPage.tsx`, `apps/web/src/features/accounts/AccountPage.tsx` |
| 6 Pole jiného systému | Štítek zdroje u IČO a DIČ po spárování s ERP. Souhrn firmy ukazuje jen Spárováno s ERP. | `apps/web/src/features/accounts/AccountPage.tsx` |
| 6.2 Průběh | Otevření plného těla e-mailu s `crm:mail:body` a auditem. Průběh ukazuje jen úryvek. | `apps/web/src/features/activities/Timeline.tsx` |
| 5 Ikony stavu | 🔒 zámek výmazu a ⚠ nesplněná brána nebo zneplatněné schválení v řádcích pohledů. V seznamech je jen ⏸ u obchodu a ⚠ u lhůty leadu. | `apps/web/src/features/deals/DealsView.tsx`, `apps/web/src/features/leads/LeadsView.tsx` |
| 5 Pohledy | Výchozí pohled Můj tým a Nedávno zobrazené jako pohled. Výchozí pohledy jsou jen u Obchodů a Leadů, což odpovídá ADR-121 pro F1. | `apps/web/src/features/deals/DealsView.tsx`, `apps/web/src/features/leads/LeadsView.tsx` |
| 5 Stránkování | Načítání další stránky při posunu na konec. UI má tlačítko Načíst další. | `apps/web/src/features/deals/DealsView.tsx` a ostatní pohledy |
| 9 tabulka, 503 | Tlačítko opakování a režim jen pro čtení při 503. `ProblemAlert` umí `onRetry`, ale žádná obrazovka ho nepředává. | `apps/web/src/components/ProblemAlert.tsx` |
| 9 tabulka, 401 | Uchování rozepsané změny při novém přihlášení. | `apps/web/src/main.tsx` |
| 8 Potvrzovací dialog | Potvrzení u schválení výmazu. Tlačítko Schválit výmaz odešle rozhodnutí hned. Zrušení podprocesu má dialog s povinným důvodem, který jako potvrzení slouží. | `apps/web/src/features/settings/PrivacyPage.tsx` |
| 7 Ke zpracování | Upozornění při otevření úkolu mimo rozsah dat. Text o auditu je v detailu podprocesu vždy a karty se neskrývají podle rozsahu, detail podprocesu žádné karty nemá. | `apps/web/src/features/processes/ProcessPage.tsx` |
| 7 Schválení slevy | Rozlišení, kterou podmínkou úroveň vznikla. Neukazuje se nikomu, takže pravidlo ADR-81 o skrytí bez `crm:products:cost` není potřeba. | `apps/web/src/features/processes/ProcessPage.tsx` |
| 12 Obecně | Důvod změny u pipeline, definic podprocesů, pravidel slev, číselníků a jazyků. Kontrakt v1.21 ve schématech `PipelineWrite`, `ProcessDefinitionWrite` a `DiscountRuleWrite` pole reason nemá, rozpor je tedy mezi ux-ui.md a kontraktem. | `apps/web/src/features/settings/PipelinesPage.tsx`, `docs/api/crm-openapi-v1.21.yaml` |
| 12 Pipeline | Přetahování pořadí fází. Editor má šipky nahoru a dolů. | `apps/web/src/features/settings/PipelinesPage.tsx` |
| 12 Schránky | Zapnutí synchronizace M365 v nastavení. Sekce Náhled e-mailů řeší jen náhled metadat podřízených. | `apps/web/src/features/settings/MailVisibilityPage.tsx` |
| 3 Telefon | Režim jen čtení a rychlé akce na telefonu. Rozvržení se na úzkém displeji jen přeskládá, všechny akce zůstávají. | `apps/web/src/app/Shell.module.css` |
| 3 Navigace | Sbalení na ikony. Sbalená navigace ukazuje první dvě písmena názvu. | `apps/web/src/app/Shell.tsx` |
| 14 Hustota | Hustota jako volba v profilu uživatele na serveru. Je v `localStorage` prohlížeče. | `apps/web/src/features/profile/density.ts` |
| 11 Vypnutí zkratek | Volba v nastavení profilu. Je v dialogu Klávesové zkratky a drží ji `localStorage`, protože kontrakt pole nemá. | `apps/web/src/features/shortcuts/shortcuts.ts` |
| 11 Zkratka / | Hledání v pohledu Obchody a Leady. Tyto pohledy pole hledání nemají, / funguje jen u Firem a Kontaktů. | `apps/web/src/features/deals/DealsView.tsx`, `apps/web/src/features/leads/LeadsView.tsx` |
| 6 Úpravy | Úprava přímo v poli. UI přepne celou kartu Podrobnosti do formuláře tlačítkem Upravit, uložení je jedno pro celý formulář, jak specifikace požaduje. | `apps/web/src/features/deals/DealPage.tsx`, `apps/web/src/features/contacts/ContactPage.tsx` |
| 6.2 Úkoly | Panel Úkoly na stránce kontaktu. Kontakt má jen Aktivity. | `apps/web/src/features/contacts/ContactPage.tsx` |

### 3.2 V UI navíc oproti specifikaci

| Prvek | Popis | Soubor |
|---|---|---|
| Obrazovka Duplicity | Fronta shod s rozhodnutím Sloučit nebo Propojit a volbou přeživšího. ux-ui.md ji nepopisuje, zmiňuje jen upozornění na duplicity při založení leadu. | `apps/web/src/features/dedupe/DuplicatesPage.tsx` |
| Příbuzné záznamy | Sekce vazeb s Propojit záznam a zrušením vazby s důvodem na firmě a kontaktu (ADR-79). ux-ui.md uvádí jen vazby u firmy. | `apps/web/src/features/links/RecordLinks.tsx` |
| Sekce Audit | Filtrovaný výpis auditu pro `crm:audit:read`. | `apps/web/src/features/settings/AuditPage.tsx` |
| Organizace, historie | Dialog historie přiřazení s ukončením platnosti. | `apps/web/src/features/settings/OrgPage.tsx` |
| Úkoly | Samostatná obrazovka Úkoly s otevřenými úkoly uživatele. ux-ui.md ji uvádí jen v navigaci. | `apps/web/src/features/tasks/TasksView.tsx` |
| Hustota zobrazení | Dialog v nabídce profilu. ux-ui.md ji uvádí jen jako pravidlo vizuálního stylu. | `apps/web/src/features/profile/DensityDialog.tsx` |
| Pruh stavů podprocesu | Detail podprocesu má pruh fází ve stylu pruhu obchodu. | `apps/web/src/features/processes/ProcessPage.tsx` |
| Lhůta první reakce | Sloupec a pruh ⚠ po lhůtě u leadu (ADR-105). | `apps/web/src/features/leads/LeadsView.tsx`, `apps/web/src/features/leads/LeadPage.tsx` |
| Tabule | Součet sloupce po měnách, tlačítko Přesunout jako alternativa tažení a ◆ u fáze s branou. | `apps/web/src/features/deals/DealsBoard.tsx` |
| Pohledy | Archivovat pohled přímo z výběru pohledu. | `apps/web/src/features/views/ViewPicker.tsx` |
| Hromadná změna vlastníka | Výpis přeskočených záznamů s důvodem. | `apps/web/src/components/BulkActions.tsx` |
| Přílohy | Nová verze dokumentu, archivace a štítek podepsáno. ux-ui.md přílohy jako obrazovku nepopisuje. | `apps/web/src/features/attachments/Attachments.tsx` |
| Import dat | Sekce nastavení se zdroji, mapováním, zkušebním a ostrým během a problémy (ADR-143). ux-ui.md import nepopisuje. | `apps/web/src/features/settings/ImportPage.tsx`, `ImportSourcePage.tsx`, `ImportRunPage.tsx` |
| Úvodní přesměrování | `/` vede na Firmy. Úvodní obrazovka ve specifikaci není. | `apps/web/src/app/App.tsx` |

### 3.3 Kde se UI a specifikace liší

| ux-ui.md | Specifikace | UI | Soubor |
|---|---|---|---|
| 2 a 3 Navigace | Firmy, Kontakty, Leady, Obchody, Úkoly, Ke zpracování (2 uvádí i Schvalování), Nastavení | Ke zpracování, Úkoly, Firmy, Kontakty, Leady, Obchody, Duplicity, Nastavení. Schvalování není samostatná oblast, je ve frontě Ke zpracování. | `apps/web/src/app/Shell.tsx` |
| 3 Nastavení v navigaci | jen s `crm:settings:admin` nebo `crm:i18n:translate` | také s `crm:privacy:request`, `crm:privacy:approve` nebo `crm:audit:read` | `apps/web/src/app/Shell.tsx` |
| 2 Průběh | název Průběh | nadpis panelu je Aktivity (`activities.title`) | `i18n/messages/cs-CZ.json`, `apps/web/src/features/activities/Timeline.tsx` |
| 2 Rychlá akce | pojem Rychlé akce v souhrnu | tlačítka bez nadpisu, jen u obchodu | `apps/web/src/features/deals/DealPage.tsx` |
| 4 Esc | Esc hledání zavře | první Esc vymaže výraz, druhý zavře | `apps/web/src/features/search/GlobalSearch.tsx` |
| 4 Výsledky | nejvýš pět na typ | počet na typ určuje API, UI limit nenastavuje | `apps/web/src/features/search/GlobalSearch.tsx` |
| 5 Pohled Obchody | přepínač [Tabule] [Seznam] u výběru pohledu | odkazy Seznam a Tabule u nadpisu, na tabuli výběr pohledu není | `apps/web/src/features/deals/DealsView.tsx` |
| 5 Nedávno zobrazené | v prohlížeči po dobu relace (ADR-125, ADR-130) | `sessionStorage`, smazání při odhlášení. ADR-130 je ve stavu navrženo. | `apps/web/src/features/search/recent.ts` |
| 6 Karty | Podrobnosti, Související, Historie, u obchodu Položky | firma Podrobnosti a Související, kontakt a lead Podrobnosti a Přílohy, obchod Podrobnosti, Historie a Přílohy | stránky v `apps/web/src/features/*/` |
| 6 Pravý panel | Podprocesy a Průběh | Podprocesy, Úkoly a Aktivity podle záznamu, vpravo až od 1280 px | `apps/web/src/components/record.module.css` |
| 6.3 Pruh stavů leadu | stavy new až converted včetně disqualified | pruh má čtyři kroky, diskvalifikace je štítek | `apps/web/src/features/leads/status.ts` |
| 6.4 Pruh fází | kliknutí na fázi nabídne přechod, výhra a prohra jako kroky | výběr označí cíl a přechod spustí tlačítko pod pruhem, uzavření je jeden krok (ADR-113) | `apps/web/src/features/deals/StageBar.tsx`, `apps/web/src/features/deals/DealPage.tsx` |
| 6.4 Značka brány | 🔒 i podle konfigurace pipeline bez přístupu k bránám | 🔒 jen nesplněná brána z API, podle konfigurace ◆ | `apps/web/src/features/deals/StageBar.tsx` |
| 6.4 Výhra a prohra | dva dialogy | jeden dialog Uzavřít obchod s volbou výsledku | `apps/web/src/features/deals/StageDialogs.tsx` |
| 7 Fronta Moje role | bez omezení oprávněním | jen s `crm:processes:write` | `apps/web/src/features/processes/WorkQueue.tsx` |
| 7 Tlačítka schválení | vlastník obchodu ani žadatel je nevidí | vidí je jen schvalovatel aktuální úrovně, což zahrnuje i pravidlo specifikace | `apps/web/src/features/processes/ProcessPage.tsx` |
| 9 412 | dialog s porovnáním | vložené hlášení nad formulářem, porovnání jen u formulářů s rozepsanými hodnotami, u firmy bez tabulky | `apps/web/src/components/ConflictAlert.tsx`, `apps/web/src/features/accounts/AccountPage.tsx` |
| 12 Nastavení | tři skupiny sekcí | plochý seznam 11 sekcí včetně Auditu a Soukromí | `apps/web/src/features/settings/SettingsLayout.tsx` |
| 12 Nadpisy | nadpis obrazovky | `h1` je Nastavení v navigaci, název sekce je `h2`, titulek karty proto nese Nastavení | `apps/web/src/features/settings/SettingsLayout.tsx`, `apps/web/src/app/useRouteFocus.ts` |
| 15 Testy | hlavní obrazovky a dialogy s axe a reflow (ADR-134) | `screens.spec.ts` kontroluje 9 rout. Stránka kontaktu, detail podprocesu, Duplicity a Nastavení v něm nejsou. `tasks.spec.ts` odkazuje na UX 6.6, který v ux-ui.md neexistuje. | `apps/web/e2e/screens.spec.ts`, `apps/web/e2e/tasks.spec.ts` |

---

## 4. Kontrola proti ADR-71 a ADR-85

**Názvy a značky.** Prohledány `apps/web` (kód, CSS, `index.html`, `demo.html`, `demo/`, `public/`, testy), `i18n/messages/cs-CZ.json`, `apps/api/src` a `docs/ux`. Výrazy Salesforce, Lightning, Chatter, Einstein, Trailhead, SLDS a SFDC se v nich nevyskytují, bez ohledu na velikost písmen. Výskyty jsou jen v projektové dokumentaci pro vývoj (`CLAUDE.md`, `docs/adr/adr-register.md`), což ADR-85 dovoluje, protože zákaz platí pro UI a dokumentaci pro uživatele.

**České vlastní názvy.** Prvky z názvosloví UX 2 mají v `cs-CZ.json` české názvy: Navigace (`shell.navigation`), Pohled (`views.picker`), Pruh fází (`deals.stage_bar`), Související (`record.tab_related`), Tabule (`deals.view_board`), Ke zpracování (`nav.work`), Podrobnosti, Historie, Přílohy, Příbuzné záznamy, Duplicity. Odchylky:

| Nález | Popis | Soubor |
|---|---|---|
| Průběh | Specifikace má Průběh, UI Aktivity. Není to cizí značka, jen jiný název. | `i18n/messages/cs-CZ.json` (`activities.title`) |
| Lišta, Souhrn, Rychlá akce | Názvy ze specifikace se v UI jako text neobjevují. Lišta a souhrn nemají viditelný nadpis. | `apps/web/src/app/Shell.tsx`, `apps/web/src/features/deals/DealPage.tsx` |
| Pipeline, Lead, Forecast | Anglické odborné výrazy v UI (Pipeline, Leady, Forecast). Nejsou to značky a ux-ui.md je sama používá. | `i18n/messages/cs-CZ.json` (`settings.pipelines`, `nav.leads`, `deals.field_forecast`) |

**Text natvrdo v kódu (ADR-96).** Jména souborů exportu CSV jsou česky přímo v kódu: `firmy.csv`, `kontakty.csv`, `leady.csv`, `obchody.csv`. V jiném jazyce se nepřeloží.

| Soubor |
|---|
| `apps/web/src/features/accounts/AccountsView.tsx` |
| `apps/web/src/features/contacts/ContactsView.tsx` |
| `apps/web/src/features/leads/LeadsView.tsx` |
| `apps/web/src/features/deals/DealsView.tsx` |

Další texty mimo katalog: zkratky kláves v `apps/web/src/features/shortcuts/ShortcutsDialog.tsx` (Ctrl+K, Esc, Enter jsou názvy kláves) a chybová zpráva startu `String(state.error)` v `apps/web/src/app/App.tsx`, která se ukáže jen při chybě mimo API.

**Vzhled.** Komponenty stojí na React Aria Components bez cizího vzhledu a na vlastních tokenech v `apps/web/src/styles/tokens.css` (paleta označená jako provizorní, systémové písmo). Ikony jsou znaky Unicode (✓ ● ○ 🔒 ◆ ⏸ ⚠ 🔔 ☎ ✉), ne převzaté sady. Cizí CSS, fonty ani obrázky v `apps/web` nejsou. Posouzení podobnosti celku obrazovky právníkem (ADR-71) zůstává otevřené.

---

## 5. Otevřené otázky z ux-ui.md sekce 16

| Otázka | Stav v kódu | Soubor |
|---|---|---|
| Vizuální návrh a logo od grafika | Neřeší. Tokeny jsou provizorní vlastní paleta se systémovým písmem, logo je text CRM z `app.title`. Tmavý režim není. | `apps/web/src/styles/tokens.css`, `apps/web/src/app/Shell.tsx` |
| Rozsah mobilního použití po F1 | Neřeší. Rozvržení má zlomy 1024 a 640 px a test reflow při 320 px, ale omezení na čtení a rychlé akce na telefonu v kódu není. | `apps/web/src/app/Shell.module.css`, `apps/web/e2e/screens.spec.ts` |
| Zda sdílené pohledy pro tým smí vytvářet i manažer, nebo jen admin | Kód řeší ve smyslu jen admin. Volbu Celý tým a úpravu pohledu týmu má jen `crm:settings:admin`, jak stanoví ADR-121. Otázka v ux-ui.md je tedy rozhodnutá ADR, ale ve specifikaci zůstala jako otevřená. | `apps/web/src/features/views/ViewPicker.tsx` |

---

## 6. Pokrytí obrazovek testy v prohlížeči

Testy Playwright v `apps/web/e2e` běží nad ukázkou `demo.html` (ADR-134).

| Obrazovka | Test |
|---|---|
| Firmy, stránka firmy, Kontakty, Leady, stránka leadu, Obchody, stránka obchodu, Úkoly, Ke zpracování | `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Moduly a funkce a dialog vypnutí modulu | `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Pracovní kalendáře, editor kalendáře, dialog svátku a dialog časového pásma v profilu | `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Import dat: mapování, zkušební běh, výsledek, ostrý běh | `import.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Kurzy měn: obrazovka, přepočet, ruční stažení a doplnění historie se stavem úlohy, graf bez porušení CSP | `screens.spec.ts`, `exchangeRates.spec.ts` a `csp.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Reporty: seznam, editor, uložený report | `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Konfigurace: oddíl s historií, náhled importu čekajícího na schválení, nahrání balíčku s detailem změn, přepsání konfliktu klávesnicí, použití se schválením a schválení jiným správcem | `screens.spec.ts` a `config.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Reporty: tvorba s filtrem přes odkaz, náhled, uložení, spuštění, rozsah dat odkazované firmy, sdílení s týmem, uložení jako nový | `reports.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Vlastní pole: správa v nastavení, formulář a detail firmy, osobní údaj kontaktu, povinné pole při založení, stránka kontaktu | `customFields.spec.ts` a `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Validační pravidla, rozložení stránek a přenos při konverzi: okamžitá chyba ve formuláři bez požadavku na API, editor pravidla se skupinou podmínek, editor rozložení s přesunem klávesnicí a přetažením, detail a formulář firmy podle rozložení role, mapování konverze | `validationRules.spec.ts` a `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| P5 a P6: mapování vlastních polí v importu, přehled porušení pravidel ve zkušebním běhu, výběr firmy hledáním a nedostupná fáze v editoru pravidla, Duplicity se sloučením vlastních polí, historie vlastních polí na detailu | `customFieldsP5P6.spec.ts` a `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Integrace: seznam klientů, detail klienta, detail odběru, založení odběru s výběrem událostí klávesnicí a jednorázovým tajemstvím, opakování nedoručeného, výměna tajemství s potvrzením | `screens.spec.ts` a `integrations.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Změny pro Marketing: potvrzení výmazu v detailu žádosti, kontakt se souhlasy, polem spravovaným integrací jen ke čtení a výběrem jazyka klávesnicí, nedostupný stav souhlasu, klient Marketing jako účastník výmazu, hovor se směrem | `marketingCrm.spec.ts` (opakováno třikrát) a `screens.spec.ts`, axe WCAG 2.2 AA a reflow 320 px |
| Globální hledání a Nedávno zobrazené | `search.spec.ts` |
| Založení leadu a konverze | `leads.spec.ts` |
| Pruh fází, brána, řazení seznamu | `deals.spec.ts` |
| Úkol na obchodu a návrat fokusu | `tasks.spec.ts` |
| Stránka kontaktu, detail podprocesu, Upozornění, Nastavení, výmaz, profil | bez testu v prohlížeči, jen testy v jsdom v `apps/web/test` |
