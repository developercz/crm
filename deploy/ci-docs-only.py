#!/usr/bin/env python3
"""Rozhodne, zda změna v PR mění jen dokumentaci, a CI tak může přeskočit build, testy a image (ADR-153).

Použití: git diff --name-only BASE...HEAD | ci-docs-only.py

Vypíše true, když jsou všechny změněné soubory dokumentace, jinak false.
Kontrakt v docs/api, schémata událostí v docs/events a schéma deníku výmazů v docs/provoz/schemas dokumentace nejsou,
protože je načítá API a kopíruje image. Definice podprocesů v docs/provoz/definice dokumentace nejsou, protože je načítají
testy API, lokální seed a ukázka webu. Schéma balíčku konfigurace v docs/config dokumentace není, protože ho kopíruje image
a API podle něj ověřuje balíčky. Balíčky konfigurace v config/ jsou kód, protože je kontrolují testy API.
Kontrakt Marketingu v docs/marketing/api a schémata deníků Marketingu v docs/marketing/provoz/schemas dokumentace nejsou,
protože je načítá API Marketingu, generátor typů webu a image (ADR-222).
Prázdný seznam vrací false, aby chyba při zjišťování rozdílu nikdy nepřeskočila kontroly.
"""
import sys

# Cesty, které načítá API, testy nebo image. Mají přednost před obecným pravidlem pro docs/.
CODE_PREFIXES = ('docs/api/', 'docs/events/', 'docs/provoz/schemas/', 'docs/provoz/definice/', 'docs/config/', 'docs/marketing/api/', 'docs/marketing/provoz/schemas/')


def is_doc(path: str) -> bool:
    if path.startswith(CODE_PREFIXES):
        return False
    if path.startswith('docs/'):
        return True
    # Markdown jen v kořeni repozitáře (CLAUDE.md, README.md). README v aplikacích může být součástí balíčku.
    return '/' not in path and path.endswith('.md')


def docs_only(paths: list[str]) -> bool:
    files = [p.strip() for p in paths if p.strip()]
    return bool(files) and all(is_doc(p) for p in files)


if __name__ == '__main__':
    print('true' if docs_only(sys.stdin.read().splitlines()) else 'false')
