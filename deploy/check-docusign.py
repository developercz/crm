#!/usr/bin/env python3
"""Kontrola vyrenderovaných manifestů: prostředí DocuSign v konfiguraci nasazení (ADR-30, ADR-144, zadání C8).

Čte vícedokumentový YAML ze standardního vstupu. Pravidla:
- ConfigMap crm-api nastavuje DOCUSIGN_ENVIRONMENT. V pilotu smí být jen demo, produkční účet se nepoužije (ADR-144).
  Přechod na production po schválení u DocuSign změní tuto kontrolu spolu s novým ADR.
- DOCUSIGN_OAUTH_HOST a DOCUSIGN_BASE_URI, pokud jsou nastavené, patří prostředí. API by s nesouladem nenaběhlo.
- DOCUSIGN_ENABLED je true nebo false. Soukromý klíč a klíč HMAC nejsou v ConfigMap.
- Zapnutý konektor má v ConfigMap účet, integrační klíč, uživatele služby a základní URI, ExternalSecret crm-api-docusign
  s DOCUSIGN_PRIVATE_KEY a INBOUND_SECRET_DOCUSIGN z crm/docusign a Deployment crm-api ho načítá.
- Vypnutý konektor nemá tajemství z crm/docusign v žádném ExternalSecret.
Neúspěch vrací nenulový kód a seznam porušení.
"""
import sys
import yaml

STORE = 'crm/docusign'
SECRET = 'crm-api-docusign'
ALLOWED_ENVIRONMENTS = {'demo'}
OAUTH_HOSTS = {'demo': 'account-d.docusign.com', 'production': 'account.docusign.com'}
DEMO_BASE_URI = 'https://demo.docusign.net'
ACCOUNT_KEYS = ['DOCUSIGN_BASE_URI', 'DOCUSIGN_ACCOUNT_ID', 'DOCUSIGN_INTEGRATION_KEY', 'DOCUSIGN_USER_ID']
SECRET_KEYS = ['DOCUSIGN_PRIVATE_KEY', 'INBOUND_SECRET_DOCUSIGN']


def refs(secret):
    """Dvojice (klíč v tajemství, položka ve správci klíčů) z ExternalSecret."""
    return [(d.get('secretKey'), (d.get('remoteRef') or {}).get('key')) for d in secret['spec'].get('data') or []]


def env_from_secrets(deployment):
    names = set()
    for c in deployment['spec']['template']['spec'].get('containers', []):
        for src in c.get('envFrom') or []:
            if 'secretRef' in src:
                names.add(src['secretRef'].get('name'))
    return names


def check(docs):
    docs = [d for d in docs if d]
    config = [d for d in docs if d.get('kind') == 'ConfigMap' and d['metadata']['name'].startswith('crm-api')
              and 'S3_BUCKET' in (d.get('data') or {})]
    if len(config) != 1:
        return [f'ConfigMap crm-api se S3_BUCKET musí být právě jedna, je jich {len(config)}']
    data = config[0].get('data') or {}
    errors = []
    environment = data.get('DOCUSIGN_ENVIRONMENT')
    if not environment:
        errors.append('ConfigMap crm-api: chybí DOCUSIGN_ENVIRONMENT (ADR-144)')
    elif environment not in OAUTH_HOSTS:
        errors.append(f'ConfigMap crm-api: DOCUSIGN_ENVIRONMENT {environment} není demo ani production')
    elif environment not in ALLOWED_ENVIRONMENTS:
        errors.append(f'ConfigMap crm-api: DOCUSIGN_ENVIRONMENT {environment} není v pilotu povolené, pilot používá demo (ADR-144)')
    if environment in OAUTH_HOSTS:
        oauth = data.get('DOCUSIGN_OAUTH_HOST')
        if oauth and oauth.lower() != OAUTH_HOSTS[environment]:
            errors.append(f'ConfigMap crm-api: DOCUSIGN_OAUTH_HOST {oauth} nepatří prostředí {environment}')
        base = (data.get('DOCUSIGN_BASE_URI') or '').rstrip('/')
        if base and (base == DEMO_BASE_URI) != (environment == 'demo'):
            errors.append(f'ConfigMap crm-api: DOCUSIGN_BASE_URI {base} nepatří prostředí {environment}')
    for key in SECRET_KEYS:
        if key in data:
            errors.append(f'ConfigMap crm-api: {key} patří do tajemství, ne do ConfigMap')

    enabled = data.get('DOCUSIGN_ENABLED', 'false')
    if enabled not in ('true', 'false'):
        errors.append(f'ConfigMap crm-api: DOCUSIGN_ENABLED musí být true nebo false, je {enabled}')
    secrets = {d['metadata']['name']: d for d in docs if d.get('kind') == 'ExternalSecret'}
    using_store = sorted(name for name, s in secrets.items() if any(store == STORE for _, store in refs(s)))
    if enabled == 'true':
        for key in ACCOUNT_KEYS:
            if not data.get(key):
                errors.append(f'ConfigMap crm-api: zapnutý konektor DocuSign potřebuje {key}')
        secret = secrets.get(SECRET)
        if not secret:
            errors.append(f'zapnutý konektor DocuSign potřebuje ExternalSecret {SECRET}')
        else:
            pairs = refs(secret)
            for key in SECRET_KEYS:
                sources = [s for k, s in pairs if k == key]
                if sources != [STORE]:
                    errors.append(f'ExternalSecret {SECRET}: {key} musí být právě jednou z {STORE}, je z {sources}')
        api = [d for d in docs if d.get('kind') == 'Deployment' and d['metadata']['name'] == 'crm-api']
        if len(api) != 1 or SECRET not in env_from_secrets(api[0]):
            errors.append(f'Deployment crm-api nenačítá tajemství {SECRET}')
    elif using_store:
        errors.append(f'vypnutý konektor DocuSign nesmí mít tajemství z {STORE}, používá ho {", ".join(using_store)}')
    return errors


def main():
    errors = check(list(yaml.safe_load_all(sys.stdin)))
    for e in errors:
        print(e, file=sys.stderr)
    if not errors:
        print('Prostředí DocuSign: v pořádku')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
