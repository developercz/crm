"""Připnutá schémata pro kubeconform a jejich použití v CI (docs/provoz/schemata-kubernetes.md).

CI nesmí pro ověření manifestů nic stahovat z internetu: výpadek raw.githubusercontent.com 26. 12. 2026 shodil úlohu
deploy. Test hlídá, že kubeconform v ci.yml běží bez sítě jen nad deploy/schemas, že uložená schémata odpovídají
otiskům SHA-256 a připnutému commitu zdroje a že každý druh prostředku z base, komponent a overlay má schéma.
"""
import hashlib
import json
import pathlib
import re
import unittest

import yaml

DEPLOY = pathlib.Path(__file__).resolve().parent
ROOT = DEPLOY.parent
SCHEMAS = DEPLOY / 'schemas'
MANIFEST = json.loads((SCHEMAS / 'SCHEMAS.json').read_text(encoding='utf-8'))
CI = (ROOT / '.github' / 'workflows' / 'ci.yml').read_text(encoding='utf-8')
CRD_GROUPS = ('external-secrets.io', 'monitoring.coreos.com')


def kubeconform_runs(text: str) -> list[str]:
    """Každé volání kubeconform v ci.yml včetně pokračovacích řádků."""
    runs = []
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if 'KUBECONFORM_IMAGE"' not in line or 'docker run' not in line:
            continue
        block = [line]
        j = i
        while lines[j].rstrip().endswith('\\'):
            j += 1
            block.append(lines[j])
        runs.append('\n'.join(block))
    return runs


def resource_kinds() -> set[tuple[str, str]]:
    """Dvojice (apiVersion, kind) ze souborů base, komponent a overlay a z generátorů ConfigMap a Secret."""
    out = set()
    for path in DEPLOY.glob('**/*.yaml'):
        if 'schemas' in path.parts or 'prometheus' in path.parts:
            continue
        for doc in yaml.safe_load_all(path.read_text(encoding='utf-8')):
            if not isinstance(doc, dict) or 'kind' not in doc:
                continue
            if str(doc.get('apiVersion', '')).startswith('kustomize.config.k8s.io'):
                if doc.get('configMapGenerator'):
                    out.add(('v1', 'ConfigMap'))
                if doc.get('secretGenerator'):
                    out.add(('v1', 'Secret'))
                continue
            out.add((doc['apiVersion'], doc['kind']))
    return out


def schema_path(api_version: str, kind: str) -> pathlib.Path:
    group, _, version = api_version.rpartition('/')
    if group in CRD_GROUPS:
        return SCHEMAS / 'crd' / group / f'{kind.lower()}_{version}.json'
    suffix = f'-{group.split(".")[0]}-{version}' if group else f'-{version}'
    return SCHEMAS / 'kubernetes' / f"{MANIFEST['kubernetes']['version']}-standalone-strict" / f'{kind.lower()}{suffix}.json'


class SchemasTest(unittest.TestCase):
    def test_ci_kubeconform_runs_offline_on_pinned_schemas(self):
        runs = kubeconform_runs(CI)
        self.assertGreaterEqual(len(runs), 2)
        for run in runs:
            self.assertIn('--network none', run)
            self.assertIn('-v "$PWD/deploy/schemas":/schemas:ro', run)
            locations = re.findall(r"-schema-location\s+'?([^'\s]+)'?", run)
            self.assertEqual(len(locations), 2, run)
            for loc in locations:
                self.assertTrue(loc.startswith('/schemas/'), loc)
            self.assertNotRegex(run, r'https?://')
            self.assertNotIn('-schema-location default', run)
            self.assertNotIn('-ignore-missing-schemas', run)

    def test_ci_has_no_remote_schema_anywhere(self):
        self.assertNotIn('raw.githubusercontent.com', CI)
        self.assertNotRegex(CI, r'schema-location\s+default')

    def test_kubernetes_version_matches_ci(self):
        versions = set(re.findall(r'-kubernetes-version\s+(\S+)', CI))
        self.assertEqual(versions, {MANIFEST['kubernetes']['version'].lstrip('v')})

    def test_files_match_sha256_and_pinned_commit(self):
        listed = {f['path']: f for f in MANIFEST['files']}
        on_disk = {p.relative_to(SCHEMAS).as_posix() for p in SCHEMAS.rglob('*.json') if p.name != 'SCHEMAS.json'}
        self.assertEqual(on_disk, set(listed))
        commits = {MANIFEST['kubernetes']['commit'], MANIFEST['crds']['commit']}
        for c in commits:
            self.assertRegex(c, r'^[0-9a-f]{40}$')
        for path, entry in listed.items():
            data = (SCHEMAS / path).read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), entry['sha256'], path)
            self.assertTrue(entry['source'].startswith('https://raw.githubusercontent.com/'), path)
            self.assertTrue(any(f'/{c}/' in entry['source'] for c in commits), entry['source'])
            json.loads(data)

    def test_every_resource_kind_has_schema(self):
        missing = sorted(f'{a} {k}' for a, k in resource_kinds() if not schema_path(a, k).exists())
        self.assertEqual(missing, [])


if __name__ == '__main__':
    unittest.main()
