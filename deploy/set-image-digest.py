#!/usr/bin/env python3
"""Zapíše digest image do overlay (ADR-60, ADR-117).

Použití: set-image-digest.py <overlay> <image> <digest>
       set-image-digest.py <overlay> <image>      vypíše aktuální digest
  overlay  adresář overlay, například deploy/overlays/dev
  image    jméno image v kustomization, crm-api nebo crm-web
  digest   sha256:<64 hex>

Mění jen řádek digest u dané položky images, komentáře a pořadí zůstávají. kustomize edit by soubor
přeformátoval a komentáře smazal. Bez nalezené položky skončí chybou, aby se digest nikdy tiše nevynechal.
"""
import re
import sys
from pathlib import Path


def set_digest(text: str, image: str, digest: str) -> str:
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest):
        raise SystemExit(f'Neplatný digest {digest}')
    pattern = re.compile(rf'(  - name: {re.escape(image)}\n    newName: [^\n]+\n    digest: )sha256:[a-f0-9]{{64}}')
    result, count = pattern.subn(rf'\g<1>{digest}', text)
    if count != 1:
        raise SystemExit(f'Položka images {image} s digestem nenalezena právě jednou, nalezeno {count}')
    return result


def digest_of(text: str, image: str) -> str:
    m = re.search(rf'  - name: {re.escape(image)}\n    newName: [^\n]+\n    digest: (sha256:[a-f0-9]{{64}})', text)
    if not m:
        raise SystemExit(f'Položka images {image} s digestem nenalezena')
    return m.group(1)


def main():
    if len(sys.argv) == 3:
        print(digest_of((Path(sys.argv[1]) / 'kustomization.yaml').read_text(encoding='utf-8'), sys.argv[2]))
        return
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    path = Path(sys.argv[1]) / 'kustomization.yaml'
    path.write_text(set_digest(path.read_text(encoding='utf-8'), sys.argv[2], sys.argv[3]), encoding='utf-8')


if __name__ == '__main__':
    main()
