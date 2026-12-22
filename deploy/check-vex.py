#!/usr/bin/env python3
"""Ověří výjimky zranitelností v souboru OpenVEX (ADR-166).

Použití: check-vex.py [soubor VEX] [--today RRRR-MM-DD]
  soubor VEX  výchozí security/vex.openvex.json

Výjimka je jen prohlášení se stavem not_affected. Grype jiné stavy jako výjimku nepoužije, proto je kontrola odmítne.
Každé prohlášení musí mít:
  - vulnerability.name, tedy id zranitelnosti (CVE, GHSA a podobně),
  - products s @id v podobě package URL (pkg:...). Grype pak prohlášení použije u image, SBOM i adresáře stejně,
  - justification z výčtu OpenVEX,
  - impact_statement se zdůvodněním aspoň o 30 znacích,
  - timestamp vzniku,
  - crm_expires s datem vypršení RRRR-MM-DD, které ještě nenastalo. Pole je rozšíření projektu, Grype ho ignoruje.
Výjimka, která vyprší do 14 dnů, projde s varováním.
"""
import datetime
import json
import re
import sys
from pathlib import Path

DEFAULT = 'security/vex.openvex.json'
JUSTIFICATIONS = {
    'component_not_present',
    'vulnerable_code_not_present',
    'vulnerable_code_not_in_execute_path',
    'vulnerable_code_cannot_be_controlled_by_adversary',
    'inline_mitigations_already_exist',
}
MIN_STATEMENT = 30
WARN_DAYS = 14


def check(doc: dict, today: datetime.date) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    if not str(doc.get('@context', '')).startswith('https://openvex.dev/ns/'):
        errors.append('dokument nemá @context OpenVEX')
    statements = doc.get('statements')
    if not isinstance(statements, list):
        return errors + ['dokument nemá seznam statements'], warnings
    for i, st in enumerate(statements):
        vuln = (st.get('vulnerability') or {}).get('name') if isinstance(st.get('vulnerability'), dict) else None
        where = f'prohlášení {i} ({vuln or "bez id"})'
        if not vuln:
            errors.append(f'{where}: chybí vulnerability.name')
        products = st.get('products')
        if not isinstance(products, list) or not products:
            errors.append(f'{where}: chybí products')
        else:
            for p in products:
                pid = p.get('@id', '') if isinstance(p, dict) else ''
                if not pid.startswith('pkg:'):
                    errors.append(f'{where}: produkt "{pid}" není package URL pkg:...')
        if st.get('status') != 'not_affected':
            errors.append(f'{where}: výjimka musí mít status not_affected, má {st.get("status")}')
        if st.get('justification') not in JUSTIFICATIONS:
            errors.append(f'{where}: justification musí být jedna z {", ".join(sorted(JUSTIFICATIONS))}')
        reason = str(st.get('impact_statement') or '').strip()
        if len(reason) < MIN_STATEMENT:
            errors.append(f'{where}: impact_statement musí zdůvodnit výjimku aspoň {MIN_STATEMENT} znaky')
        if not st.get('timestamp'):
            errors.append(f'{where}: chybí timestamp')
        expires = st.get('crm_expires')
        if not isinstance(expires, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', expires):
            errors.append(f'{where}: crm_expires musí být datum RRRR-MM-DD')
            continue
        try:
            date = datetime.date.fromisoformat(expires)
        except ValueError:
            errors.append(f'{where}: crm_expires {expires} není platné datum')
            continue
        if date <= today:
            errors.append(f'{where}: výjimka vypršela {expires}')
        elif (date - today).days <= WARN_DAYS:
            warnings.append(f'{where}: výjimka vyprší {expires}')
    return errors, warnings


def main(argv: list[str]) -> int:
    today = datetime.datetime.now(datetime.timezone.utc).date()
    args = list(argv)
    if '--today' in args:
        i = args.index('--today')
        today = datetime.date.fromisoformat(args[i + 1])
        del args[i:i + 2]
    path = Path(args[0] if args else DEFAULT)
    try:
        doc = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as e:
        print(f'{path}: nelze načíst VEX: {e}', file=sys.stderr)
        return 1
    errors, warnings = check(doc, today)
    for w in warnings:
        print(f'{path}: varování: {w}', file=sys.stderr)
    for e in errors:
        print(f'{path}: {e}', file=sys.stderr)
    if not errors:
        print(f'{path}: {len(doc["statements"])} výjimek, všechny platné')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
