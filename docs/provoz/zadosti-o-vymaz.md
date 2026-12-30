# Žádosti o výmaz po lhůtě

Postup při alertu `CrmErasureRequestsOverdue`. Řídí se ADR-59, ADR-78, ADR-83, ADR-89, ADR-95 a ADR-122.

## Jak to funguje

Žádost o výmaz osobních údajů podává držitel `crm:privacy:request` a schvaluje jiný držitel `crm:privacy:approve` (ADR-59). Při podání dostane žádost lhůtu rozhodnutí `due_at` podle politiky `erasure_decision_due_days` (výchozí 7 dní, čte se při podání). Subjekt je od podání zamčený (ADR-83).

Úloha `privacy.decision_overdue` po lhůtě jednou publikuje `privacy.erasure_decision_overdue` a modul upozornění upozorní držitele `crm:privacy:approve` (ADR-122). Žádost zůstává ve stavu `requested`. Alert nezávisí na doručení události. Metrika `crm_erasure_requests_overdue` (gauge, bez štítků) je počet žádostí ve stavu `requested` po lhůtě čtený z databáze při každém sběru (ADR-95).

Alert `CrmErasureRequestsOverdue` (critical) se spustí hned, když je v namespace aspoň jedna taková žádost, a trvá, dokud nejsou všechny rozhodnuté nebo stažené. Severity critical, protože na žádost subjektu běží zákonná lhůta (ADR-59) a interní lhůta z politiky je jen její část. Pravidlo je v `deploy/base/prometheusrule.yaml`, jednotkové testy v `deploy/prometheus/citliva-opravneni-a-vymaz-test.yaml`.

Alert hlídá jen rozhodnutí. Selhání schválené anonymizace hlásí `privacy.erasure_failed` a dead letter odběratelů výmazu `CrmInboxDeadLetterErasure` (`docs/provoz/dead-letter-replay.md`), chybějící položku deníku výmazů `CrmErasureJournalMissing` (`docs/provoz/obnova-ze-zalohy.md`).

## Postup při alertu

1. Držitel `crm:privacy:approve` otevře Nastavení, Soukromí (`/settings/privacy`), kde výchozí filtr ukazuje žádosti čekající na rozhodnutí se sloupcem lhůty. Přes API `GET /v1/privacy/erasure-requests?status=requested`. Žádosti po lhůtě mají `due_at` v minulosti. Žádost nese kód důvodu a odkaz na tiket, ne osobní údaje.
2. Rozhodnout každou žádost: schválit, nebo zamítnout s komentářem (`POST /v1/privacy/erasure-requests/{id}/decision`). Schválení spustí nevratnou anonymizaci. Výjimky ze zákonné povinnosti uchovávat určuje právník (otevřený bod ADR-59).
3. **Rozhodnout nemůže nikdo.** Schvalovatel musí být jiný uživatel než žadatel. Když je jediný další držitel `crm:privacy:approve` nedostupný nebo neaktivní, správce Keycloaku přidělí roli admin dalšímu uživateli přes Terraform s revizí druhou osobou (ADR-90). Přidělení vyvolá alert `CrmSensitiveAccessGranted` (`docs/provoz/citliva-opravneni.md`). Pilot má mít aspoň dva adminy.
4. **Žádost je neplatná** (duplicitní, omylem podaná): žadatel ji stáhne (`POST /v1/privacy/erasure-requests/{id}/withdraw`), tím se uvolní zámek subjektu.
5. Alert trvá i po rozhodnutí: ověřit, že rozhodnutí prošlo (stav `approved`, `processing` nebo `rejected`). Hodnota metriky se počítá při každém sběru, alert skončí nejpozději po dalším vyhodnocení pravidla.
6. Opakované překročení lhůty řešit s vlastníkem procesu výmazu (počet schvalovatelů, upozornění, délka `erasure_decision_due_days`). Prodloužení politiky nepůsobí na podané žádosti.

## Chybějící potvrzení externího účastníka

Postup při alertu `CrmErasureParticipantOverdue` (warning). Řídí se ADR-225, ADR-232 a ADR-233.

Integrační klient s příznakem účastník výmazu (například Marketing) dostává události výmazu a po dokončení výmazu v CRM potvrzuje výmaz své kopie (`POST /v1/erasure-notices/{id}/confirmation`). Lhůta je čas dokončení plus politika `erasure_participant_due_hours` (výchozí 72 hodin), uložená při dokončení. Výmaz v CRM na potvrzení nečeká. Metrika `crm_erasure_participant_confirmations_overdue` (gauge bez štítků) je počet potvrzení po lhůtě z databáze, alert se spustí po 15 minutách nad nulou.

1. Nastavení, Soukromí, filtr Dokončené. Žádost s chybějícím potvrzením má ve sloupci stavu označení potvrzení po lhůtě, detail žádosti ukáže v tabulce Potvrzení výmazu v dalších aplikacích, která aplikace chybí. Přes API `GET /v1/privacy/erasure-requests/{id}` (`participants` s `overdue: true`).
2. Ověřit u vlastníka aplikace, zda události výmazu dostává: odběr webhooků klienta (Nastavení, Integrace, klient, odběry) a historie doručení. Pozastavený odběr nebo klient doručení odkládá, dead letter řeší kapitola 6 v `docs/provoz/integrace.md`.
3. Aplikace si oznámení může dohledat sama (`GET /v1/erasure-notices?confirmation_status=due`) a výmaz potvrdit. Potvrzení alert ukončí při dalším sběru.
4. Klient vyřazený z provozu potvrzení nedodá. Správce integrací ho v registru pozastaví (Nastavení, Integrace, klient, Pozastavit), klient odstraněný v Keycloaku také, protože registr klienty nemaže. Pak držitel `crm:privacy:approve` v detailu žádosti u klienta zvolí Prominout potvrzení a vybere kód důvodu: klient je vyřazený a jeho data byla zničena, výmaz potvrdil provozovatel klienta mimo CRM (doklad v evidenci správce mimo CRM s odkazem na tiket žádosti), nebo klient kopii zahrnutých záznamů nedržel. Přes API `POST /v1/privacy/erasure-requests/{id}/participants/{client_id}/waiver` s `reason_code` (ADR-250). Prominutí jde jen u stavu Čeká na potvrzení a jen u pozastaveného klienta (jinak 409), zapíše se do auditu `privacy.erasure_confirmation_waived` s id klienta a kódem důvodu a alert při dalším sběru zmizí. Volný text se nepřijímá. Prominout nesmí ten, kdo klienta pozastavil během účasti na žádosti nebo naposledy (ADR-257). Web mu tlačítko nenabídne s vysvětlením a API vrátí 403 s auditem `permission.denied` u žádosti a důvodem `separation_of_duties`, prominout musí jiný schvalovatel výmazu. Pozastavení z doby před registrem období, u kterého chybí záznam, kdo ho provedl (Integrace, detail klienta, Pozastavil), nedovolí prominout nikomu (důvod `suspender_unknown`). Pak klienta znovu aktivovat, aby výmaz potvrdil sám, nebo potvrzení nechat po lhůtě v evidenci.
5. Kromě alertu dostanou aktivní držitelé `crm:settings:admin` jednou za každé chybějící potvrzení upozornění v aplikaci Integrace nepotvrdila výmaz osobních údajů ve lhůtě, které vede na žádosti o výmaz (ADR-251). Úloha `integrations.erasure_confirmation_overdue` běží každých 5 minut, prominutá a potvrzená účast upozornění nevyvolá.
