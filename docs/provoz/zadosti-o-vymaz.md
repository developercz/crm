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
