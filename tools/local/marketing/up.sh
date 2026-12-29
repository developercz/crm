#!/usr/bin/env bash
# Spustí lokální Marketing vedle běžícího lokálního CRM (docs/marketing/provoz/lokalni-prostredi.md).
# Předpoklad: tools/local/up.sh už běží. Skript vygeneruje tajemství do .env.marketing.local, založí v lokálním Keycloaku
# realm marketing a v realmu CRM klienty marketing-broker a marketing (zprostředkování identity a integrační klient,
# ADR-223), sestaví image a spustí procesy api, public, inbound, worker a web. Opakovaný běh nic nezdvojí.
set -euo pipefail
# shellcheck source=SCRIPTDIR/../common.sh
. "$(dirname "$0")/../common.sh"

MK_ENV="$ROOT/.env.marketing.local"
MK_COMPOSE=(docker compose --project-directory "$ROOT" -f "$ROOT/compose.yaml" -f "$ROOT/tools/local/marketing/compose.yaml" --env-file "$ENV_FILE" --env-file "$MK_ENV" --profile local --profile marketing)

require_docker
[ -f "$ENV_FILE" ] || fail "Nejdřív spusťte tools/local/up.sh, Marketing používá jeho Keycloak."
load_secrets

if [ ! -f "$MK_ENV" ]; then
  info "Generuji tajemství Marketingu do .env.marketing.local"
  key() { openssl rand -base64 32 | tr -d '\n'; }
  (
    umask 077
    {
      echo "# Tajemství lokálního Marketingu. Vygeneroval tools/local/marketing/up.sh, do gitu nepatří (ADR-30)."
      for n in MK_POSTGRES_PASSWORD MK_OWNER_DB_PASSWORD MK_APP_DB_PASSWORD MK_S3_SECRET MK_CRM_CLIENT_SECRET MK_SEED_CLIENT_SECRET MK_BROKER_CLIENT_SECRET MK_CRM_INTEGRATION_SECRET; do
        echo "$n=$(random_secret)"
      done
      echo "MK_TENANT_SECRETS={\"7e000000-0000-4000-8000-000000000001\":{\"link_keys\":[\"$(key)\"],\"email_hash_key\":\"$(key)\"}}"
    } >"$MK_ENV"
  )
fi
set -a
# shellcheck disable=SC1090
. "$MK_ENV"
set +a

render() {
  sed -e "s/__MK_CRM_CLIENT_SECRET__/$MK_CRM_CLIENT_SECRET/g" -e "s/__MK_SEED_CLIENT_SECRET__/$MK_SEED_CLIENT_SECRET/g" \
    -e "s/__MK_BROKER_CLIENT_SECRET__/$MK_BROKER_CLIENT_SECRET/g" -e "s/__MK_CRM_INTEGRATION_SECRET__/$MK_CRM_INTEGRATION_SECRET/g" \
    -e "s/__LOCAL_USER_PASSWORD__/$LOCAL_USER_PASSWORD/g" "$1"
}

info "Zakládám realm marketing a klienty v realmu CRM přes Admin API Keycloaku"
admin_token=$(curl -fsS -X POST "$KEYCLOAK_URL/realms/master/protocol/openid-connect/token" \
  --data-urlencode grant_type=password --data-urlencode client_id=admin-cli \
  --data-urlencode username=admin --data-urlencode "password=$LOCAL_KEYCLOAK_ADMIN_PASSWORD" | sed -E 's/.*"access_token":"([^"]+)".*/\1/')
auth=(-H "Authorization: Bearer $admin_token" -H "Content-Type: application/json")
render "$ROOT/tools/local/keycloak/crm-realm-marketing-clients.template.json" | curl -fsS "${auth[@]}" -X POST "$KEYCLOAK_URL/admin/realms/crm/partialImport" --data-binary @- >/dev/null
if ! curl -fsS "${auth[@]}" "$KEYCLOAK_URL/admin/realms/marketing" >/dev/null 2>&1; then
  render "$ROOT/tools/local/keycloak/marketing-realm.template.json" | curl -fsS "${auth[@]}" -X POST "$KEYCLOAK_URL/admin/realms" --data-binary @- >/dev/null
fi

info "Spouštím Marketing"
"${MK_COMPOSE[@]}" up -d --build mk-postgres mk-s3 mk-valkey mk-migrate mk-api mk-public mk-inbound mk-worker mk-web
"${MK_COMPOSE[@]}" exec -T mk-postgres psql -v ON_ERROR_STOP=1 -U marketing_owner -d marketing -c \
  "INSERT INTO tenants.identities (tenant_id, issuer) VALUES ('7e000000-0000-4000-8000-000000000001', 'http://localhost:8081/realms/marketing') ON CONFLICT DO NOTHING" >/dev/null

cat <<INFO

Lokální Marketing běží.

  Marketing:          http://localhost:8090   (marie.marketingova admin, milan.marketer, adam.analytik, heslo LOCAL_USER_PASSWORD)
  Veřejný host:       http://localhost:8091   (formuláře, potvrzení, odhlášení)
  Přihlášení účtem CRM: na přihlašovací stránce tlačítko Účet CRM (zprostředkování identity, ADR-223 bod 2).
  Roli v Marketingu propojenému uživateli přiřadí správce v administraci Keycloaku (v prostředích Terraform s revizí).

Zastavení: docker compose -f compose.yaml -f tools/local/marketing/compose.yaml --profile marketing stop
INFO
