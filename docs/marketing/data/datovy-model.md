# Datový model Marketingu

Podle migrací v `apps/marketing-api/migrations/<modul>`. Vlastní Postgres Marketingu, schéma na modul (ADR-35, ADR-222). Cizí klíče jen do `tenants.tenants` a uvnitř schématu modulu.

## Izolace tenantů (ADR-229, ADR-241)

- Každá datová tabulka má `tenant_id NOT NULL`, RLS zapnutou a vynucenou i pro vlastníka (`FORCE`) a jedinou politiku `tenant_isolation` podle `platform.current_tenant()`.
- Tenant nastaví platforma v transakci přes `set_config('marketing.tenant_id', id, true)`. Bez něj dotaz nevrátí nic a zápis neprojde.
- `tenants.tenants` a `tenants.identities` mají RLS bez `FORCE`. Najdou je jen funkce `tenants.resolve_tenant(issuer, organization)` a `tenants.active_tenant_ids()` se `SECURITY DEFINER`.
- Migrace po každém běhu ověří izolaci (`checkTenantIsolation`) a práva aplikační role. Role nesmí být superuživatel, mít BYPASSRLS ani vlastnit tabulky.
- Aplikační role smí do `audit.log` a `consent.evidence` jen přidávat. Verze šablon `templates.template_versions` smí číst, přidávat a mazat (uchování), nikdy měnit (ADR-261).
- Pozor: migrace pod vlastníkem, která mění data v datové tabulce, musí tenanta nastavit sama, jinak kvůli `FORCE` nic nezmění.

Jediný tenant první verze `7e000000-0000-4000-8000-000000000001` (klíč `default`) zakládá migrace `tenants/0001`. Vydavatele tokenu (realm) přiřazuje tenantovi řádek v `tenants.identities`, který se zapisuje podle prostředí (`provoz/identita.md`).

## Tabulky

