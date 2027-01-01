# Skórování a předání do CRM v provozu

Modul `scoring` Marketingu (ADR-230, ADR-310 až ADR-319). Skóre vlastní Marketing, do CRM ho zapisuje jen do polí spravovaných integrací (ADR-224, ADR-235).

## Jak skóre vzniká

- Body přidělují jen aktivní pravidla (`/v1/scoring/rules`, obrazovka Skórování). Bez pravidel skóre nevzniká. Pravidlo platí pro události od svého založení, úprava ani archivace už přidělené body nemění.
- Lidský klik nebo otevření zapíše modul `tracking` a zařadí zprávu `scoring.engagement` s odkladem `tracking_scanner_burst_seconds` plus 5 sekund. Teprve pak se ověří, že událost pořád existuje a je označená human. Klik skeneru nebo otevření proxy body nedostane. Klik na odkaz na doménu z `scoring_landing_domains` nebo její poddoménu je i událost `landing_visit`.
- Potvrzení přihlášení formulářem (double opt-in) a signály z CRM (změna stavu leadu, převod, vznik, výhra a prohra obchodu s propojeným hlavním kontaktem, aktivita) se vyhodnotí v transakci zpracování. Klíč idempotence je id a verze záznamu CRM, opakované doručení webhooku body nepřičte.
- Krok řady Zápis skóre přičte body s klíčem z id běhu a kroku.
- Skóre stárne podle `score_half_life_days`. Úloha `scoring.decay` každou hodinu přepočítá skóre starší než den po dávkách 500 se SKIP LOCKED.
- Skórovat nejde vymazaného odběratele a odběratele se zámkem výmazu.

## Předání do CRM

- Skóre po přičtení bodů dosáhne `mql_threshold` a odběratel ještě nebyl předán: stav předání pending a zpráva `scoring.handover`.
- Odběratel bez vazby na CRM dostane nový lead se zdrojem marketing, jménem a příjmením z formuláře, adresou, jazykem a poli skóre a stavu mql, bez vlastníka. Přidělení obchodníkovi dělá automatizace CRM. Klíč idempotence `marketing-handover-<odběratel>-<pořadí>`, opakování lead nezdvojí. Lead se hned propojí s odběratelem.
- Propojený kontakt a otevřený lead dostanou do polí skóre a stav mql přes `PATCH` s `If-Match`. Při 412 klient záznam dočte a zapíše znovu, po třech neúspěších zprávu zopakuje outbox.
- Po předání se skóre zapisuje znovu při změně aspoň o `score_crm_sync_min_delta` a při vynulování (zpráva `scoring.crm_sync`).
- Předání zastaví aktivní běhy řad odběratele s důvodem handed_over.

### Stavy a kódy

| Stav | Kód | Co dělat |
|---|---|---|
| pending | | zápis čeká ve frontě, při výpadku CRM outbox opakuje s odstupem a respektuje Retry-After |
| done | | předáno, v CRM je lead nebo stav mql |
| blocked | `crm_not_connected` | tenant nemá připojené CRM, úloha zkusí znovu po `handover_blocked_retry_hours` |
| blocked | `name_missing` | odběratel nemá příjmení, CRM lead bez něj nezaloží. Úloha zkusí znovu, až ho odběratel doplní formulářem |
| blocked | `fields_missing` | pole z `crm_score_fields` v katalogu polí CRM chybí, nespravuje je klient Marketingu nebo mají jiný typ. Přehled Skórování ukáže stav polí. Po opravě v CRM načtěte katalog (Pole z CRM) a úloha předání zopakuje |
| blocked | `no_record` | propojený záznam už v CRM není v rozsahu klienta |
| blocked | `locked`, `erased` | odběratel má zámek výmazu nebo je vymazaný, nic nedělat |
| failed | `crm_rejected` | CRM zápis trvale odmítlo (například 409 u sloučeného záznamu nebo 422 u chybějící volby mql v číselníku). Opravte v CRM a spusťte přepočet, který stav předání vyhodnotí znovu jen u stavu none |
| failed | `dead_letter` | zápis selhal po `outbox_max_attempts` pokusech. Po odstranění příčiny vraťte položku `scoring.handover` z dead letter do pending (`provoz.md`), předání doběhne |

