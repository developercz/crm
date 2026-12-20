#!/usr/bin/env bash
# Zastaví lokální CRM. Data v databázi a úložišti zůstávají, tools/local/up.sh je znovu spustí.
set -euo pipefail
# shellcheck source=SCRIPTDIR/common.sh
. "$(dirname "$0")/common.sh"

require_docker
[ -f "$ENV_FILE" ] || fail "Chybí .env.local, lokální prostředí zřejmě nikdy neběželo"
info "Zastavuji služby ${LOCAL_SERVICES[*]}"
compose stop "${LOCAL_SERVICES[@]}"
info "Zastaveno. Data zůstala, spuštění: tools/local/up.sh"
