#!/usr/bin/env python3
"""Kontrola vyrenderovaných manifestů: strana API pro kvóty v Redisu (ADR-30, ADR-163, docs/provoz/kvoty.md).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla:
- ExternalSecret crm-api předává REDIS_URL a REDIS_CA z crm/redis. Bez REDIS_URL API nenaběhne.
- ConfigMap crm-api nemá REDIS_URL, REDIS_CA ani QUOTA_BACKEND (tajemství nepatří do ConfigMap, lokální režim bez Redisu
  je jen pro vývoj a testy) a nemá zaniklou proměnnou IMPORT_RATE_RESERVE.
- ConfigMap crm-api nastavuje API_MAX_REPLICAS rovné maxReplicas HPA crm-api. Při výpadku Redisu podle něj každý pod
  dělí limit odchozích volání realtime.
- NetworkPolicy crm-api-redis propouští egress jen z podů crm-api na port 6379.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import sys
import yaml

STORE = 'crm/redis'
FORBIDDEN_CONFIG = ['REDIS_URL', 'REDIS_CA', 'QUOTA_BACKEND', 'IMPORT_RATE_RESERVE']


def check(docs):
    docs = [d for d in docs if d]
    errors = []
    config = [d for d in docs if d.get('kind') == 'ConfigMap' and d['metadata']['name'].startswith('crm-api')
              and 'S3_BUCKET' in (d.get('data') or {})]
    if len(config) != 1:
        return [f'ConfigMap crm-api se S3_BUCKET musí být právě jedna, je jich {len(config)}']
    data = config[0].get('data') or {}
    for key in FORBIDDEN_CONFIG:
        if key in data:
            errors.append(f'ConfigMap crm-api: {key} do ConfigMap nepatří (ADR-163)')
    secrets = [d for d in docs if d.get('kind') == 'ExternalSecret' and d['metadata']['name'] == 'crm-api']
    found = {}
    for s in secrets:
        for item in s['spec'].get('data') or []:
            found[item.get('secretKey')] = (item.get('remoteRef') or {}).get('key')
    for key in ['REDIS_URL', 'REDIS_CA']:
        if found.get(key) != STORE:
            errors.append(f'ExternalSecret crm-api: {key} musí přicházet z {STORE} (ADR-30, ADR-163)')
    hpa = [d for d in docs if d.get('kind') == 'HorizontalPodAutoscaler' and d['metadata']['name'] == 'crm-api']
    replicas = data.get('API_MAX_REPLICAS')
    if not replicas:
        errors.append('ConfigMap crm-api: chybí API_MAX_REPLICAS (ADR-163)')
    elif len(hpa) == 1 and str(hpa[0]['spec'].get('maxReplicas')) != str(replicas):
        errors.append(f"ConfigMap crm-api: API_MAX_REPLICAS {replicas} se liší od maxReplicas HPA {hpa[0]['spec'].get('maxReplicas')}")
    policies = [d for d in docs if d.get('kind') == 'NetworkPolicy' and d['metadata']['name'] == 'crm-api-redis']
    if len(policies) != 1:
        errors.append('chybí NetworkPolicy crm-api-redis')
    else:
        spec = policies[0]['spec']
        if (spec.get('podSelector') or {}).get('matchLabels') != {'app.kubernetes.io/name': 'crm-api'}:
            errors.append('NetworkPolicy crm-api-redis musí vybírat jen pody app.kubernetes.io/name=crm-api')
        ports = [p.get('port') for rule in spec.get('egress') or [] for p in rule.get('ports') or []]
        if ports != [6379]:
            errors.append(f'NetworkPolicy crm-api-redis musí propouštět jen port 6379, propouští {ports}')
    return errors


def main():
    errors = check(list(yaml.safe_load_all(sys.stdin)))
    for e in errors:
        print(e, file=sys.stderr)
    if not errors:
        print('Kvóty: v pořádku')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
