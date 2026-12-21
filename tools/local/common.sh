# Společné funkce skriptů lokálního prostředí. Načítá se přes source, sám se nespouští.
# shellcheck shell=bash

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$ROOT/.env.local"
REALM_TEMPLATE="$ROOT/tools/local/keycloak/crm-realm.template.json"
REALM_FILE="$ROOT/tools/local/.generated/crm-realm.json"
# Služby profilu local v pořadí spuštění. Testovací služby postgres a s3 se nespouští.
LOCAL_SERVICES=(local-postgres local-s3 local-redis local-keycloak local-migrate local-api local-api-egress local-web)
LOCAL_PORTS=(8080 8081 8082 5433)
CRM_URL="http://localhost:8080"
KEYCLOAK_URL="http://localhost:8081"

fail() {
  echo "Chyba: $*" >&2
  exit 1
}

info() {
  echo "==> $*"
}

compose() {
  docker compose --project-directory "$ROOT" -f "$ROOT/compose.yaml" --env-file "$ENV_FILE" --profile local --profile seed --profile tools "$@"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || fail "Docker není nainstalovaný. Nainstalujte Docker Desktop pro Mac."
  docker info >/dev/null 2>&1 || fail "Docker neběží. Spusťte Docker Desktop a zkuste to znovu."
  docker compose version >/dev/null 2>&1 || fail "Chybí docker compose v2. Aktualizujte Docker Desktop."
}

# Náhodné tajemství jen z písmen a číslic, aby šlo bezpečně dosadit do JSON i do URL databáze.
random_secret() {
  local value=""
  while [ "${#value}" -lt 32 ]; do
    value="$value$(openssl rand -base64 48 | LC_ALL=C tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${value:0:32}"
}

# Tajemství v .env.local. Klíče zapisovače a čtenáře deníku výmazů jsou oddělené od klíče příloh (ADR-148).
# LOCAL_REDIS_PASSWORD je heslo uživatele ACL crm-api v Redisu kvót (ADR-163), uživatel je v compose.yaml pevný.
SECRET_NAMES=(LOCAL_POSTGRES_PASSWORD LOCAL_CRM_OWNER_DB_PASSWORD LOCAL_CRM_APP_DB_PASSWORD LOCAL_KEYCLOAK_DB_PASSWORD
  LOCAL_KEYCLOAK_ADMIN_PASSWORD LOCAL_KEYCLOAK_SYNC_CLIENT_SECRET LOCAL_SEED_CLIENT_SECRET LOCAL_S3_SECRET_ACCESS_KEY
  LOCAL_ERASURE_JOURNAL_WRITER_SECRET LOCAL_ERASURE_JOURNAL_READER_SECRET LOCAL_REDIS_PASSWORD LOCAL_USER_PASSWORD)

# Při prvním běhu vygeneruje .env.local s tajemstvími. Existující hodnoty se nemění, chybějící tajemství
# (například po přidání nového v novější verzi skriptu) se doplní na konec souboru (ADR-30, tajemství nikdy v gitu).
ensure_secrets() {
  command -v openssl >/dev/null 2>&1 || fail "Chybí openssl pro generování hesel."
  local name value missing=()
  if [ ! -f "$ENV_FILE" ]; then
    info "Generuji tajemství do .env.local"
    (
      umask 077
      echo "# Tajemství lokálního prostředí CRM. Vygeneroval tools/local/up.sh, do gitu nepatří (ADR-30)." >"$ENV_FILE"
    )
  fi
  for name in "${SECRET_NAMES[@]}"; do
    grep -q "^$name=." "$ENV_FILE" || missing+=("$name")
  done
  [ "${#missing[@]}" -gt 0 ] || return 0
  if [ "$(wc -l <"$ENV_FILE")" -gt 1 ]; then
    info "Doplňuji do .env.local chybějící tajemství ${missing[*]}"
  fi
  for name in "${missing[@]}"; do
    if [ "$name" = LOCAL_USER_PASSWORD ]; then
      value="$(random_secret | cut -c1-16)"
    else
      value="$(random_secret)"
    fi
    echo "$name=$value" >>"$ENV_FILE"
  done
}

load_secrets() {
  [ -f "$ENV_FILE" ] || fail "Chybí .env.local, spusťte tools/local/up.sh"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  local name
  for name in "${SECRET_NAMES[@]}"; do
    [ -n "${!name:-}" ] || fail "V .env.local chybí $name. Spusťte tools/local/up.sh, který chybějící tajemství doplní."
  done
}

# Realm crm ze šablony v gitu s dosazenými tajemstvími. Výsledek je jen v tools/local/.generated, mimo git.
render_realm() {
  mkdir -p "$(dirname "$REALM_FILE")"
  # Kontejner Keycloaku běží pod jiným uživatelem a adresář i soubor musí přečíst.
  chmod 755 "$(dirname "$REALM_FILE")"
  sed -e "s/__KEYCLOAK_SYNC_CLIENT_SECRET__/$LOCAL_KEYCLOAK_SYNC_CLIENT_SECRET/g" \
    -e "s/__SEED_CLIENT_SECRET__/$LOCAL_SEED_CLIENT_SECRET/g" \
    -e "s/__LOCAL_USER_PASSWORD__/$LOCAL_USER_PASSWORD/g" \
    "$REALM_TEMPLATE" >"$REALM_FILE"
  chmod 644 "$REALM_FILE"
  if grep -q '__[A-Z_]*__' "$REALM_FILE"; then
    fail "V šabloně realmu zůstal nedosazený zástupný symbol"
  fi
}

port_in_use() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  else
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
  fi
}

# Porty musí být volné, pokud je nedrží už běžící služby tohoto prostředí.
check_ports() {
  local running port busy=()
  running="$(compose ps --status running --services 2>/dev/null || true)"
  if echo "$running" | grep -q '^local-web$'; then
    return
  fi
  for port in "${LOCAL_PORTS[@]}"; do
    if port_in_use "$port"; then
      busy+=("$port")
    fi
  done
  if [ "${#busy[@]}" -gt 0 ]; then
    fail "Porty ${busy[*]} jsou obsazené. Lokální CRM potřebuje volné porty ${LOCAL_PORTS[*]}. Ukončete aplikaci, která je drží (lsof -nP -iTCP:<port> -sTCP:LISTEN), nebo zastavte jiné prostředí."
  fi
}

container_health() {
  local id
  id="$(compose ps -q "$1" 2>/dev/null)"
  [ -n "$id" ] || {
    echo "missing"
    return
  }
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo "missing"
}

# Čeká na zdraví služby. Při selhání vypíše konec logu služby a skončí.
wait_healthy() {
  local service="$1" timeout="${2:-300}" waited=0 status
  while true; do
    status="$(container_health "$service")"
    case "$status" in
      healthy) return ;;
      unhealthy | exited | dead)
        compose logs --tail 80 "$service" >&2 || true
        fail "Služba $service není zdravá (stav $status). Výpis logu je výše."
        ;;
    esac
    if [ "$waited" -ge "$timeout" ]; then
      compose logs --tail 80 "$service" >&2 || true
      fail "Služba $service nenaběhla do $timeout s (stav $status). Výpis logu je výše."
    fi
    sleep 3
    waited=$((waited + 3))
  done
}
