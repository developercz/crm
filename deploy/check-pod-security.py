#!/usr/bin/env python3
"""Kontrola vyrenderovaných manifestů proti Pod Security restricted a připnutí image přes digest (ADR-60).

Čte vícedokumentový YAML ze standardního vstupu a ověří každou specifikaci podu.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import re
import sys
import yaml

POD_KINDS = {'Deployment': ('spec', 'template', 'spec'), 'Job': ('spec', 'template', 'spec'),
             'CronJob': ('spec', 'jobTemplate', 'spec', 'template', 'spec'), 'StatefulSet': ('spec', 'template', 'spec'),
             'DaemonSet': ('spec', 'template', 'spec'), 'Pod': ('spec',)}


def dig(obj, path):
    for key in path:
        obj = (obj or {}).get(key)
    return obj or {}


def check(doc):
    name = f"{doc['kind']}/{doc['metadata']['name']}"
    spec = dig(doc, POD_KINDS[doc['kind']])
    errors = []
    pod = spec.get('securityContext', {})
    if spec.get('hostNetwork') or spec.get('hostPID') or spec.get('hostIPC'):
        errors.append('sdílení jmenných prostorů hostitele')
    for vol in spec.get('volumes', []):
        if 'hostPath' in vol:
            errors.append(f"svazek hostPath {vol['name']}")
    for c in spec.get('initContainers', []) + spec.get('containers', []):
        sc = c.get('securityContext', {})
        cname = c['name']
        if sc.get('allowPrivilegeEscalation') is not False:
            errors.append(f'{cname}: allowPrivilegeEscalation musí být false')
        if sc.get('privileged'):
            errors.append(f'{cname}: privileged')
        if 'ALL' not in (sc.get('capabilities', {}).get('drop') or []):
            errors.append(f'{cname}: capabilities musí zahodit ALL')
        if set(sc.get('capabilities', {}).get('add') or []) - {'NET_BIND_SERVICE'}:
            errors.append(f'{cname}: nepovolené capabilities')
        if not (sc.get('runAsNonRoot') or pod.get('runAsNonRoot')):
            errors.append(f'{cname}: runAsNonRoot')
        if (sc.get('runAsUser', pod.get('runAsUser')) or 1) == 0:
            errors.append(f'{cname}: runAsUser 0')
        seccomp = (sc.get('seccompProfile') or pod.get('seccompProfile') or {}).get('type')
        if seccomp not in ('RuntimeDefault', 'Localhost'):
            errors.append(f'{cname}: seccompProfile RuntimeDefault')
        # Pravidlo projektu: image připnutý přes digest (ADR-60).
        if not re.search(r'@sha256:[a-f0-9]{64}$', c.get('image', '')):
            errors.append(f"{cname}: image {c.get('image')} není připnutý přes digest")
        # Pravidlo projektu nad rámec restricted: souborový systém jen pro čtení.
        if sc.get('readOnlyRootFilesystem') is not True:
            errors.append(f'{cname}: readOnlyRootFilesystem musí být true')
    return [f'{name}: {e}' for e in errors]


def main():
    errors = []
    for doc in yaml.safe_load_all(sys.stdin):
        if doc and doc.get('kind') in POD_KINDS:
            errors.extend(check(doc))
    if errors:
        print('\n'.join(errors))
        sys.exit(1)
    print('Pod Security restricted: v pořádku')


if __name__ == '__main__':
    main()
