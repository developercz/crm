#!/bin/bash
# Lokální databáze Marketingu: vlastník schémat marketing_owner pro migrace a aplikační role marketing_app bez práv
# ke schématu a bez BYPASSRLS (ADR-131, ADR-229). Hesla dosadí compose z .env.marketing.local.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<SQL
CREATE ROLE marketing_owner LOGIN PASSWORD '${MK_OWNER_DB_PASSWORD}';
CREATE ROLE marketing_app LOGIN PASSWORD '${MK_APP_DB_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE marketing OWNER marketing_owner;
SQL