| Schéma.tabulka | Obsah | Osobní údaje |
|---|---|---|
| platform.outbox | zprávy pro worker, stav, pokusy, kód chyby, traceparent původce ve tvaru W3C pro odkaz stopy (ADR-323). Částečné indexy `outbox_dead` a `inbox_dead` (tenant_id, type) WHERE status = 'dead' pro ukazatel dead letter (ADR-321). Hotové položky maže úklid po `queue_retention_days` podle `done_at` s indexem `outbox_done` (tenant_id, done_at) WHERE status = 'done', dead a pending nikdy (ADR-328) | ne, jen id |
| platform.inbox | tenká doručení CRM a normalizované události poskytovatele, `sender_event_id` jedinečné. Stav done a ignored maže úklid po `queue_retention_days` podle `processed_at` s indexem `inbox_processed`, do té doby drží deduplikaci odesílatele (ADR-328) | ne, jen id |
| platform.job_runs | plán úloh po tenantech s lease | ne |
| platform.schema_migrations, platform.environment | historie migrací a značka prostředí | ne |
| tenants.tenants, tenants.identities | registr tenantů a vydavatelů tokenů | ne |
| settings.policies, settings.policy_state | hodnoty politik a verze pro If-Match | ne |
| settings.allowed_origins | povolené původy formulářů | ne |
| settings.sender_identity | identifikace odesílatele pro patičku obchodního sdělení: obchodní firma, sídlo, registrační údaje (ADR-260) | ne, údaje firmy |
| templates.templates | šablony: název, stav, jazyky, výchozí jazyk, platná verze | ne |
| templates.template_versions | neměnné verze obsahu jako strom bloků v JSON (ADR-258, ADR-261) | ne, obsah kampaně |
| templates.version_pins | připnutí verze kampaní nebo čekajícím testovacím odesláním, cizí klíč bez kaskády | ne |
| templates.test_sends | testovací odeslání: verze, jazyk, uživatel, stav, adresa příjemce jen do odeslání (ADR-263) | adresa uživatele do odeslání |
| audit.log | audit bez těla požadavků. Kód důvodu `reason_code` z výčtu operace a poznámka `note` do 500 znaků bez e-mailových adres a telefonních čísel jen u operací s důvodem (zastavení a obnovení hromadného odesílání, ADR-298), jinak null | id uživatele |
| audience.subscribers | adresa, otisk HMAC, jméno u odběratele bez vazby na CRM, jazyk, zdroj, odkazy na CRM, potvrzení, stav | ano, výmaz je vynuluje |
| audience.erasure_locks | zámky výmazu podle žádosti, `origin` crm (žádost v CRM) nebo marketing (žádost v Marketingu, ADR-269) | ne |
| audience.attributes | definice atributů odběratele: klíč, typ, zdroj crm (ADR-266) | ne |
| audience.subscriber_attributes | hodnota atributu z jednoho záznamu CRM (`crm_type`, `crm_id`), převedená podle typu. Smazání odběratele ji smaže kaskádou, výmaz, zrušení odkazu a nová adresa kontaktu ji odeberou | ano podle mapovaného pole, výmaz je smaže |
| consent.purposes, consent.purpose_versions | účely a verzované texty po jazycích | ne |
| consent.states | stav odběratele vůči účelu | pseudonymní id |
| consent.evidence | neměnný důkaz: akce, stav po akci, verze textu, jazyk, kanál, formulář, potvrzení, id položky deníku | pseudonymní id, bez IP a user agenta (P5) |
| consent.doi_requests | žádosti double opt-in s lhůtou a potvrzením, id zprávy | pseudonymní id |
| consent.journal_replays | položky deníku přehrané po obnově | ne |
| forms.forms | formuláře: účely, pole, původy, bez skriptu | ne |
| delivery.suppressions | potlačovací seznam jen s otiskem HMAC | otisk |
| delivery.messages | zprávy z první části, od M6 se nezapisuje (omezení druhu nejde rozšířit aditivně), data v ní nevznikla (ADR-276) | pseudonymní id |
| delivery.outgoing | fronta a evidence odchozích zpráv brány odesílání: klíč deduplikace jedinečný na tenanta, proud, druh, odběratel, účel, odkaz na záznam modulu, parametry bez osobních údajů, stav queued, sending, uncertain, sent, skipped, failed, pokusy, lease, den spotřeby, otisk adresy příjemce, id u poskytovatele, výsledek (ADR-276, ADR-277). Index `outgoing_ref` (tenant_id, kind, ref_id) slouží počtům výsledků podle záznamu modulu, například kampaně (ADR-287). Obchodní sdělení má vždy odběratele a účel (CHECK). Sloupec `traceparent` nese kontext stopy modulu, který zprávu zařadil, s kontrolou tvaru W3C (ADR-323). Stav sent, skipped a failed maže úklid po `delivery_retention_days` od poslední změny `greatest(available_at, sending_at, sent_at)` s indexem `outgoing_finished`, výsledky zpráv s odkazem se ve stejném příkazu přičtou do `delivery.outgoing_summaries` (ADR-328) | pseudonymní id a otisk, výmaz otisk vynuluje |
| delivery.outgoing_summaries | souhrn výsledků smazaných zpráv pro přehled kampaně: druh, odkaz, výsledek (delivered, bounced, complained, rejected) a počet, bez odběratele, adresy a id zprávy (ADR-328) | ne |
| delivery.events | normalizované události poskytovatele jen s kódy, id události jedinečné na tenanta (ADR-275). Úklid po `delivery_retention_days` podle `occurred_at`, index `events_occurred` (ADR-328) | ne |
| delivery.daily_usage | denní spotřeba odeslání po proudech podle dne v pásmu tenanta (ADR-163 bod 5) | ne |
| delivery.warmup | stav hromadného proudu (active, slowed, paused) s důvodem, den nahřívání, okno a míry reputace, verze pro If-Match (ADR-278) | id uživatele změny |
| delivery.sender_domains | poslední kontrola odesílacích domén u poskytovatele po proudech (ADR-279) | ne |
| delivery.doi_daily, delivery.soft_bounces | denní strop potvrzení a dočasné odrazy podle otisku. Úklid čítačů starších než předevčírem (index `doi_daily_day`) a odrazů po `soft_bounce_window_days` (index `soft_bounces_occurred`, ADR-328) | otisk |
| delivery.sending_gate | blokace odesílání po obnově | ne |
| privacy.erasures | provedené výmazy z CRM a přehrání deníku s počty a id položky deníku | pseudonymní id |
| privacy.erasure_requests | žádosti o výmaz odběratele bez vazby na CRM: stav pending, completed, rejected, withdrawn, kód důvodu, žadatel, lhůta `due_at`, rozhodnutí, kód zamítnutí, počty a id položky deníku. Schvaluje jiný uživatel než žadatel (omezení CHECK), nejvýš jedna čekající žádost na odběratele (unikátní index) | pseudonymní id a id uživatelů |
| crm_connector.records | kopie kmenových údajů kontaktů a leadů jen pro čtení s `record_version` | ano, výmaz kopii smaže |
| crm_connector.sync_state | `updated_since` a výsledek rekonciliace kontaktů, leadů a oznámení výmazu | ne |
| crm_connector.erasure_requests | oznámení výmazu z CRM (id žádosti, zahrnuté záznamy jen jako id), stav a počty | pseudonymní id |
| crm_connector.field_catalog | katalog polí kontaktu a leadu z CRM s posouzením osobních údajů a převodů, čas načtení a kód chyby (ADR-265) | ne, jen metadata polí |
| crm_connector.field_mappings | mapování pole CRM na atribut: entita, pole, typ pole v CRM, klíč a typ atributu, měna, popisek, účely, příznak osobního údaje, stav a verze (ADR-266). Aktivní pole entity a atribut entity jsou jedinečné | ne |
| crm_connector.mapping_warnings | poslední nepřevedená hodnota podle mapování a záznamu CRM jen s kódem (ADR-267) | pseudonymní id záznamu, bez hodnoty |
| crm_connector.mapping_previews | náhledy dopadu mapování jen s počty (ADR-267) | ne |
| segments.segments | segmenty: název, popis, podmínka jazyka podmínek jako strom JSON bez hodnot osobních údajů, stav, verze (ADR-282, ADR-284) | ne, podmínka osobní údaj jen testuje na prázdnou hodnotu |
| campaigns.campaigns | kampaně: stav, šablona a připnutá verze, segment, účel souhlasu, okamžik odeslání v UTC, zadaný místní čas a pásmo, čas snímku a dokončení, kód selhání, počty vynechaných při snímku, pokusy o snímek (ADR-285, ADR-286) | ne |
| campaigns.recipients | snímek příjemců: id odběratele, stav queued, sent, skipped, failed, cancelled, důvod vynechání, id zprávy u poskytovatele a čas odeslání. Id příjemce je id zprávy ve frontě `delivery.outgoing` (druh `campaigns.message`, `ref_id` je id kampaně). Bez adresy a obsahu (ADR-286, ADR-289) | pseudonymní id |
| tracking.messages | měřená zpráva: id zprávy v bráně odesílání, odběratel (null po odpojení), druh a kampaň, čas složení, čas shrnutí. Vzniká jen u příjemce se souhlasem s měřením (ADR-292, ADR-295) | pseudonymní id odběratele do odpojení |
| tracking.links | cíl odkazu zprávy podle pořadí, jen https do 2000 znaků, id odkazu z šablony. Přesměrování jde jen sem (ADR-293) | ne, adresy odkazů šablona neskládá z proměnných |
| tracking.events | událost otevření nebo kliku s pořadím odkazu, označením human, machine nebo suspected_bot a kódy signálů. Bez IP adresy a user agenta (ADR-294) | pseudonymní id odběratele, smaže se odvoláním, výmazem a uchováním |
| tracking.summaries | počty na kampaň po odpojení zpráv: zprávy, otevření celkem, unikátní a strojová, kliky celkem, unikátní a podezřelé (ADR-296) | ne |
| crm_connector.attribute_recalculations | přepočty atributů se stavem, počty a kódem chyby, nejvýš jeden rozpracovaný na tenanta (ADR-268) | ne |
| crm_connector.users | aktivní uživatelé CRM z GET /v1/users jen s id a pracovní adresou pro Reply-To na vlastníka v e-mailech řad, neaktivní zmizí při dalším načtení (ADR-306) | pracovní adresa zaměstnance |
| templates.sequence_pins | verze šablon připnuté publikovanými verzemi řad, `ref_id` je id verze řady, cizí klíč bez kaskády (ADR-301) | ne |
| sequences.sequences | řady: název, popis, stav draft, active, paused, archived, koncept definice jako strom JSON, poslední publikovaná verze, čas pozastavení, verze záznamu (ADR-300, ADR-301, ADR-304) | ne |
| sequences.versions | neměnné publikované verze s definicí s připnutými verzemi šablon, účelem a druhem spouštěče, aplikační role jen čte a přidává (ADR-301) | ne |
| sequences.runs | běhy odběratelů: verze řady, id odběratele, účel, spouštěč, stav active, completed, stopped, aktuální krok a jeho stav, splatnost `due_at` a odložená splatnost při pozastavení, lease, pokusy, důvod konce. Aktivní běh odběratele v řadě je nejvýš jeden (jedinečný index), index `runs_due` nese frontu plánovače kroků (ADR-302 až ADR-304) | pseudonymní id |
| sequences.run_steps | historie kroků jen pro přidávání do M10: id běhu a kroku, výsledek, kód důvodu, čas, bez adres a obsahu (ADR-305). Od M11 se jen čte | ne |
| sequences.step_log | historie kroků jen pro přidávání od M11 se stejnými sloupci a klíčem jako run_steps, druh a výsledek s kontrolou tvaru kódu místo výčtu kvůli kroku Zápis skóre (ADR-315) | ne |
| sequences.segment_members | členové segmentu spouštěče při posledním vyhodnocení, výmaz je smaže (ADR-302) | pseudonymní id |
| sequences.segment_checks | poslední vyhodnocení segmentu spouštěče a jeho segment (ADR-302) | ne |
| scoring.rules | pravidla bodů: název, popis, událost, definice jako JSON (filtr, podmínka, body, strop), stav active, archived, verze záznamu (ADR-310) | ne |
| scoring.scores | skóre odběratele: přesná hodnota a čas přepočtu, celé skóre pro segmenty, čas poslední výhry obchodu, stav předání (none, pending, done, blocked, failed) s kódem, pořadím předání a časy, odkaz na záznam CRM z předání, skóre zapsané v CRM a příznak čekajícího zápisu. Index `scores_decay` pro denní rozpad (ADR-311, ADR-313) | pseudonymní id |
| scoring.history | historie bodů: id odběratele, zdroj, id pravidla nebo řady, body, příznak stropu, klíč idempotence zdroje s jedinečným indexem, čas. Bez zprávy, odkazu a adresy. Aplikační role nesmí měnit (ADR-312) | pseudonymní id |
| scoring.recalculations | přepočty skóre: stav, kdo a kdy spustil, počty odběratelů, změn a předání, jedinečný index jednoho běžícího (ADR-311) | ne |

