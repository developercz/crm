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
- Volání CRM jdou přes bránu odchozích volání (systém `crm`, ADR-324). Odpověď 429 s Retry-After a hlavičky RateLimit s vyčerpanou kvótou zapíše brána jako sdílené čekání ve Valkey pro všechny pody. Další předání CRM nevolají a počkají, položka se odloží bez započítání pokusu (`marketing_queue_processed_total{outcome="deferred"}`), takže trvalé omezení kvóty předání do dead letter nepošle. Zátěžový test v `docs/marketing/data/vykon-odesilani.md`.
- Po předání se skóre zapisuje znovu při změně aspoň o `score_crm_sync_min_delta` a při vynulování (zpráva `scoring.crm_sync`).
- Předání zastaví aktivní běhy řad odběratele s důvodem handed_over.

### Stavy a kódy

| Stav | Kód | Co dělat |
|---|---|---|
| pending | | zápis čeká ve frontě, při výpadku CRM outbox opakuje s odstupem, po 429 čeká podle sdíleného Retry-After bez započítání pokusu |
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

Stav předání ukazují `marketing_scoring_handovers_open` (stav a kód), `marketing_scoring_handover_pending_oldest_seconds` a `marketing_scoring_handover_duration_seconds` (SLO předání 99 % do hodiny, `observabilita.md`). Volání CRM podle stavu jsou v `marketing_crm_requests_total`.

## Runbooky alertů

### MarketingHandoverDeadLetter

**Příčina.** Předání selhalo po `outbox_max_attempts` pokusech (stav failed, kód `dead_letter`). Typicky dlouhý výpadek CRM nebo opakované 5xx. Odpověď 429 pokus nespotřebuje, omezení kvóty samo dead letter nezpůsobí.

**Diagnostika.** `marketing_scoring_handovers_open{state="failed",code="dead_letter"}`, položky `scoring.handover` v `platform.outbox` se stavem dead a `last_error_code` (`crm_unavailable`, `crm_5xx`, `crm_token_*`). `marketing_crm_requests_total` podle stavu.

**Postup.** Po odstranění příčiny vrátit položky z dead letter do pending (`provoz.md#marketingdeadletter`). Obsluha pozná stav failed s kódem `dead_letter` a předání dokončí se stejným klíčem idempotence, lead v CRM nevznikne dvakrát.

### MarketingHandoverRejected

**Příčina.** CRM zápis trvale odmítlo (stav failed, kód `crm_rejected`), například 409 u sloučeného záznamu, 422 u chybějící volby mql v číselníku nebo 403 bez oprávnění klienta.

**Diagnostika.** Log workeru `předání do CRM odmítnuto` s kódem (`crm_409`, `crm_422`, `crm_403`). Přehled Skórování ukáže počty podle kódu a stav polí v CRM.

**Postup.** Opravit v CRM (volba mql v poli stavu, oprávnění klienta marketing, pole spravovaná integrací) a spustit přepočet skóre, který stav předání vyhodnotí znovu.

### MarketingHandoverDelayed

**Příčina.** Nejstarší čekající předání čeká déle než hodinu. CRM je nedostupné, kvóta klienta marketing v CRM nestačí objemu, nebo worker nestíhá.

**Diagnostika.** `marketing_scoring_handover_pending_oldest_seconds`, `marketing_queue_oldest_seconds{queue="outbox"}`, `marketing_crm_requests_total` podle stavu (429 kvóta, 5xx a error výpadek), `marketing_outbound_throttled_total{system="crm"}` (čekání brány na sdílený limit) a `marketing_queue_processed_total{type="scoring.handover",outcome="deferred"}`.

**Postup.** Výpadek CRM řešit v CRM, předání po obnovení doběhnou sama. Vyčerpaná kvóta: zvýšit `quota_per_minute` a `quota_burst` klienta marketing v registru integrací CRM (ADR-216) nebo počkat, předání projdou rychlostí kvóty bez ztrát. Nestíhající worker podle `provoz.md#marketingqueuebacklog`.

### MarketingHandoverBlocked

**Příčina.** Předání jsou déle než den zablokovaná s kódem `crm_not_connected` (tenant nemá připojené CRM) nebo `fields_missing` (pole skóre a stavu v CRM chybí, nespravuje je klient Marketingu nebo mají jiný typ). Úloha `scoring.handover_retry` je zkouší znovu, ale bez zásahu neprojdou.

**Diagnostika.** `marketing_scoring_handovers_open{state="blocked"}` podle kódu, přehled Skórování se stavem polí v CRM, katalog Pole z CRM.

**Postup.** `crm_not_connected`: nastavit konektor CRM tenanta (`CRM_CONNECTIONS`, tajemství `marketing/crm`). `fields_missing`: v CRM založit vlastní pole `marketing_score` (number) a `marketing_status` (picklist s volbou mql) s vlastníkem zápisu klientem marketing (ADR-235), načíst katalog Pole z CRM a počkat na hodinovou úlohu.

### MarketingCrmThrottled

**Příčina.** Víc než pětina volání CRM končí 429. Bucket integračního klienta marketing v CRM (ADR-216, výchozí 600 za minutu a kapacita 120) nestačí objemu předání, zápisů skóre, rekonciliace a kroků řad.

**Diagnostika.** `marketing_crm_requests_total` podle metody a stavu, `marketing_outbound_throttled_total{system="crm",source="remote"}`. V CRM registr integračních klientů ukáže kvóty klienta. Brána po 429 čeká sdíleně, takže trvale vysoký podíl znamená souběh více podů nebo kvótu menší než stálý objem.

**Postup.** Zvýšit `quota_per_minute` a `quota_burst` klienta marketing v CRM s revizí druhou osobou, nebo snížit objem (přepočet skóre mimo špičku). Nic se neztrácí, práce jen čeká.

