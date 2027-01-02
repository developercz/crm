# Automatické řady v provozu

Engine řad Marketingu (ADR-228, ADR-300 až ADR-309). Jediný engine řad v produktu, úkol A6 v CRM se ruší.

## Jak engine běží

- Proces worker má smyčku `sequences.steps`, která každou sekundu zabere nejvýš `SEQUENCE_STEP_BATCH` (výchozí 50, 1 až 500) splatných běhů na tenanta. Výběr je materializovaná CTE se `FOR UPDATE SKIP LOCKED` nad indexem `runs_due`, běh dostane lease na 120 sekund. Více podů workeru se nepřekrývá.
- E-mail kroku jde do brány odesílání jako `sequences.email` s klíčem deduplikace `sequences.email:<id běhu>:<id kroku>`. Běh pak čeká na výsledek od brány. Nahřívání, kvóty, blokace po obnově a reputace platí stejně jako pro kampaně (`doruceni.md`).
- Úkol a poznámka v CRM se zapisují mimo transakci s `Idempotency-Key` `marketing-sequence-<id běhu>-<id kroku>`. Nedostupné CRM se opakuje s odstupem až 1 hodina nebo podle Retry-After, po `sequence_crm_step_timeout_hours` krok skončí kódem `crm_timeout` a řada pokračuje.
- Krok Zápis skóre přičte body skóre s klíčem z id běhu a kroku, dosažení prahu spustí předání do CRM (`skore.md`, ADR-315). Předání zastaví běhy odběratele s důvodem handed_over, vynulování skóre diskvalifikací s důvodem lead_status. Úkol z kroku jde bez leadu ke kontaktu.
- Historie kroků se od M11 zapisuje do `sequences.step_log`, starší záznamy zůstávají v `sequences.run_steps` a detail běhu i historie řady čtou obě tabulky.
- Úloha `sequences.segment_entry` po `sequence_segment_check_minutes` vyhodnotí segmenty spouštěčů. Vypršený čas dotazu (`segment_statement_timeout_ms`) nebo konflikt souběhu jen odloží vyhodnocení do dalšího běhu.
- Úloha `crm_connector.users` po `crm_users_refresh_minutes` načte aktivní uživatele CRM pro Reply-To. Bez oprávnění `crm:users:read` úloha selhává s kódem `crm_403` a e-maily odchází bez Reply-To.

## Politiky

| Politika | Výchozí | Význam |
|---|---|---|
| `sequence_send_window` | pondělí až pátek 8:00 až 18:00 v pásmu tenanta | okno odesílání e-mailů řad, konec musí být po začátku, `24:00` je půlnoc |
| `subscriber_max_messages_per_day` | 2 | strop obchodních sdělení na odběratele za 24 hodin napříč řadami a kampaněmi, null vypne |
| `subscriber_max_messages_per_week` | 5 | totéž za 7 dní |
| `sequence_max_steps` | 50 | kroky řady včetně větví |
| `sequences_max_active` | 100 | aktivní a pozastavené řady |
| `sequence_crm_step_timeout_hours` | 72 | lhůta opakování zápisu do CRM |
| `sequence_segment_check_minutes` | 15 | interval vstupu do segmentu |
| `sequence_segment_batch_size` | 500 | stránka vyhodnocení segmentu |
| `crm_users_refresh_minutes` | 60 | načtení uživatelů CRM |

Strop zpráv zprávu neodloží navždy, brána ji vrátí do fronty na okamžik, kdy se okno uvolní (`last_error_code` `frequency_cap`). Metrika `marketing_delivery_frequency_capped_total` podle okna day a week ukazuje, kolik zpráv strop zdržel. Trvale vysoký počet znamená příliš mnoho kampaní a řad na tytéž odběratele, ne chybu.

## Zastavení a kontroly

Odhlášení, odvolání souhlasu s účelem řady, potlačení, zámek výmazu, výmaz a předání obchodníkovi ukončí běh v transakci změny. Brána odesílání stejné kontroly dělá těsně před odesláním a engine před každým krokem. Pozastavení řady (`POST /v1/sequences/{id}/pause`) zastaví nové vstupy, běhy čekají a e-maily řady ve frontě brány se odkládají po 5 minutách s kódem `sequence_paused`. Archivace zastaví běhy natrvalo.

## Diagnostika

- Běh stojí: `SELECT step_id, step_state, due_at, lease_until, attempts FROM sequences.runs WHERE id = ...` v transakci s tenantem. Stav `waiting_delivery` čeká na výsledek zprávy v `delivery.outgoing` (`ref_id` je id běhu), `crm_pending` na zápis do CRM.
- Zpoždění plánovače: `marketing_sequence_steps_due` (splatné kroky a stáří nejstaršího), `marketing_sequence_steps_total` podle druhu a výsledku a `marketing_sequence_runs_total` podle události a důvodu konce. Alert MarketingSequenceStepsDelayed níže.
- Chyba zpracování běhu se neztratí: běh dostane splatnost za 5 minut a log `chyba zpracování běhu řady` s typem chyby bez údajů odběratele.

## Runbooky alertů

### MarketingSequenceStepsDelayed

**Příčina.** Splatné kroky běhů řad čekají na plánovač déle než 15 minut. Plánovač stojí, průchod je pomalý (velký počet splatných běhů najednou, například po vstupu velkého segmentu) nebo zpracování běhů opakovaně selhává. Běhy čekající na okno odesílání, na čas nebo na událost mají splatnost v budoucnu a do zpoždění se nepočítají.

**Diagnostika.** `marketing_sequence_steps_due` podle `measure` (count a oldest_seconds), `MarketingWorkerStalled` pro smyčku `sequences.steps`, `marketing_worker_loop_duration_seconds{loop="sequences.steps"}`, log `chyba zpracování běhu řady`. Rozložení splatných běhů `SELECT sequence_id, step_state, count(*) FROM sequences.runs WHERE status = 'active' AND due_at <= now() GROUP BY 1, 2`.

**Postup.** Zastavený plánovač podle `provoz.md#marketingworkerstalled`. Velký počet splatných běhů zpracuje plánovač postupně po `SEQUENCE_STEP_BATCH` za sekundu na pod. Při trvalé zátěži zvýšit `SEQUENCE_STEP_BATCH` (nejvýš 500) nebo přidat pod workeru, výběr se dělí přes SKIP LOCKED. Opakovanou chybu jedné řady řešit pozastavením řady a opravou definice.

## Měření v e-mailech řad

Composer `sequences.email` doplní pixel a osobní přesměrování stejně jako composer kampaní jen u příjemce se souhlasem s měřením v okamžiku složení (`TrackingPort.begin`, který čte `ConsentPort.mayTrack`). Záznam v `tracking.messages` má druh `sequences.email` a `ref_id` id řady. Když zpráva nakonec neodejde, vyrovnání výsledku záznam smaže. Kliky z řad se počítají do polí segmentů `clicks_30d` a `last_click_at`, postupy měření jsou v `mereni.md` (ADR-292 až ADR-297).

## Co se nedělá

Migrace běžících běhů na novou verzi řady (ADR-301 bod 3), pracovní kalendáře a svátky v okně odesílání (ADR-303), úkol v CRM ke kontaktu bez leadu (ADR-306, přijde s M11), otevření a kliky jako událost čekání nebo podmínka větvení řady.
