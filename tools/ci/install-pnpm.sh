#!/bin/sh
# Ověřená instalace pnpm pro CI a image (B11-K1, ADR-60, ADR-166).
#
# Verze a otisk SHA-512 tarballu balíčku pnpm se berou jen z packageManager v package.json
# ve tvaru pnpm@<verze>+sha512.<hex>. pnpm 12 je obal, který spouští nativní binárku
# z balíčku @pnpm/exe.<platforma>. Ten je volitelnou závislostí obalu a jeho integritu
# připíná pnpm sám v úvodním dokumentu pnpm-lock.yaml (packageManagerDependencies).
# Skript proto ověří:
#   1. otisk obalu proti packageManager a shodu s integritou obalu v pnpm-lock.yaml,
#   2. že obal nemá jiné závislosti než nativní balíčky @pnpm/exe.* stejné verze,
#   3. otisk nativního balíčku pro tuto platformu proti pnpm-lock.yaml,
#   4. že nativní balíček nemá závislosti ani skripty.
# Instalace nespouští žádné skripty balíčků. Obal se rozbalí do globálního prefixu npm,
# nativní binárka nahradí jeho spouštěče stejně jako install.js pnpm, odkazy jdou do bin.
#
# Použití: tools/ci/install-pnpm.sh [kořen repozitáře]
# Proměnné pro test bez sítě:
#   PNPM_INSTALL_TARBALLS  adresář s tarbally pojmenovanými jako výstup npm pack, místo stažení
#   PNPM_INSTALL_PREFIX    cílový prefix místo npm prefix -g
set -eu

root=${1:-.}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM

# Pin z package.json a pnpm-lock.yaml. Výstup: verze, otisk obalu, název a otisk nativního balíčku.
node - "$root/package.json" "$root/pnpm-lock.yaml" > "$work/pins" <<'EOF'
const fs = require('node:fs')
const [pkgPath, lockPath] = process.argv.slice(2)
const fail = (msg) => { console.error(`install-pnpm: ${msg}`); process.exit(1) }
const pm = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).packageManager
const m = /^pnpm@(\d+\.\d+\.\d+)\+sha512\.([0-9a-f]{128})$/.exec(pm ?? '')
if (!m) fail(`packageManager v ${pkgPath} musí mít tvar pnpm@<verze>+sha512.<hex>, je "${pm}"`)
const [, version, wrapperHex] = m
if (process.platform !== 'linux') fail(`skript je pro Linux v CI a image, ne pro ${process.platform}`)
const musl = !process.report.getReport().header.glibcVersionRuntime
const exeName = `@pnpm/exe.linux-${process.arch}${musl ? '-musl' : ''}`
// Úvodní dokument lockfilu mezi prvními dvěma oddělovači --- zapisuje pnpm 11 a novější.
const lock = fs.readFileSync(lockPath, 'utf8').replace(/\r\n/g, '\n')
if (!lock.startsWith('---\n')) fail(`${lockPath} nemá úvodní dokument se správcem balíčků`)
const end = lock.indexOf('\n---\n', 4)
const env = end === -1 ? '' : lock.slice(4, end)
const integrity = (name) => {
  const esc = `${name}@${version}`.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const r = new RegExp(`^  '?${esc}'?:\\n    resolution: \\{integrity: sha512-([A-Za-z0-9+/=]+)\\}`, 'm').exec(env)
  if (!r) fail(`úvodní dokument ${lockPath} nemá integritu ${name}@${version}`)
  return Buffer.from(r[1], 'base64').toString('hex')
}
if (integrity('pnpm') !== wrapperHex) fail(`otisk pnpm@${version} v packageManager se liší od pnpm-lock.yaml`)
console.log([version, wrapperHex, exeName, integrity(exeName)].join(' '))
EOF
read -r version wrapper_hex exe_name exe_hex < "$work/pins"

# npm pack pojmenuje tarball scope-název-verze.tgz bez @ a s pomlčkou místo lomítka.
tarball_name() {
  printf '%s-%s.tgz' "$(printf '%s' "$1" | sed 's#^@##; s#/#-#')" "$version"
}

