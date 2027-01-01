# Marketing

Samostatná aplikace pro souhlasy, formuláře, kampaně a řady (ADR-221, ADR-222). Plán a stav jsou v `docs/plan/plan-marketing.md`.

| Dokument | Obsah |
|---|---|
| `api/marketing-openapi-v0.7.yaml` | Kontrakt API Marketingu, zdroj tras, validace a oprávnění (ADR-240), verze 0.1 až 0.6 jsou historické |
| `architektura/registr-modulu.md` | Moduly, procesy, porty a pravidla hranic |
| `data/datovy-model.md` | Schémata a tabulky podle migrací, izolace tenantů |
| `bezpecnost/threat-model.md` | Hrozby a opatření |
| `ux/obrazovky.md` | Obrazovky webu Marketingu podle implementace |
| `provoz/provoz.md` | Provoz, alerty, dead letter, blokace odesílání |
| `provoz/doruceni.md` | Doručení přes Amazon SES: zřízení účtu, DNS (SPF, DKIM, DMARC, MAIL FROM), SNS, zkušební odeslání s kontrolou DKIM, rotace a runbooky alertů (ADR-272 až ADR-280) |
| `provoz/mereni.md` | Měření otevření a kliků se souhlasem, tokeny a rotace klíčů, politiky heuristik, metriky a postupy (ADR-292 až ADR-297) |
| `provoz/vymaz.md` | Výmaz odběratele bez vazby na CRM se schválením, lhůta a alert |
| `provoz/mapovani-poli.md` | Mapování polí CRM na atributy, náhled a přepočet |
| `provoz/obnova-ze-zalohy.md` | Obnova ze zálohy s deníky souhlasů a výmazů |
| `provoz/identita.md` | Realm marketing, zprostředkování identity z CRM, klienti |
| `provoz/lokalni-prostredi.md` | Lokální spuštění vedle lokálního CRM |
| `provoz/sladeni-s-crm.md` | Co sladit po sloučení změn CRM C-M1 až C-M4 |
| `provoz/schemas/` | Schémata položek deníku souhlasů a deníku výmazů |

Kód je v `apps/marketing-api` a `apps/marketing-web`, sdílené balíčky v `packages/standard-webhooks`, `packages/i18n-runtime` a `packages/email-templates` (model, kontrola a vykreslení šablon, ADR-258) a `packages/outbound-gateway` (brána odchozích volání, ADR-255, ADR-273), texty v `i18n/marketing`, nasazení v `deploy/marketing`.

Příkazy:

```
pnpm --filter @crm/marketing-api test        # TEST_DATABASE_URL, TEST_REDIS_URL, TEST_S3_ENDPOINT
pnpm --filter @crm/marketing-web test
pnpm --filter @crm/marketing-web e2e
pnpm --filter @crm/marketing-web demo        # ukázka bez backendu, http://127.0.0.1:5183/demo.html
```
