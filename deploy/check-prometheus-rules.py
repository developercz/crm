#!/usr/bin/env python3
"""Kontrola pravidel Promethea ve vyrenderovaných manifestech (docs/provoz/observabilita-slo.md).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla tvaru platí vždy:
- Každý alert má štítek severity warning nebo critical, anotaci summary a anotaci runbook s cestou k existujícímu
  souboru v repozitáři. Názvy alertů a skupin jsou jedinečné.
- Název záznamu (record) má tvar úroveň:metrika:operace podle konvence Promethea.
- Výraz je neprázdný řetězec.
- Je nasazený PodMonitor crm-api se štítkem job podle app.kubernetes.io/name, na který pravidla SLO filtrují.
S --promtool CESTA (nebo proměnnou PROMTOOL) navíc spustí promtool check rules na každé PrometheusRule a promtool test
rules na jednotkové testy deploy/prometheus/*-test.yaml. Neúspěch vrací nenulový kód a seznam porušení.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
TESTS = Path(__file__).resolve().parent / 'prometheus'
RECORD = re.compile(r'^[a-z_]+:[a-z0-9_]+:[a-z0-9_]+$')
SEVERITIES = {'warning', 'critical'}


def check(docs, root=ROOT):
    errors = []
    rules = [d for d in docs if d and d.get('kind') == 'PrometheusRule']
    if not rules:
        errors.append('chybí PrometheusRule')
    alerts, groups = set(), set()
    for doc in rules:
        name = doc['metadata']['name']
        for g in (doc.get('spec') or {}).get('groups') or []:
            if g['name'] in groups:
                errors.append(f"{name}: skupina {g['name']} je dvakrát")
            groups.add(g['name'])
            for r in g.get('rules') or []:
                label = r.get('alert') or r.get('record')
                if not isinstance(r.get('expr'), str) or not r['expr'].strip():
                    errors.append(f'{name}/{label}: chybí výraz')
                if 'record' in r:
                    if not RECORD.match(r['record']):
                        errors.append(f"{name}: záznam {r['record']} nemá tvar úroveň:metrika:operace")
                    continue
                alert = r.get('alert')
                if not alert:
                    errors.append(f"{name}: pravidlo ve skupině {g['name']} není alert ani záznam")
                    continue
                if alert in alerts:
                    errors.append(f'{name}: alert {alert} je dvakrát')
                alerts.add(alert)
                severity = (r.get('labels') or {}).get('severity')
                if severity not in SEVERITIES:
                    errors.append(f'{name}/{alert}: severity {severity} není warning ani critical')
                annotations = r.get('annotations') or {}
                if not annotations.get('summary'):
                    errors.append(f'{name}/{alert}: chybí anotace summary')
                runbook = annotations.get('runbook')
                if not runbook:
                    errors.append(f'{name}/{alert}: chybí anotace runbook')
                elif not (root / runbook).is_file():
                    errors.append(f'{name}/{alert}: runbook {runbook} neexistuje')
    monitors = [d for d in docs if d and d.get('kind') == 'PodMonitor' and d['metadata']['name'] == 'crm-api']
    if len(monitors) != 1:
        errors.append('chybí PodMonitor crm-api')
    else:
        spec = monitors[0]['spec']
        if spec.get('jobLabel') != 'app.kubernetes.io/name' or (spec.get('selector') or {}).get('matchLabels') != {'app.kubernetes.io/name': 'crm-api'}:
            errors.append('PodMonitor crm-api musí vybírat pody app.kubernetes.io/name=crm-api a brát z toho štítku job')
        if [e.get('port') for e in spec.get('podMetricsEndpoints') or []] != ['management']:
            errors.append('PodMonitor crm-api musí sbírat jen port management')
    return errors


def run_promtool(docs, promtool):
    errors = []
    with tempfile.TemporaryDirectory() as tmp:
        files = []
        for doc in docs:
            if doc and doc.get('kind') == 'PrometheusRule':
                path = Path(tmp) / f"{doc['metadata']['name']}.rules.yaml"
                path.write_text(yaml.safe_dump({'groups': doc['spec']['groups']}, allow_unicode=True, sort_keys=False), encoding='utf-8')
                files.append(str(path))
        result = subprocess.run([promtool, 'check', 'rules', *files], capture_output=True, text=True)
        if result.returncode:
            errors.append(f'promtool check rules:\n{result.stdout}{result.stderr}')
        for test in sorted(TESTS.glob('*-test.yaml')):
            shutil.copy(test, tmp)
            result = subprocess.run([promtool, 'test', 'rules', test.name], capture_output=True, text=True, cwd=tmp)
            if result.returncode:
                errors.append(f'promtool test rules {test.name}:\n{result.stdout}{result.stderr}')
    return errors


def main(argv):
    promtool = os.environ.get('PROMTOOL')
    if len(argv) == 3 and argv[1] == '--promtool':
        promtool = argv[2]
    docs = list(yaml.safe_load_all(sys.stdin))
    errors = check(docs)
    if promtool and not errors:
        errors += run_promtool(docs, promtool)
    for e in errors:
        print(e, file=sys.stderr)
    if not errors:
        print('Pravidla Promethea: v pořádku' + (' (včetně promtool)' if promtool else ''))
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
