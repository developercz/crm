#!/bin/sh
# Sken zranitelností s prahem blokace podle ADR-166.
#
# Použití: security/scan.sh <zdroj pro syft> <název> <výstupní adresář>
#   zdroj     například docker:crm-api:ci, registry:ghcr.io/developercz/crm-api@sha256:... nebo file:pnpm-lock.yaml
#   název     základ názvů souborů výstupu, například crm-api
#
# Kroky:
#   1. Syft vytvoří SBOM (syft-json pro Grype, SPDX JSON pro attestaci v release).
#   2. Úplná zpráva Grype ze SBOM s výjimkami z security/vex.openvex.json do tabulky, JSON a SARIF.
#      Hlásí vše včetně zranitelností bez opravy a nikdy neblokuje.
#   3. Brána: Grype se --only-fixed --fail-on high. Zablokuje zranitelnost Critical nebo High,
#      pro kterou existuje oprava a kterou nepokrývá platná výjimka VEX.
# Návratový kód: 0 prošlo, 2 brána zablokovala, 1 chyba nástroje (například nedostupná databáze).
# Chyba nástroje se nikdy nepočítá jako úspěch.
#
# Grype a Syft musí být na PATH (security/install-anchore-tool.sh). Platnost výjimek VEX
# kontroluje deploy/check-vex.py zvlášť a dřív, protože Grype datum vypršení nezná.
set -u

source=${1:?zdroj pro syft}
name=${2:?název}
out=${3:?výstupní adresář}
here=$(cd "$(dirname "$0")" && pwd)
vex="$here/vex.openvex.json"
mkdir -p "$out"

syft scan "$source" -q \
  -o "syft-json=$out/$name.syft.json" \
  -o "spdx-json=$out/$name.spdx.json" || exit 1

grype "sbom:$out/$name.syft.json" -q --vex "$vex" \
  -o "table=$out/$name.grype.txt" \
  -o "json=$out/$name.grype.json" \
  -o "sarif=$out/$name.grype.sarif" || exit 1

grype "sbom:$out/$name.syft.json" -q --vex "$vex" --only-fixed --fail-on high \
  -o "table=$out/$name.blocking.txt"
rc=$?

summary=${GITHUB_STEP_SUMMARY:-/dev/null}
{
  echo "### Zranitelnosti $name"
  case $rc in
    0) echo "Brána prošla. Žádná zranitelnost Critical ani High s dostupnou opravou." ;;
    2) echo "**Brána zablokovala.** Zranitelnosti Critical nebo High s dostupnou opravou:" ;;
    *) echo "**Chyba skeneru, výsledek není platný.**" ;;
  esac
  if [ "$rc" = 2 ]; then
    echo '```'
    head -c 30000 "$out/$name.blocking.txt"
    echo '```'
  fi
  echo "<details><summary>Úplná zpráva včetně zranitelností bez opravy</summary>"
  echo
  echo '```'
  head -c 30000 "$out/$name.grype.txt"
  echo '```'
  echo "</details>"
} >> "$summary"

cat "$out/$name.grype.txt"
case $rc in
  0) echo "scan: $name prošel bránou" ;;
  2) echo "scan: $name zablokován, zranitelnosti Critical nebo High s opravou:" >&2; cat "$out/$name.blocking.txt" >&2 ;;
  *) echo "scan: chyba skeneru u $name (kód $rc)" >&2; rc=1 ;;
esac
exit "$rc"
