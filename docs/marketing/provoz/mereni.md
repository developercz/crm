# Měření otevření a kliků

Měření běží jen u příjemců se souhlasem s aktivním účelem typu tracking (ADR-227 bod 5, ADR-292 až ADR-297). Bez účelu typu tracking se neměří nikdo. Pixel a přesměrování obsluhuje host `marketing-public` pod `/v1/public/t/`, ingress ho pouští s ostatními veřejnými trasami. Body P2 a P5 pro právníka jsou v `docs/plan/plan-marketing.md` oddíl 19.

## Co se děje se zprávou

- Composer kampaně (`campaigns.message`) i e-mailu řady (`sequences.email`) při složení zprávy ověří souhlas s měřením. Se souhlasem přepíše odkazy https obsahu na `/v1/public/t/c/<token>`, doplní pixel `/v1/public/t/o/<token>` a uloží cíle odkazů do `tracking.links`. Bez souhlasu jde zpráva beze změny.
- Token nese jen tenanta, id zprávy a pořadí odkazu a je podepsaný klíčem odkazů tenanta (`link_keys` v `MARKETING_TENANT_SECRETS`). Rotace klíčů: nový klíč dát na první místo a starý ponechat, dokud odkazy v doručených zprávách mají fungovat (nejvýš `tracking_link_retention_days`). Odebraný klíč zneplatní přesměrování všech zpráv podepsaných jen jím (stránka 404).
- Přesměrování jde vždy na uložený cíl s `Referrer-Policy: no-referrer`. Po `tracking_link_retention_days` cíl zmizí a odkaz ukáže stránku 410.

## Politiky

| Politika | Výchozí | Význam |
|---|---|---|
| `tracking_events_retention_days` | 395 | okno zápisu událostí od složení zprávy, po něm souhrn bez identifikátorů |
| `tracking_link_retention_days` | 730 | jak dlouho přesměrování funguje |
| `tracking_scanner_window_seconds` | 30 | událost dřív po složení je strojová (`scanner_timing`) |
| `tracking_scanner_burst_links`, `tracking_scanner_burst_seconds` | 2, 2 | různé odkazy téže zprávy v okně jsou skener (`scanner_burst`) |
| `tracking_scanner_user_agent_tokens` | seznam nástrojů | části User-Agent skenerů (`scanner_user_agent`) |
| `tracking_apple_proxy_cidrs` | `17.0.0.0/8` | proxy Apple Mail Privacy Protection (`apple_proxy`) |
| `tracking_quota_per_ip_per_minute` | 120 | kvóta zápisu událostí na klíč z IP |

Seřízení heuristik: poměr signálů ukazuje `marketing_tracking_signals_total{type,signal}`. Prudký růst `scanner_timing` u kliků po změně poskytovatele nebo infrastruktury znamená pomalejší doručení, prodlužte okno až po ověření. Označení se přepočítá jen u nových událostí.

## Metriky

- `marketing_tracking_instrumented_total{kind}` zprávy s měřením
- `marketing_tracking_events_total{type,classification}` zapsané události podle označení
- `marketing_tracking_signals_total{type,signal}` signály rozpoznání
- `marketing_tracking_skipped_total{type,reason}` nezapsané události: `detached` (odvolání, výmaz, souhrn), `no_consent`, `expired`, `rate_limited`, `error`
- `marketing_tracking_rejected_total{reason}` neplatné tokeny (`invalid_token`), chybějící cíl (`expired`), cíl mimo https (`invalid_target`)
- `marketing_tracking_detached_total`, `marketing_tracking_retention_total{action}` odpojení a uchování

Metriky nenesou tenanta, odběratele, zprávu ani IP adresu.

## Postupy

- **Vysoký podíl `error` ve `marketing_tracking_skipped_total`**: zápis událostí selhává (databáze, zámky). Přesměrování a pixel fungují dál, události se ztrácí. Zkontrolujte logy procesu public (`zápis události měření selhal`, jen typ chyby) a dostupnost databáze.
- **Růst `invalid_token`**: někdo zkouší tokeny, nebo se odebral klíč odkazů tenanta. Ověřte poslední rotaci `link_keys`.
- **Odběratel tvrdí, že ho měříte bez souhlasu**: detail odběratele ukáže stav účelu měření. Odvolání souhlasu za odběratele smaže jeho události a odpojí zprávy hned v transakci (ADR-295).
- **Archivace účelu měření**: odpojení ostatních odběratelů běží přes outbox `tracking.reconcile`, dead letter řeší `provoz.md`.
