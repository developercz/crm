# Lokální Marketing

Marketing běží vedle lokálního CRM (`docs/provoz/lokalni-prostredi.md`) a sdílí jeho Keycloak. Vlastní Postgres, Valkey a úložiště deníků má zvlášť.

1. Spusťte lokální CRM: `tools/local/up.sh`.
2. Spusťte Marketing: `tools/local/marketing/up.sh`.

Skript vygeneruje tajemství do `.env.marketing.local` (do gitu nepatří), přes Admin API Keycloaku založí realm marketing a v realmu CRM klienty `marketing-broker` a `marketing`, sestaví image z `Dockerfile.marketing-api` a `Dockerfile.marketing-web`, spustí procesy a zapíše vydavatele realmu k výchozímu tenantovi.

| Adresa | Co |
|---|---|
| http://localhost:8090 | web Marketingu, přihlášení `marie.marketingova` (admin), `milan.marketer`, `adam.analytik` heslem `LOCAL_USER_PASSWORD` z `.env.local`, nebo tlačítkem Účet CRM |
| http://localhost:8091/v1/public/forms/<klíč formuláře> | hostovaný formulář, klíč je v kódu pro vložení |
| localhost:5434 | Postgres Marketingu (marketing_owner, marketing_app) |

Omezení lokálního prostředí:

- `EMAIL_TRANSPORT=memory`: potvrzovací zprávy se neodesílají. Adaptér na lokální poštovní server přijde s výběrem poskytovatele (M6).
- Webhooky CRM lokálně nedorazí, odběr CRM vyžaduje veřejnou doménu https na portu 443. Rekonciliace potřebuje filtr `updated_since` v CRM (C-M3).
- Skript a compose jsou ověřené syntakticky (`docker compose config`, `bash -n`). V kontejneru vývoje nebyl Docker, ruční průchod se spuštěnými kontejnery je potřeba udělat na počítači s Docker Desktop.

Ukázka webu bez backendu: `pnpm --filter @crm/marketing-web demo` (parametr `as=analyst` přihlásí roli jen pro čtení).
