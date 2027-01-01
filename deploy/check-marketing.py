#!/usr/bin/env python3
"""Kontrola vyrenderovaného overlay Marketingu (ADR-222, ADR-248).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla:
- Všechny objekty jsou v namespace marketing-<prostředí>, nic nesdílí namespace s CRM.
- ExternalSecret čte jen z úložiště marketing a klíče pod marketing/ (ADR-30). Proces inbound nedostane klíče deníků.
- Tři hosty: aplikace vede /v1 na marketing-api a nesmí vést /v1/public ani /v1/inbound, veřejný host jen /v1/public
  na marketing-public, host příjmu webhooků jen /v1/inbound na marketing-inbound. Hosty se neopakují (ADR-141).
- Deployment marketing-<proces> má MARKETING_PROCESS=<proces> a image marketing-api přes digest.
- NetworkPolicy default-deny pro celý namespace.
- Job migrací je hook PreSync se značkou prostředí shodnou s MARKETING_ENVIRONMENT a s rolí marketing_app.
- Náhradní transport e-mailu v paměti nesmí běžet ve staging a produkci.
- Přihlašovací údaje SES a klíče DKIM (SES_*) jsou jen v ExternalSecret marketing-ses pod marketing/ses a dostane je jen
  proces worker. S EMAIL_TRANSPORT=ses musí ConfigMap nést SES_TENANTS jako JSON s tématy SNS (ADR-273, ADR-275).
- Každý alert má severity warning nebo critical, summary, runbook s existujícím souborem a runbook_url s odkazem na oddíl
  ### <název alertu> téhož souboru v repozitáři (ADR-322). S --promtool CESTA navíc promtool check rules a promtool
  test rules nad deploy/prometheus/marketing/*-test.yaml se všemi PrometheusRule Marketingu.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
PROCESSES = ['api', 'public', 'inbound', 'worker']
JOURNAL_KEYS = ('CONSENT_JOURNAL_', 'ERASURE_JOURNAL_')
SES_KEYS = ('SES_ACCESS_KEY_ID', 'SES_SECRET_ACCESS_KEY', 'SES_SESSION_TOKEN', 'SES_DKIM_KEYS')
TESTS = Path(__file__).resolve().parent / 'prometheus' / 'marketing'
# Odkaz na runbook v anotaci runbook_url. Alertmanager ho ukáže v upozornění, oddíl se jmenuje jako alert (ADR-322).
RUNBOOK_BASE = 'https://github.com/developercz/crm/blob/main/'


def by_kind(docs, kind):
    return [d for d in docs if d and d.get('kind') == kind]


def find(docs, kind, name):
    hits = [d for d in by_kind(docs, kind) if d['metadata']['name'] == name]
    return hits[0] if len(hits) == 1 else None


def container(doc):
    return doc['spec']['template']['spec']['containers'][0]


def env_of(c):
    return {e['name']: e.get('value') for e in c.get('env', [])}


def ingress_paths(ing):
    out = []
    for rule in ing['spec'].get('rules') or []:
        for p in (rule.get('http') or {}).get('paths') or []:
            out.append((rule.get('host'), p['path'], p['backend']['service']['name']))
    return out


def check(docs, root=ROOT):
    errors = []
    config = find(docs, 'ConfigMap', 'marketing') or next((d for d in by_kind(docs, 'ConfigMap') if d['metadata']['name'].startswith('marketing-') and 'MARKETING_ENVIRONMENT' in (d.get('data') or {})), None)
    if not config:
        return ['chybí ConfigMap marketing s MARKETING_ENVIRONMENT']
    env = config['data'].get('MARKETING_ENVIRONMENT')
    namespace = f'marketing-{env}'
    for d in docs:
        if d and d.get('kind') not in ('Namespace',) and d['metadata'].get('namespace') != namespace:
            errors.append(f"{d['kind']}/{d['metadata']['name']}: namespace {d['metadata'].get('namespace')} místo {namespace}")
    if env in ('staging', 'prod') and config['data'].get('EMAIL_TRANSPORT') == 'memory':
        errors.append('EMAIL_TRANSPORT=memory ve staging nebo produkci')

    for es in by_kind(docs, 'ExternalSecret'):
        name = es['metadata']['name']
        if es['spec']['secretStoreRef'].get('name') != 'marketing':
            errors.append(f'ExternalSecret/{name}: úložiště musí být marketing')
        for item in es['spec'].get('data', []):
            if not item['remoteRef']['key'].startswith('marketing/'):
                errors.append(f"ExternalSecret/{name}: klíč {item['remoteRef']['key']} není pod marketing/")
            if name == 'marketing-inbound' and item['secretKey'].startswith(JOURNAL_KEYS):
                errors.append(f"ExternalSecret/{name}: proces inbound nesmí dostat {item['secretKey']}")
            if item['secretKey'] in SES_KEYS and (name != 'marketing-ses' or not item['remoteRef']['key'].startswith('marketing/ses')):
                errors.append(f"ExternalSecret/{name}: {item['secretKey']} patří jen do marketing-ses pod marketing/ses")

    transport = config['data'].get('EMAIL_TRANSPORT')
    if transport == 'ses':
        import json
        try:
            tenants = json.loads(config['data'].get('SES_TENANTS') or '')
            if not isinstance(tenants, dict) or not tenants or not all(isinstance(t, dict) and t.get('topic_arns') and t.get('configuration_sets') for t in tenants.values()):
                raise ValueError
        except ValueError:
            errors.append('EMAIL_TRANSPORT=ses potřebuje v ConfigMap SES_TENANTS s konfiguračními sadami a tématy SNS')
        if not find(docs, 'ExternalSecret', 'marketing-ses'):
            errors.append('EMAIL_TRANSPORT=ses potřebuje ExternalSecret marketing-ses')
    for proc in PROCESSES:
        dep = find(docs, 'Deployment', f'marketing-{proc}')
        refs = [e.get('secretRef', {}).get('name') for e in (container(dep).get('envFrom') or [])] if dep else []
        if 'marketing-ses' in refs and proc != 'worker':
            errors.append(f'Deployment/marketing-{proc}: tajemství marketing-ses dostane jen worker')
        if proc == 'worker' and transport == 'ses' and dep and 'marketing-ses' not in refs:
            errors.append('Deployment/marketing-worker: EMAIL_TRANSPORT=ses potřebuje envFrom marketing-ses')

    expected = {'marketing': None, 'marketing-public': ('/v1/public', 'marketing-public'), 'marketing-inbound': ('/v1/inbound', 'marketing-inbound')}
    hosts = []
    for name, rule in expected.items():
        ing = find(docs, 'Ingress', name)
        if not ing:
            errors.append(f'chybí Ingress {name}')
            continue
        paths = ingress_paths(ing)
        hosts += sorted({h for h, _, _ in paths})
        if rule:
            if [(p, s) for _, p, s in paths] != [rule]:
                errors.append(f'Ingress/{name}: smí mít jen cestu {rule[0]} na {rule[1]}, má {[(p, s) for _, p, s in paths]}')
        else:
            for _, p, s in paths:
                if p.startswith('/v1/public') or p.startswith('/v1/inbound'):
                    errors.append(f'Ingress/{name}: cesta {p} patří jen veřejnému hostu nebo hostu inbound')
                if p == '/v1' and s != 'marketing-api':
                    errors.append(f'Ingress/{name}: /v1 musí vést na marketing-api')
    for name in [n for n in by_kind(docs, 'Ingress') if n['metadata']['name'] not in expected]:
        errors.append(f"Ingress/{name['metadata']['name']}: neznámý Ingress Marketingu")
    if len(hosts) != len(set(hosts)):
        errors.append(f'hosty Ingressů se opakují: {hosts}')

    for proc in PROCESSES:
        dep = find(docs, 'Deployment', f'marketing-{proc}')
        if not dep:
            errors.append(f'chybí Deployment marketing-{proc}')
            continue
        c = container(dep)
        if env_of(c).get('MARKETING_PROCESS') != proc:
            errors.append(f'Deployment/marketing-{proc}: MARKETING_PROCESS musí být {proc}')
        if '/marketing-api@sha256:' not in c.get('image', ''):
            errors.append(f'Deployment/marketing-{proc}: image musí být marketing-api přes digest')

    deny = find(docs, 'NetworkPolicy', 'default-deny')
    if not deny or deny['spec'].get('podSelector') != {} or sorted(deny['spec'].get('policyTypes', [])) != ['Egress', 'Ingress']:
        errors.append('chybí NetworkPolicy default-deny pro celý namespace')

    job = find(docs, 'Job', 'marketing-migrate')
    if not job:
        errors.append('chybí Job marketing-migrate')
    else:
        if (job['metadata'].get('annotations') or {}).get('argocd.argoproj.io/hook') != 'PreSync':
            errors.append('Job marketing-migrate musí být hook PreSync')
        jenv = env_of(container(job))
        if jenv.get('MARKETING_DB_ENVIRONMENT') != env:
            errors.append(f'Job marketing-migrate: MARKETING_DB_ENVIRONMENT {jenv.get("MARKETING_DB_ENVIRONMENT")} místo {env}')
        if jenv.get('APP_DB_ROLE') != 'marketing_app':
            errors.append('Job marketing-migrate: APP_DB_ROLE musí být marketing_app')

    names = set()
    for rule in by_kind(docs, 'PrometheusRule'):
        for group in rule['spec'].get('groups', []):
            for r in group.get('rules', []):
                if 'alert' not in r:
                    continue
                if r['alert'] in names:
                    errors.append(f"alert {r['alert']} je dvakrát")
                names.add(r['alert'])
                if (r.get('labels') or {}).get('severity') not in ('warning', 'critical'):
                    errors.append(f"alert {r['alert']}: severity musí být warning nebo critical")
                ann = r.get('annotations') or {}
                if not ann.get('summary'):
                    errors.append(f"alert {r['alert']}: chybí summary")
                if not ann.get('runbook') or not (root / ann['runbook']).is_file():
                    errors.append(f"alert {r['alert']}: runbook {ann.get('runbook')} neexistuje")
                    continue
                expected = f"{RUNBOOK_BASE}{ann['runbook']}#{r['alert'].lower()}"
                if ann.get('runbook_url') != expected:
                    errors.append(f"alert {r['alert']}: runbook_url musí být {expected}")
                headings = [line.strip() for line in (root / ann['runbook']).read_text(encoding='utf-8').splitlines() if line.startswith('#')]
                if f"### {r['alert']}" not in headings:
                    errors.append(f"alert {r['alert']}: runbook {ann['runbook']} nemá oddíl ### {r['alert']}")
    return errors


def promtool(docs, path):
    # Každá PrometheusRule jde do souboru <název>.rules.yaml, který jednotkové testy uvádějí v rule_files.
    errors = []
    with tempfile.TemporaryDirectory() as tmp:
        files = []
        for rule in by_kind(docs, 'PrometheusRule'):
            name = Path(tmp, f"{rule['metadata']['name']}.rules.yaml")
            name.write_text(yaml.safe_dump({'groups': rule['spec']['groups']}, allow_unicode=True, sort_keys=False), encoding='utf-8')
            files.append(name.name)
        r = subprocess.run([path, 'check', 'rules', *files], capture_output=True, text=True, cwd=tmp)
        if r.returncode:
            errors.append(f'promtool check rules: {r.stdout}{r.stderr}')
        for test in sorted(TESTS.glob('*-test.yaml')):
            shutil.copy(test, tmp)
            r = subprocess.run([path, 'test', 'rules', test.name], capture_output=True, text=True, cwd=tmp)
            if r.returncode:
                errors.append(f'promtool test rules {test.name}: {r.stdout}{r.stderr}')
    return errors


if __name__ == '__main__':
    docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
    errors = check(docs)
    if '--promtool' in sys.argv:
        tool = sys.argv[sys.argv.index('--promtool') + 1]
        errors += promtool(docs, shutil.which(tool) or tool)
    for e in errors:
        print(e, file=sys.stderr)
    if not errors:
        print('Manifesty Marketingu: v pořádku')
    sys.exit(1 if errors else 0)
