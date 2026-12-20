# Zneplatnění cache nastavení (ADR-136)

Cache oprávnění rolí, politik a feature flagů (ADR-137) drží každý pod v paměti. Změnu oznamuje `pg_notify` na kanálu `crm_settings` v transakci změny a každý pod ji přijme přes posluchače `SettingsListener` (`apps/api/src/platform/settings-listener.ts`). Vypnutí modulu se tak projeví ve všech podech do několika sekund.

## Provozní požadavky

- **Přímé spojení na Postgres.** LISTEN nefunguje přes PgBouncer ani jiný pooler v režimu transakcí. Dnes `deploy/` žádný pooler nemá. Kdyby se zavedl, posluchač musí dál vést přímo na Postgres (`DATABASE_URL`), jinak změny platí až po pojistné době cache.
- **Spojení navíc.** Každý pod drží jedno trvalé spojení s názvem aplikace `crm-settings-listener`, při `maxReplicas: 4` (`deploy/base/hpa.yaml`) čtyři. Počítá se do `max_connections`.
- **Start podu.** Když se posluchač při startu nepřipojí, pod nenaběhne a Kubernetes ho restartuje.
- **Ztráta spojení.** Posluchač se připojuje znovu s rostoucím odstupem do 30 s a po každém připojení zahodí cache hned. Kontrolní dotaz na `platform.settings_version` každých `SETTINGS_CHECK_SECONDS` (výchozí 30 s) zachytí ztracenou notifikaci a s časovým limitem 10 s odhalí polootevřené spojení.
- **Pojistka.** Doba platnosti cache oprávnění `PERMISSION_CACHE_SECONDS` a cache politik a flagů je 60 s. Platí jen jako pojistka pro případ, že posluchač nefunguje.

## Metriky na portu 9000

| Metrika | Typ | Význam |
|---|---|---|
| `crm_settings_listener_connected` | ukazatel | 1, když posluchač poslouchá. Trvalá 0 znamená, že změny nastavení platí až po pojistné době |
| `crm_settings_cache_invalidations_total{reason}` | čítač | zahozené cache podle důvodu: `connect` po připojení, `notify` po notifikaci, `check` po rozdílu verze z kontrolního dotazu. Rostoucí `check` znamená ztrácené notifikace |
| `crm_settings_listener_reconnects_total` | čítač | nová připojení po ztrátě spojení |

Alert na `crm_settings_listener_connected` zatím není, protože `deploy/` žádná pravidla PrometheusRule nemá. Doplnění je otevřený bod.

## Mimo rozsah

Cache textů jazykových verzí (`apps/api/src/modules/i18n/index.ts`) ADR-136 nezmiňuje a zůstává na době platnosti 60 s (otevřený bod OB-1 v zadání).

## Kill switch modulu (ADR-137)

- Modul se vypíná a zapíná v nastavení Moduly a funkce nebo přes `PUT /v1/settings/features/module.<id>` s důvodem. Moduly platform, audit, access, settings, privacy, org, i18n, inbound, core, deals, leads, processes a dedupe vypnout nejde (ADR-151, ADR-155). Problém v doménovém jádru se řeší vrácením nasazení. Vypíná se od závislých modulů a zapíná od závislostí, jinak API vrátí 409 se seznamem modulů. Příchozí webhooky se ukládají i při vypnutém konektoru a zpracují se po jeho zapnutí.
- Vypnutý modul vrací 503 `module-disabled`. Jeho handlery čekají v inboxu ve stavu `failed` s `last_error = module_disabled` a nulovým počtem pokusů, outbox je zkouší znovu po 60 s. Úlohy plánovače neběží. Výmaz osobních údajů běží dál.
- Kill switch je dočasný. Nepublikované události vypnutého modulu úklid nemaže, ale po 30 dnech už k nim nemusí existovat PITR. Po zapnutí se nahromaděné události zpracují v pořadí outboxu a úlohy poběží v nejbližším cyklu.
- Čekající položky zjistí dotaz `SELECT handler, count(*) FROM platform.inbox WHERE last_error = 'module_disabled' AND status = 'failed' GROUP BY handler`.
