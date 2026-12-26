#!/usr/bin/env python3
"""Stáhne a připne JSON schémata pro kubeconform (docs/provoz/schemata-kubernetes.md).

CI ověřuje vyrenderované manifesty jen proti schématům uloženým v deploy/schemas, bez sítě. Tento skript je jediná
cesta, jak schémata změnit: přečte připnuté commity a seznam schémat z deploy/schemas/SCHEMAS.json, stáhne soubory
z raw.githubusercontent.com pro přesně ten commit, uloží je a zapíše jejich SHA-256 zpět do SCHEMAS.json.
Test deploy/test_schemas.py pak hlídá, že soubory odpovídají otiskům a že CI nepoužívá vzdálené schéma.

Použití: python deploy/update-schemas.py (změnu SCHEMAS.json i souborů projde revize druhou osobou jako kód).
"""
import hashlib
import json
import pathlib
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent / 'schemas'
MANIFEST = ROOT / 'SCHEMAS.json'
RAW = 'https://raw.githubusercontent.com'


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def wanted(manifest: dict) -> list[tuple[str, str]]:
    """Dvojice (cesta v deploy/schemas, URL zdroje) podle připnutých commitů."""
    k = manifest['kubernetes']
    out = []
    folder = f"{k['version']}-standalone-strict"
    for name in k['kinds']:
        out.append((f'kubernetes/{folder}/{name}.json', f"{RAW}/{k['repo']}/{k['commit']}/{folder}/{name}.json"))
    c = manifest['crds']
    for name in c['files']:
        out.append((f'crd/{name}', f"{RAW}/{c['repo']}/{c['commit']}/{name}"))
    return out


def main() -> int:
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    files = []
    for path, url in wanted(manifest):
        with urllib.request.urlopen(url, timeout=60) as res:
            data = res.read()
        json.loads(data)
        target = ROOT / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        files.append({'path': path, 'source': url, 'sha256': sha256(data)})
        print(f'{path} {sha256(data)}')
    keep = {f['path'] for f in files}
    for old in ROOT.rglob('*.json'):
        rel = old.relative_to(ROOT).as_posix()
        if rel != 'SCHEMAS.json' and rel not in keep:
            old.unlink()
    manifest['files'] = files
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main())