## Segmenty a kampaně (ADR-282 až ADR-289)

Podmínka segmentu se vyhodnocuje dotazem nad `audience.subscribers s` přes `AudiencePort.selectSegment` a `countSegment`. Hodnotu každého pole dává modul, který data vlastní, jako jsonb výraz nad řádkem odběratele: `audience` údaje odběratele a `audience.subscriber_attributes` (kontakt před leadem), `consent` stav z `consent.states` (bez řádku `none`), `delivery` potlačení podle otisku a `campaigns` počet a čas odeslaných kampaní z `campaigns.recipients`. Překlad je v `platform/segment-sql.ts`. Snímek kampaně běží v transakci REPEATABLE READ a vkládá příjemce po stránkách podle id. Index `recipients_subscriber_sent` slouží počítaným polím zapojení, `campaigns_due` úloze odesílání.

## Měření (ADR-292 až ADR-297)

Composer kampaní a řad (`sequences.email`, `ref_id` je id řady) u příjemce se souhlasem s měřením založí `tracking.messages` a `tracking.links` v transakci složení zprávy. Když zpráva nakonec neodejde, vyrovnání výsledku záznam smaže. Událost zamkne řádek zprávy (`FOR UPDATE`), aby rozpoznání hromadného klikání skenerem viděl předchozí kliky. Odpojení (odvolání souhlasu, výmaz, uchování) přičte počty zprávy do `tracking.summaries`, smaže její události a nastaví `subscriber_id` na null a `summarized_at`. Omezení `(summarized_at IS NULL) = (subscriber_id IS NOT NULL)` drží obojí spolu. Přehled kampaně sečte živé události neshrnutých zpráv a souhrn. Pole segmentu `clicks_30d`, `last_click_at` a `last_open_at` čtou jen lidské události přes index `events_subscriber_human`. Shrnuté zprávy po `tracking_link_retention_days` úloha smaže, cíle odkazů a události padají kaskádou.

