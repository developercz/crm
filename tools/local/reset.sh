#!/usr/bin/env bash
# Smaže kontejnery a data lokálního CRM (databáze, Keycloak, přílohy) a spustí prostředí znovu s čerstvými daty.
# Volby: -y bez potvrzení, --new-secrets vygeneruje nová tajemství a hesla, ostatní volby předá up.sh.
set -euo pipefail
# shellcheck source=SCRIPTDIR/common.sh
. "$(dirname "$0")/common.sh"

confirm=1
new_secrets=0
pass=()
for arg in "$@"; do
  case "$arg" in
    -y | --yes) confirm=0 ;;
    --new-secrets) new_secrets=1 ;;
    -h | --help)
      sed -n '2,3p' "$0"
      exit 0
      ;;
    *) pass+=("$arg") ;;
  esac
done

require_docker
if [ "$confirm" -eq 1 ]; then
  printf 'Smazat všechna data lokálního CRM a začít znovu? [a/N] '
  read -r answer
  case "$answer" in
    a | A | ano | y | Y) ;;
    *) fail "Zrušeno" ;;
  esac
fi

if [ -f "$ENV_FILE" ]; then
  info "Odstraňuji kontejnery lokálního prostředí"
  compose rm --stop --force -v "${LOCAL_SERVICES[@]}" local-seed >/dev/null
fi
info "Mažu svazky crm-local-pg a crm-local-s3"
for volume in crm-local-pg crm-local-s3; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    docker volume rm "$volume" >/dev/null
  fi
done
rm -f "$REALM_FILE"
if [ "$new_secrets" -eq 1 ]; then
  rm -f "$ENV_FILE"
fi

exec "$(dirname "$0")/up.sh" "${pass[@]+"${pass[@]}"}"