fetch() {
  name=$1
  file=$(tarball_name "$name")
  if [ -n "${PNPM_INSTALL_TARBALLS:-}" ]; then
    cp "$PNPM_INSTALL_TARBALLS/$file" "$work/$file"
  else
    (cd "$work" && npm pack --silent --ignore-scripts "$name@$version" > /dev/null)
  fi
  printf '%s/%s' "$work" "$file"
}

# Ověří otisk SHA-512 a manifest balíčku. Druhý argument je očekávaný otisk v hex.
verify() {
  node - "$1" "$2" "$3" "$version" "$exe_name" <<'EOF'
const fs = require('node:fs')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const [file, expected, kind, version, exeName] = process.argv.slice(2)
const fail = (msg) => { console.error(`install-pnpm: ${msg}`); process.exit(1) }
const data = fs.readFileSync(file)
const actual = crypto.createHash('sha512').update(data).digest('hex')
if (actual !== expected) fail(`otisk ${file} nesouhlasí: očekáváno ${expected}, spočteno ${actual}`)
// package/package.json z tar archivu bez dalších nástrojů. Hlavička tar má 512 bajtů.
const tar = zlib.gunzipSync(data)
let manifest
for (let off = 0; off + 512 <= tar.length;) {
  const name = tar.subarray(off, off + 100).toString('utf8').replace(/\0.*$/s, '')
  if (!name) break
  const size = parseInt(tar.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8)
  if (name === 'package/package.json') manifest = JSON.parse(tar.subarray(off + 512, off + 512 + size).toString('utf8'))
  off += 512 + Math.ceil(size / 512) * 512
}
if (!manifest) fail(`${file} nemá package/package.json`)
if (manifest.version !== version) fail(`${file} má verzi ${manifest.version}, očekáváno ${version}`)
const deps = Object.keys(manifest.dependencies ?? {})
if (deps.length) fail(`${manifest.name} deklaruje závislosti ${deps.join(', ')}, které nejsou připnuté`)
const optional = manifest.optionalDependencies ?? {}
if (kind === 'wrapper') {
  for (const [name, v] of Object.entries(optional)) {
    if (!name.startsWith('@pnpm/exe.') || v !== version) fail(`obal pnpm má nepovolenou volitelnou závislost ${name}@${v}`)
  }
  if (!(exeName in optional)) fail(`obal pnpm nemá nativní balíček ${exeName} pro tuto platformu`)
} else {
  if (Object.keys(optional).length) fail(`${manifest.name} deklaruje volitelné závislosti`)
  if (Object.keys(manifest.scripts ?? {}).length) fail(`${manifest.name} má skripty balíčku`)
}
EOF
}

wrapper=$(fetch pnpm)
verify "$wrapper" "$wrapper_hex" wrapper
exe=$(fetch "$exe_name")
verify "$exe" "$exe_hex" exe

prefix=${PNPM_INSTALL_PREFIX:-$(npm prefix -g)}
dir="$prefix/lib/node_modules/pnpm"
rm -rf "$dir"
mkdir -p "$dir" "$prefix/bin" "$work/exe"
tar -xzf "$wrapper" -C "$dir" --strip-components=1 --no-same-owner
tar -xzf "$exe" -C "$work/exe" --strip-components=1 --no-same-owner package/pnpm
for bin in pnpm pn pnpx pnx; do
  cp "$work/exe/pnpm" "$dir/$bin"
  chmod 755 "$dir/$bin"
  ln -sf "../lib/node_modules/pnpm/$bin" "$prefix/bin/$bin"
done

installed=$("$prefix/bin/pnpm" --version)
if [ "$installed" != "$version" ]; then
  echo "install-pnpm: nainstalovaný pnpm hlásí verzi $installed, očekáváno $version" >&2
  exit 1
fi
echo "install-pnpm: pnpm $version ověřen (obal a $exe_name) a nainstalován do $prefix/bin"
