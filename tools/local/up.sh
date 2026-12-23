#!/usr/bin/env bash
# Spustí celé lokální CRM s přihlášením a testovacími daty (docs/provoz/lokalni-prostredi.md).
# Při prvním běhu vygeneruje tajemství do .env.local, dosadí je do realmu, sestaví image a naplní data přes API.
# Opakovaný běh data nezdvojí. Volby: --no-seed přeskočí seed, --no-build nesestavuje image znovu.
set -euo pipefail
# shellcheck source=SCRIPTDIR/common.sh
. "$(dirname "$0")/common.sh"

seed=1
build=(--build)
for arg in "$@"; do
  case "$arg" in
    --no-seed) seed=0 ;;
    --no-build) build=() ;;
    -h | --help)
      sed -n '2,4p' "$0"
      exit 0
      ;;
    *) fail "Neznámá volba $arg" ;;
  esac
done

require_docker
ensure_secrets
load_secrets
render_realm
check_ports

info "Spouštím služby ${LOCAL_SERVICES[*]}"
compose up -d ${build[@]+"${build[@]}"} "${LOCAL_SERVICES[@]}"

info "Čekám na Keycloak, API a web"
wait_healthy local-keycloak 300
wait_healthy local-api 300
wait_healthy local-web 120

if [ "$seed" -eq 1 ]; then
  info "Plním testovací data přes API"
  compose run --rm local-seed || fail "Seed selhal, výpis je výše. Po opravě stačí spustit tools/local/up.sh znovu."
fi

cat <<INFO

Lokální CRM běží.

  CRM:              $CRM_URL
  Keycloak (admin): $KEYCLOAK_URL/admin  uživatel admin, heslo LOCAL_KEYCLOAK_ADMIN_PASSWORD v .env.local
  Heslo všech testovacích uživatelů: $LOCAL_USER_PASSWORD

  alena.adminova      admin    Alena Adminová
  bohumil.spravce     admin    Bohumil Správce (druhý admin pro schválení druhou osobou)
  richard.reditel     manager  Richard Ředitel (2. úroveň schválení slevy)
  marketa.manazerova  manager  Markéta Manažerová (vedoucí týmu Prodej Praha, 1. úroveň schválení slevy)
  ondrej.obchodnik    sales    Ondřej Obchodník
  simona.prodejni     sales    Simona Prodejní
  petr.technik        sales    Petr Technik (řešitel předprodeje)
  lucie.pravnikova    sales    Lucie Právníková (fronta sales u právní kontroly)
  radek.ctenar        readonly Radek Čtenář
  vera.servisni       service  Věra Servisní

Zastavení: tools/local/down.sh   Smazání dat a nový začátek: tools/local/reset.sh
Scénáře ručního průchodu: docs/plan/testovaci-scenare-ui.md
INFO
