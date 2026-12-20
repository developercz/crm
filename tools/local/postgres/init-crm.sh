#!/bin/bash
# Role a databáze lokálního prostředí při prvním startu prázdného svazku (docker-entrypoint-initdb.d).
# crm_owner vlastní databázi crm a schémata a spouští migrace, crm_app je role API bez práv ke schématu.
# Práva crm_app nastaví job migrací přes APP_DB_ROLE (ADR-131). Keycloak má vlastní databázi a roli.
set -euo pipefail

for name in CRM_OWNER_DB_PASSWORD CRM_APP_DB_PASSWORD KEYCLOAK_DB_PASSWORD; do
  if [ -z "${!name:-}" ]; then
    echo "Chybí proměnná $name, spusťte prostředí přes tools/local/up.sh" >&2
    exit 1
  fi
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$CRM_OWNER_DB_PASSWORD" -v app_pw="$CRM_APP_DB_PASSWORD" -v kc_pw="$KEYCLOAK_DB_PASSWORD" <<'SQL'
CREATE ROLE crm_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE crm_app LOGIN PASSWORD :'app_pw';
CREATE DATABASE crm OWNER crm_owner;
REVOKE ALL ON DATABASE crm FROM PUBLIC;
GRANT CONNECT ON DATABASE crm TO crm_app;
CREATE ROLE keycloak LOGIN PASSWORD :'kc_pw';
CREATE DATABASE keycloak OWNER keycloak;
REVOKE ALL ON DATABASE keycloak FROM PUBLIC;
SQL
