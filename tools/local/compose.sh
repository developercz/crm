#!/usr/bin/env bash
# docker compose nad lokálním prostředím s tajemstvími z .env.local, například tools/local/compose.sh logs -f local-api.
# Bez --env-file by compose dosadil prázdná tajemství a znovu vytvořené kontejnery by nenaběhly.
set -euo pipefail
# shellcheck source=SCRIPTDIR/common.sh
. "$(dirname "$0")/common.sh"

require_docker
[ -f "$ENV_FILE" ] || fail "Chybí .env.local, spusťte tools/local/up.sh"
compose "$@"