Úloha `scoring.handover_retry` každou hodinu vrátí zablokovaná předání s kódy `crm_not_connected`, `name_missing`, `fields_missing` a `no_record` starší než `handover_blocked_retry_hours` do pending, pokud skóre prahu pořád dosahuje, jinak do none.

## Zpětná vazba z CRM

- Diskvalifikace propojeného leadu při `score_disqualified_action` reset_and_stop vynuluje skóre (záznam historie crm_disqualified), zruší stav předání, zapíše do CRM nulu a prázdný stav, pokud tam skóre bylo, a zastaví běhy řad s důvodem lead_status.
- Výhra obchodu s propojeným hlavním kontaktem vyplní pole segmentu `crm_won_at`. Výjimku pro vlastní zákazníky v kampaních neodemyká (ADR-285).
- Signály z obchodů potřebují u klienta marketing v CRM oprávnění `crm:deals:read` a odběr `deal.created` a `deal.stage_changed`. Bez nich konektor dostane 403 nebo událost nepřijde a skóre za obchody nevzniká.

## Politiky

| Politika | Výchozí | Význam |
|---|---|---|
| `mql_threshold` | 50 | práh předání, změna nikoho nepředá zpětně |
| `score_half_life_days` | 90 | poločas rozpadu bodů |
| `score_open_max_points` | 0 | nejvyšší body pravidla za otevření |
| `score_disqualified_action` | reset_and_stop | diskvalifikace vynuluje skóre a zastaví řady, none nic |
| `score_history_retention_days` | 395 | uchování historie bodů do stanoviska právníka |
| `score_crm_sync_min_delta` | 10 | změna skóre pro nový zápis do CRM po předání |
| `scoring_landing_domains` | prázdné | domény cílových stránek |
| `scoring_rules_max_active` | 50 | aktivní pravidla |
| `score_recalculations_per_day` | 1 | přepočty za den v pásmu tenanta |
| `handover_blocked_retry_hours` | 24 | nový pokus o zablokované předání |
| `crm_score_fields` | marketing_score a marketing_status | klíče polí skóre (number) a stavu (picklist s volbou mql) u kontaktu a leadu |

## Přepočet

Přepočet (Skórování, Spustit přepočet) spočítá skóre všech odběratelů z historie bodů s aktuálním poločasem a předá odběratele, kteří dosahují prahu a nebyli předáni. Přidělené body se nemění. Naráz běží jeden, po `score_recalculations_per_day` za den další vrací 409. Historie starší než `score_history_retention_days` už v přepočtu není, skóre po přepočtu proto může mírně klesnout.

## Soukromí

- Historie bodů nese jen body, zdroj a id pravidla nebo řady, nikdy zprávu, odkaz ani adresu. Detail skóre odběratele čte jen držitel `mk:scoring:read_personal` a přístup se audituje jako `scoring.viewed`.
- Výmaz odběratele smaže skóre i historii. Odvolání souhlasu s měřením smaže body z kliků, otevření a cílových stránek a skóre se spočítá z ostatních.
- Úloha `scoring.retention` maže historii starší než `score_history_retention_days`.

## Metriky

| Metrika | Štítky | K čemu |
|---|---|---|
| `marketing_scoring_points_total` | source, outcome (awarded, capped, cap_reached, duplicate) | kolik bodů pravidla přidělují a kolik zastaví strop |
| `marketing_scoring_handovers_total` | mode (create, update, none), outcome (done nebo kód) | předání a jejich zablokování |
| `marketing_scoring_crm_writes_total` | outcome (written, not_found, rejected) | zápisy polí skóre do CRM |
| `marketing_scoring_resets_total` | reason | vynulování diskvalifikací |

Dead letter předání hlásí stávající alert `MarketingDeadLetter` nad metrikou `marketing_dead_letter_items`.