## Automatické řady (ADR-300 až ADR-309)

Plánovač kroků bere splatné běhy materializovanou CTE se SKIP LOCKED nad částečným indexem `runs_due (tenant_id, due_at) WHERE status = 'active' AND due_at IS NOT NULL`, nastaví `lease_until` a krok zpracuje v transakci. E-mail kroku je zpráva `sequences.email` ve frontě `delivery.outgoing` s `dedupe_key` `sequences.email:<id běhu>:<id kroku>` a `ref_id` id běhu, výsledek zapíše brána přes `settle`. Zápis do CRM běží mimo transakci ve stavu `crm_pending` pod leasem. Pozastavení řady přesune `due_at` do `paused_due_at`. Stropy zpráv na odběratele počítá brána nad indexem `outgoing_subscriber_recent (tenant_id, subscriber_id, sending_at)` pro obchodní sdělení na cestě nebo odeslaná (ADR-309).

## Skórování (ADR-310 až ADR-315)

Body přičte `apply` v transakci zdroje: řádek `scoring.scores` se zamkne (`FOR UPDATE`), záznamy historie se vloží s `ON CONFLICT DO NOTHING` podle klíče idempotence a hodnota se rozpadne do okamžiku přičtení (`value * 0.5^(uplynulý čas / poločas) + body`, nejméně nula). Dosažení `mql_threshold` ve stavu none přepne stav na pending a zařadí `scoring.handover`. Denní rozpad bere řádky s `value_at` starším než den materializovanou CTE se SKIP LOCKED a `UPDATE ... FROM`. Pole segmentu `score`, `score_handover` a `crm_won_at` čtou `scoring.scores` poddotazem podle id odběratele, chybějící řádek je 0, none a prázdné. Výmaz smaže řádky skóre i historie odběratele.

## Stav souhlasu

`none` bez řádku, `pending` po žádosti z formuláře, `granted` po potvrzení nebo v centru preferencí, `withdrawn` po odvolání nebo odhlášení u účelu se souhlasem, `objected` po odhlášení u účelu s výjimkou pro vlastní zákazníky. Přechody jsou v `consent/states.ts` (`nextState`).

## Atributy z CRM (ADR-265 až ADR-268)

Konektor CRM při uplatnění záznamu z webhooku nebo rekonciliace převede pole podle aktivních mapování entity (`crm_connector/mapping.ts`) a zapíše hodnoty přes `AudiencePort.setCrmAttributes`. Stejná verze záznamu se zahazuje, proto nové mapování platí až od další změny záznamu. Přepočet (`replaceAll`) zapíše hodnoty aktivních mapování a odebere ostatní hodnoty záznamu. Nepřevedená hodnota atribut odebere a zapíše varování s kódem. Odběratel propojený s kontaktem i leadem má hodnotu z kontaktu.
