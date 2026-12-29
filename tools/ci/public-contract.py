#!/usr/bin/env python3
"""Veřejná část kontraktu pro integrátory (ADR-215).

Ze platného kontraktu docs/api/crm-openapi-v*.yaml vybere jen operace s x-integration-access: true, schémata, parametry,
hlavičky a odpovědi, na které odkazují, odstraní všechna interní rozšíření x-* a doplní popis přihlášení client
credentials a objekt webhooks podle x-webhook-events. Výsledek je docs/integrace/crm-public-api.yaml.

Použití:
  python tools/ci/public-contract.py            zapíše soubor
  python tools/ci/public-contract.py --check    ověří, že soubor odpovídá kontraktu, jinak skončí kódem 1
"""
import copy
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'docs' / 'integrace' / 'crm-public-api.yaml'
METHODS = ['get', 'post', 'put', 'patch', 'delete']


def latest_contract(root=ROOT):
    files = list((root / 'docs' / 'api').glob('crm-openapi-v*.yaml'))
    def key(p):
        return tuple(int(x) for x in re.search(r'v(\d+)\.(\d+)', p.name).groups())
    return max(files, key=key)


def strip_extensions(node):
    """Odstraní všechna rozšíření x-* (interní pravidla oprávnění, kvót, vlastních polí a další)."""
    if isinstance(node, dict):
        return {k: strip_extensions(v) for k, v in node.items() if not (isinstance(k, str) and k.startswith('x-'))}
    if isinstance(node, list):
        return [strip_extensions(v) for v in node]
    return node


def refs(node, out):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == '$ref' and isinstance(v, str) and v.startswith('#/components/'):
                out.add(tuple(v[2:].split('/')[1:3]))
            else:
                refs(v, out)
    elif isinstance(node, list):
        for v in node:
            refs(v, out)


def build(doc):
    paths = {}
    for path, item in doc['paths'].items():
        ops = {m: item[m] for m in METHODS if m in item and item[m].get('x-integration-access') is True}
        if not ops:
            continue
        entry = {k: v for k, v in item.items() if k not in METHODS}
        for m, op in ops.items():
            o = copy.deepcopy(op)
            # Podmíněná oprávnění uživatelů klienta netýkají, oprávnění operace jsou v popisu.
            perms = op.get('x-required-permissions') or []
            anyp = op.get('x-required-permissions-any') or []
            note = []
            if perms:
                note.append('Oprávnění klienta: ' + ', '.join(perms) + '.')
            if anyp:
                note.append('Oprávnění klienta: ' + ' nebo '.join(p for p in anyp if not doc['x-permission-catalog']['permissions'][p].get('sensitive')) + '.')
            if note:
                o['description'] = (op.get('description', '').rstrip() + '\n' + ' '.join(note)).strip()
            entry[m] = o
        paths[path] = entry
    webhook_events = doc.get('x-webhook-events', {}).get('events', {})
    public = {
        'openapi': doc['openapi'],
        'info': {
            'title': 'CRM API pro integrace',
            'version': doc['info']['version'],
            'description': (
                'Veřejná část kontraktu CRM pro integrační klienty, vygenerovaná z docs/api skriptem tools/ci/public-contract.py. '
                'Obsahuje jen operace dostupné integracím. Přihlášení, kvóty, idempotence, chyby, webhooky a zastarávání popisuje '
                'průvodce docs/integrace.'
            ),
        },
        'servers': doc.get('servers', []),
        'security': [{'oauth2': []}],
        'paths': paths,
        'webhooks': {
            'crmEvent': {
                'post': {
                    'operationId': 'receiveCrmEvent',
                    'summary': 'Doručení události odběru webhooků',
                    'description': (
                        'Tenká událost bez dat záznamu, podepsaná podle Standard Webhooks v hlavičkách webhook-id, '
                        'webhook-timestamp a webhook-signature. Odebírat jde tyto typy: ' + ', '.join(sorted(webhook_events)) + '. '
                        'Testovací událost má typ webhook.ping. Odpověď 2xx potvrdí doručení, 410 odběr pozastaví, jiná odpověď '
                        'nebo chyba spojení vede k opakování s exponenciálním odstupem. Přesměrování se nesleduje.'
                    ),
                    'parameters': [
                        {'name': 'webhook-id', 'in': 'header', 'required': True, 'schema': {'type': 'string'}},
                        {'name': 'webhook-timestamp', 'in': 'header', 'required': True, 'schema': {'type': 'string'}},
                        {'name': 'webhook-signature', 'in': 'header', 'required': True, 'schema': {'type': 'string'}},
                    ],
                    'requestBody': {'required': True, 'content': {'application/json': {'schema': {'$ref': '#/components/schemas/WebhookPayload'}}}},
                    'responses': {'2XX': {'description': 'Přijato'}},
                }
            }
        },
    }
    comps = doc['components']
    public_comps = {'securitySchemes': {'oauth2': {
        'type': 'oauth2',
        'description': 'Token z Keycloaku s grantem client credentials, platnost nejvýš 300 s a audience CRM (docs/integrace/prihlaseni.md).',
        'flows': {'clientCredentials': {'tokenUrl': 'https://auth.example.cz/realms/crm/protocol/openid-connect/token', 'scopes': {}}},
    }}}
    pending = set()
    refs(public['paths'], pending)
    refs(public['webhooks'], pending)
    pending.add(('schemas', 'Problem'))
    done = set()
    while pending:
        kind, name = pending.pop()
        if (kind, name) in done:
            continue
        done.add((kind, name))
        value = comps[kind][name]
        public_comps.setdefault(kind, {})[name] = value
        refs(value, pending)
    # Pořadí druhů i položek nezávisí na pořadí průchodu množinou, výstup je stejný při každém spuštění.
    public['components'] = {kind: dict(sorted(public_comps[kind].items())) for kind in sorted(public_comps)}
    out = strip_extensions(public)
    # Strojově čitelný katalog odebíratelných událostí pro klienty a jejich kontraktové testy (ADR-256). Jediné rozšíření
    # x-* ve veřejné části, ostatní interní rozšíření se odstraní.
    out['x-webhook-events'] = {t: {k: webhook_events[t][k] for k in ('version', 'record', 'permission')} for t in sorted(webhook_events)}
    return out


def render(doc):
    header = '# Vygenerováno skriptem tools/ci/public-contract.py z platného kontraktu. Ručně neupravovat.\n'
    return header + yaml.safe_dump(build(doc), allow_unicode=True, sort_keys=False, width=120)


def main(argv):
    src = latest_contract()
    text = render(yaml.safe_load(src.read_text(encoding='utf-8')))
    if '--check' in argv:
        if not OUT.exists() or OUT.read_text(encoding='utf-8') != text:
            print(f'{OUT.relative_to(ROOT)} neodpovídá kontraktu {src.name}, spusťte python tools/ci/public-contract.py', file=sys.stderr)
            return 1
        print(f'{OUT.relative_to(ROOT)} odpovídá kontraktu {src.name}')
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text, encoding='utf-8')
    print(f'zapsáno {OUT.relative_to(ROOT)} z {src.name}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
