#!/usr/bin/env python3
"""Kontrola vyrenderovaných manifestů: deník výmazů je v samostatném bucketu s oddělenými klíči (ADR-133, ADR-148).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla:
- ConfigMap crm-api nastavuje ERASURE_JOURNAL_S3_BUCKET a bucket deníku se liší od S3_BUCKET, pokud deník nemá vlastní endpoint.
- Tajemství crm-api nese klíč zapisovače deníku z crm/erasure-journal-writer a nikdy klíč čtenáře.
- Tajemství crm-erasure-tools nese klíč čtenáře z crm/erasure-journal-reader, klíč úložiště příloh a databázi API,
  nikdy klíč zapisovače ani tajemství Keycloaku.
- Klíče deníku nejsou v žádném jiném ExternalSecret.
- Žádný workload z overlay nepoužívá tajemství crm-erasure-tools. Joby nástrojů vytváří operátor podle runbooku.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import sys
import yaml

WRITER = 'crm/erasure-journal-writer'
READER = 'crm/erasure-journal-reader'
TOOLS = 'crm-erasure-tools'
JOURNAL_KEYS = {'ERASURE_JOURNAL_S3_ACCESS_KEY_ID', 'ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY'}
WORKLOAD_SPECS = {'Deployment': ('spec', 'template', 'spec'), 'Job': ('spec', 'template', 'spec'),
                  'CronJob': ('spec', 'jobTemplate', 'spec', 'template', 'spec'), 'StatefulSet': ('spec', 'template', 'spec'),
                  'DaemonSet': ('spec', 'template', 'spec'), 'Pod': ('spec',)}


def dig(obj, path):
    for key in path:
        obj = (obj or {}).get(key)
    return obj or {}


def refs(secret):
    """Dvojice (klíč v tajemství, položka ve správci klíčů) z ExternalSecret."""
    return [(d.get('secretKey'), (d.get('remoteRef') or {}).get('key')) for d in secret['spec'].get('data') or []]


def secret_names(spec):
    names = set()
    for c in spec.get('initContainers', []) + spec.get('containers', []):
        for src in c.get('envFrom') or []:
            if 'secretRef' in src:
                names.add(src['secretRef'].get('name'))
        for e in c.get('env') or []:
            ref = (e.get('valueFrom') or {}).get('secretKeyRef')
            if ref:
                names.add(ref.get('name'))
    for v in spec.get('volumes') or []:
        if 'secret' in v:
            names.add(v['secret'].get('secretName'))
    return names


def check(docs):
    docs = [d for d in docs if d]
    errors = []
    config = [d for d in docs if d.get('kind') == 'ConfigMap' and d['metadata']['name'].startswith('crm-api')
              and 'S3_BUCKET' in (d.get('data') or {})]
    if len(config) != 1:
        return [f'ConfigMap crm-api se S3_BUCKET musí být právě jedna, je jich {len(config)}']
    data = config[0]['data']
    bucket = data.get('ERASURE_JOURNAL_S3_BUCKET')
    if not bucket:
        errors.append('ConfigMap crm-api: chybí ERASURE_JOURNAL_S3_BUCKET')
    elif bucket == data.get('S3_BUCKET') and data.get('ERASURE_JOURNAL_S3_ENDPOINT', data.get('S3_ENDPOINT')) == data.get('S3_ENDPOINT'):
        errors.append('ConfigMap crm-api: bucket deníku se nesmí rovnat bucketu příloh')
    for key in sorted(JOURNAL_KEYS):
        if key in data:
            errors.append(f'ConfigMap crm-api: {key} patří do tajemství, ne do ConfigMap')

    secrets = {d['metadata']['name']: d for d in docs if d.get('kind') == 'ExternalSecret'}
    expected = {'crm-api': WRITER, TOOLS: READER}
    for name, store in expected.items():
        secret = secrets.get(name)
        if not secret:
            errors.append(f'chybí ExternalSecret {name}')
            continue
        pairs = refs(secret)
        for key in sorted(JOURNAL_KEYS):
            sources = [s for k, s in pairs if k == key]
            if sources != [store]:
                errors.append(f'ExternalSecret {name}: {key} musí být právě jednou z {store}, je z {sources}')
        other = WRITER if store == READER else READER
        if any(s == other for _, s in pairs):
            errors.append(f'ExternalSecret {name}: nesmí obsahovat klíč z {other}')
    tools = secrets.get(TOOLS)
    if tools:
        keys = {k for k, _ in refs(tools)}
        for key in ('DATABASE_URL', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'):
            if key not in keys:
                errors.append(f'ExternalSecret {TOOLS}: chybí {key}')
        if any(k.startswith('KEYCLOAK') for k in keys):
            errors.append(f'ExternalSecret {TOOLS}: nesmí obsahovat tajemství Keycloaku')
    for name, secret in secrets.items():
        if name in expected:
            continue
        if any(s in (WRITER, READER) or k in JOURNAL_KEYS for k, s in refs(secret)):
            errors.append(f'ExternalSecret {name}: nesmí obsahovat klíče deníku výmazů')

    for d in docs:
        if d.get('kind') in WORKLOAD_SPECS and TOOLS in secret_names(dig(d, WORKLOAD_SPECS[d['kind']])):
            errors.append(f"{d['kind']}/{d['metadata']['name']}: tajemství {TOOLS} patří jen Jobům nástrojů podle runbooku")
    return errors


def main():
    errors = check(list(yaml.safe_load_all(sys.stdin)))
    if errors:
        print('\n'.join(errors))
        sys.exit(1)
    print('Deník výmazů: v pořádku')


if __name__ == '__main__':
    main()
