# Uchování technických front Marketingu

Postup pro provoz úklidu technických front a úložišť Marketingu (ADR-326, ADR-328). Zásady jsou stejné jako v CRM (`docs/provoz/uchovani-front.md`).

## Co se maže a kdy

Úloha `platform.retention` běží ve workeru každých 10 minut pro každého tenanta pod lease plánovače. Maže jen položky v konečném stavu po lhůtě z aktuální hodnoty politiky tenanta, po dávkách 1 000 řádků v samostatných krátkých transakcích tenanta s RLS a nejvýš 60 sekund na tenanta za běh. Zbytek smaže další běh. Dávku vybírá materializovaná CTE s `FOR UPDATE SKIP LOCKED`, takže řádek, se kterým právě pracuje worker, dispečer brány odesílání nebo zpracování události, úklid přeskočí a nečeká na něj.

| Tabulka | Co se maže | Lhůta | Politika |
|---|---|---|---|
| `platform.outbox` | stav `done` od `done_at` | 30 dní | `queue_retention_days` |
| `platform.inbox` | stav `done` a `ignored` od `processed_at` | 30 dní | `queue_retention_days` |
| `delivery.outgoing` | stav `sent`, `skipped` a `failed` od poslední změny (největší z `available_at`, `sending_at`, `sent_at`), výsledky zpráv s odkazem se ve stejném příkazu přičtou do `delivery.outgoing_summaries` | 90 dní | `delivery_retention_days` |
| `delivery.events` | události poskytovatele od `occurred_at` | 90 dní | `delivery_retention_days` |
| `delivery.soft_bounces` | dočasné odrazy od `occurred_at` | 30 dní | `soft_bounce_window_days` |
| `delivery.doi_daily` | denní čítače potvrzovacích zpráv starší než předevčírem | 2 dny | pevná, čítač platí jen pro dnešek |

Nikdy se nemaže: položka outboxu a inboxu ve stavu `pending` a `dead`, zpráva ve stavu `queued`, `sending` a `uncertain`. Dead letter zmizí jen přehráním nebo výslovným zahozením provozním nástrojem (ADR-135).

Vlastní uchování mají mimo tuto úlohu měření (`tracking_events_retention_days`, `tracking_link_retention_days`, ADR-296), historie bodů skóre (`score_history_retention_days`), verze šablon (`template_version_retention_days`) a nepotvrzená přihlášení (`pending_subscriber_retention_days`). Běhy řad a historie kroků (`sequences.runs`, `sequences.step_log`), příjemci kampaní a audit jsou doménová historie a tato úloha je nemaže.

## Co úklid nesmí rozbít

- Deduplikace příchozích událostí: inbox drží `sender_event_id` odesílatele po `queue_retention_days`. CRM opakuje doručení webhooku nejvýš do automatického pozastavení odběru po 24 hodinách a SNS podle zásad doručení v řádu hodin. Přehrání doručení z dead letter v CRM po lhůtě zpracuje Marketing znovu, obsluhy jsou idempotentní a data dočítají přes API (ADR-25).
- Deduplikace odchozích zpráv: klíč `dedupe_key` zaniká se zprávou. Moduly zařazují zprávu v téže transakci, ve které změní stav svého záznamu (příjemce kampaně, krok běhu řady, žádost double opt-in, testovací odeslání), takže stejný klíč po lhůtě znovu nevznikne.
- Stropy zpráv na odběratele za 24 hodin a 7 dní (ADR-309) a reputace za okno nejvýš 168 hodin (ADR-278) čtou data mladší než nejkratší povolená lhůta 30 dní.
- Přehled kampaně: počty doručení, odrazů, stížností a odmítnutí se čtou z tabulky zpráv a ze souhrnu, úklid je přesouvá jedním příkazem. Souhrn nese jen druh zprávy, odkaz, výsledek a počet.
- Pozdní událost poskytovatele ke smazané zprávě se zpracuje jako `ignored` (`marketing_queue_processed_total{outcome="ignored"}`) a adresu nepotlačí, protože zpráva s otiskem adresy už neexistuje. Stížnosti a odrazy chodí v řádu minut až dnů, lhůta 90 dní to pokryje.

## Metriky

- `marketing_retention_deleted_total{kind}` počet smazaných položek podle úložiště.
- `marketing_retention_overdue_seconds{kind}` o kolik nejstarší smazatelná položka překročila lhůtu, nejhorší hodnota přes tenanty. Vystavuje jen worker (ADR-321).

## Runbooky alertů

### MarketingRetentionLagging

Nejstarší smazatelná položka úložiště je o víc než den starší než lhůta déle než hodinu. Úklid neběží, nestíhá nebo se zasekl.

1. Ověřte, že worker běží a plánovač dokončuje úlohy: `MarketingWorkerStalled` pro smyčku `scheduler`, `marketing_job_runs_total{job="platform.retention"}` podle výsledku a `platform.job_runs` s `last_error_code`.
2. Ověřte, že `marketing_retention_deleted_total` úložiště roste. Roste-li a zpoždění neklesá, úklid nestíhá přírůstek. Dávku ani rozpočet neměňte ručně, změna patří do ADR.
3. Neroste-li, hledejte dlouhou transakci, která drží zámky řádků (`pg_stat_activity` se stavem `idle in transaction`). Dávka zamčené řádky přeskočí, takže stále stejná nejstarší položka znamená trvale zamčený řádek.
4. U `delivery.outgoing` ověřte, že se neplní souhrn s chybou (log `chyba úlohy` s `job=platform.retention`). Selhaný příkaz nesmaže nic, úklid a souhrn jsou jedna operace.
5. Po odstranění příčiny alert skončí, až úklid dožene lhůtu. Nic se nemaže ručně mimo úlohu.

## Výmaz, obnova ze zálohy a deníky

- Fronty a brána odesílání nenesou adresy ani obsah zpráv, jen identifikátory a otisk adresy, který výmaz vyprázdní (`forgetHash`). Úklid do výmazu nezasahuje a výmaz na úklid nečeká.
- Po obnově ze zálohy se mohou vrátit řádky smazané po bodu obnovy, souhrn se vrátí ve stavu k témuž okamžiku, takže počty přehledu zůstanou shodné. Úklid vrácené řádky smaže při nejbližším běhu. Odesílání zůstává zablokované, dokud `restore-cli` nepřehraje deníky (`obnova-ze-zalohy.md`, ADR-243).
- Deníky souhlasů a výmazů jsou v samostatných bucketech, úklid je nečte ani nemaže.
