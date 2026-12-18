#!/usr/bin/env python3
"""Kontrola vyrenderovaných Ingressů: host inbound smí obsluhovat jen /v1/inbound (ADR-29, ADR-141).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla:
- Ingress crm-inbound existuje, má právě jeden host a právě jednu cestu /v1/inbound typu Prefix.
- Host inbound nepoužívá žádný jiný Ingress a host Ingressu crm-inbound se nikde jinde neobjeví.
- Cesta /v1/inbound vede na službu crm-api.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import sys
import yaml

INBOUND = 'crm-inbound'
PATH = '/v1/inbound'


def check(docs):
    ingresses = [d for d in docs if d and d.get('kind') == 'Ingress']
    inbound = [d for d in ingresses if d['metadata']['name'] == INBOUND]
    if len(inbound) != 1:
        return [f'Ingress {INBOUND} musí být právě jeden, je jich {len(inbound)}']
    errors = []
    rules = inbound[0]['spec'].get('rules') or []
    if len(rules) != 1:
        return [f'{INBOUND}: musí mít právě jedno pravidlo, má {len(rules)}']
    host = rules[0].get('host')
    if not host:
        errors.append(f'{INBOUND}: chybí host')
    paths = (rules[0].get('http') or {}).get('paths') or []
    if len(paths) != 1:
        errors.append(f'{INBOUND}: musí mít právě jednu cestu, má {len(paths)}')
    for p in paths:
        if p.get('path') != PATH or p.get('pathType') != 'Prefix':
            errors.append(f"{INBOUND}: cesta {p.get('path')} ({p.get('pathType')}) není {PATH} typu Prefix")
        if ((p.get('backend') or {}).get('service') or {}).get('name') != 'crm-api':
            errors.append(f'{INBOUND}: cesta {p.get("path")} nevede na službu crm-api')
    tls_hosts = [h for t in inbound[0]['spec'].get('tls') or [] for h in t.get('hosts') or []]
    if host and tls_hosts != [host]:
        errors.append(f'{INBOUND}: certifikát musí pokrývat jen host {host}, pokrývá {tls_hosts}')
    for d in ingresses:
        if d is inbound[0]:
            continue
        used = [r.get('host') for r in d['spec'].get('rules') or []] + [h for t in d['spec'].get('tls') or [] for h in t.get('hosts') or []]
        if host in used:
            errors.append(f"Ingress {d['metadata']['name']} používá host {host}, patří jen {INBOUND}")
    return errors


def main():
    errors = check(list(yaml.safe_load_all(sys.stdin)))
    if errors:
        print('\n'.join(errors))
        sys.exit(1)
    print('Ingress inbound: v pořádku')


if __name__ == '__main__':
    main()
