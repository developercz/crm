#!/bin/sh
# Stáhne a ověří binárku Grype nebo Syft z GitHub releases v pevné verzi (ADR-166).
#
# Použití: security/install-anchore-tool.sh <grype|syft> <cílový adresář>
#
# Verze se bere jen ze security/anchore-tools.txt. Ověření ve dvou krocích:
#   1. podpis souboru kontrolních součtů vydání cosignem bez klíče (sigstore bundle z vydání).
#      Identita podpisu je workflow release.yaml repozitáře anchore/<nástroj> na hlavní větvi
#      a vydavatel tokenu GitHub Actions, stejně jako v install.sh od Anchore,
#   2. kontrolní součet SHA-256 archivu pro linux_amd64 proti podepsanému souboru součtů.
# Bez cosignu na PATH skript skončí chybou. Cizí GitHub Action pro skener se nepoužívá.
set -eu

tool=${1:?nástroj grype nebo syft}
dest=${2:?cílový adresář}
case "$tool" in
  grype|syft) ;;
  *) echo "install-anchore-tool: neznámý nástroj $tool" >&2; exit 1 ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
version=$(awk -v t="$tool" '$1 == t { print $2 }' "$here/anchore-tools.txt")
if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "install-anchore-tool: security/anchore-tools.txt nemá platnou verzi $tool" >&2
  exit 1
fi
command -v cosign > /dev/null || { echo "install-anchore-tool: chybí cosign" >&2; exit 1; }

base="https://github.com/anchore/$tool/releases/download/v$version"
archive="${tool}_${version}_linux_amd64.tar.gz"
sums="${tool}_${version}_checksums.txt"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM

for f in "$archive" "$sums" "$sums.sigstore.json"; do
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$work/$f" "$base/$f"
done

cosign verify-blob "$work/$sums" \
  --bundle "$work/$sums.sigstore.json" \
  --certificate-identity "https://github.com/anchore/$tool/.github/workflows/release.yaml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

# Řádek součtu musí pro archiv existovat právě jednou, jinak sha256sum --ignore-missing projde naprázdno.
expected=$(awk -v f="$archive" '$2 == f { print $1 }' "$work/$sums")
if [ "$(printf '%s\n' "$expected" | grep -c .)" != 1 ]; then
  echo "install-anchore-tool: soubor součtů nemá právě jeden řádek pro $archive" >&2
  exit 1
fi
(cd "$work" && printf '%s  %s\n' "$expected" "$archive" | sha256sum -c -)

mkdir -p "$dest"
tar -xzf "$work/$archive" -C "$work" "$tool"
install -m 0755 "$work/$tool" "$dest/$tool"
echo "install-anchore-tool: $tool $version ověřen podpisem a součtem SHA-256 ($expected)"
