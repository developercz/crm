#!/usr/bin/env python3
"""Ověří, že release spouští každá změna, která se dostane do image (ADR-126).

Použití: check-release-paths.py [kořen repozitáře]

Release běží jen při změně cest z on.push.paths v .github/workflows/release.yml. Každý zdroj příkazu COPY
v Dockerfile a Dockerfile.web musí některá z nich pokrýt, jinak by se změna do image nedostala.
Kopie z jiného stupně buildu (COPY --from) se přeskočí.
"""
import re
import sys
from pathlib import Path

import yaml

DOCKERFILES = ['Dockerfile', 'Dockerfile.web']
WORKFLOW = '.github/workflows/release.yml'


def pattern(glob: str) -> re.Pattern:
    # Stejná pravidla jako filtr cest GitHubu: ** jsou libovolné adresáře, * nepřekročí lomítko.
    out = ''
    i = 0
    while i < len(glob):
        if glob.startswith('**', i):
            out += '.*'
            i += 2
        elif glob[i] == '*':
            out += '[^/]*'
            i += 1
        else:
            out += re.escape(glob[i])
            i += 1
    return re.compile(out + '$')


def copy_sources(dockerfile: str) -> list[str]:
    sources = []
    for line in dockerfile.splitlines():
        parts = line.split()
        if not parts or parts[0].upper() not in ('COPY', 'ADD'):
            continue
        args = [p for p in parts[1:] if not p.startswith('--')]
        if any(p.startswith('--from') for p in parts[1:]):
            continue
        sources += args[:-1]
    return sources


def release_paths(workflow: str) -> list[str]:
    doc = yaml.safe_load(workflow)
    # PyYAML čte klíč on jako True.
    on = doc.get('on', doc.get(True))
    return on['push']['paths']


def uncovered(root: Path) -> list[str]:
    globs = [pattern(p) for p in release_paths((root / WORKFLOW).read_text())]
    missing = []
    for name in DOCKERFILES:
        for src in copy_sources((root / name).read_text()):
            # Adresář pokrývá vzor, který zachytí soubor uvnitř něj.
            probe = f'{src.rstrip("/")}/soubor' if (root / src).is_dir() else src
            if not any(g.match(probe) for g in globs):
                missing.append(f'{name}: {src}')
        if not any(g.match(name) for g in globs):
            missing.append(f'{name}: samotný soubor')
    return missing


if __name__ == '__main__':
    root = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
    missing = uncovered(root)
    for m in missing:
        print(f'Release nespustí změna {m}, doplňte cestu do on.push.paths v {WORKFLOW}', file=sys.stderr)
    sys.exit(1 if missing else 0)
