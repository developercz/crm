"""Testy kontroly oddělení deníku výmazů v manifestech (ADR-148)."""
import copy
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('journal', Path(__file__).with_name('check-erasure-journal.py'))
journal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(journal)


def secret(name, pairs):
    return {'kind': 'ExternalSecret', 'metadata': {'name': name},
            'spec': {'data': [{'secretKey': k, 'remoteRef': {'key': s, 'property': 'x'}} for k, s in pairs]}}


def render():
    return [
        {'kind': 'ConfigMap', 'metadata': {'name': 'crm-api-7f9c'},
         'data': {'S3_BUCKET': 'crm-prod', 'S3_ENDPOINT': 'https://s3', 'ERASURE_JOURNAL_S3_BUCKET': 'crm-prod-erasure-journal'}},
        secret('crm-api', [('DATABASE_URL', 'crm/api'), ('S3_ACCESS_KEY_ID', 'crm/storage'),
                           ('ERASURE_JOURNAL_S3_ACCESS_KEY_ID', journal.WRITER), ('ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY', journal.WRITER),
                           ('KEYCLOAK_SYNC_CLIENT_SECRET', 'crm/keycloak-sync')]),
        secret('crm-erasure-tools', [('DATABASE_URL', 'crm/api'), ('S3_ACCESS_KEY_ID', 'crm/storage'), ('S3_SECRET_ACCESS_KEY', 'crm/storage'),
                                     ('ERASURE_JOURNAL_S3_ACCESS_KEY_ID', journal.READER), ('ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY', journal.READER)]),
        secret('crm-api-migrate', [('DATABASE_URL', 'crm/migrate')]),
        {'kind': 'Deployment', 'metadata': {'name': 'crm-api'},
         'spec': {'template': {'spec': {'containers': [{'name': 'api', 'envFrom': [{'secretRef': {'name': 'crm-api'}}]}]}}}},
    ]


def by_name(docs, name, kind='ExternalSecret'):
    return next(d for d in docs if d['kind'] == kind and d['metadata']['name'] == name)


class CheckErasureJournal(unittest.TestCase):
    def test_platny_render_projde(self):
        self.assertEqual(journal.check(render()), [])

    def test_chybi_bucket_deniku(self):
        docs = render()
        del docs[0]['data']['ERASURE_JOURNAL_S3_BUCKET']
        self.assertEqual(journal.check(docs), ['ConfigMap crm-api: chybí ERASURE_JOURNAL_S3_BUCKET'])

    def test_stejny_bucket_jako_prilohy(self):
        docs = render()
        docs[0]['data']['ERASURE_JOURNAL_S3_BUCKET'] = 'crm-prod'
        self.assertEqual(len(journal.check(docs)), 1)
        docs[0]['data']['ERASURE_JOURNAL_S3_ENDPOINT'] = 'https://jina-sluzba'
        self.assertEqual(journal.check(docs), [])

    def test_klic_deniku_v_configmap(self):
        docs = render()
        docs[0]['data']['ERASURE_JOURNAL_S3_ACCESS_KEY_ID'] = 'AKIA'
        self.assertEqual(len(journal.check(docs)), 1)

    def test_api_s_klicem_ctenare(self):
        docs = render()
        by_name(docs, 'crm-api')['spec']['data'][2]['remoteRef']['key'] = journal.READER
        errors = journal.check(docs)
        self.assertTrue(any('crm-api' in e and journal.READER in e for e in errors))

    def test_nastroje_s_klicem_zapisovace_nebo_keycloakem(self):
        docs = render()
        tools = by_name(docs, 'crm-erasure-tools')
        tools['spec']['data'].append({'secretKey': 'X', 'remoteRef': {'key': journal.WRITER}})
        tools['spec']['data'].append({'secretKey': 'KEYCLOAK_SYNC_CLIENT_SECRET', 'remoteRef': {'key': 'crm/keycloak-sync'}})
        self.assertEqual(len(journal.check(docs)), 2)

    def test_chybi_tajemstvi_nastroju(self):
        docs = [d for d in render() if d['metadata']['name'] != 'crm-erasure-tools']
        self.assertEqual(journal.check(docs), ['chybí ExternalSecret crm-erasure-tools'])

    def test_klic_deniku_v_jinem_tajemstvi(self):
        docs = render()
        by_name(docs, 'crm-api-migrate')['spec']['data'].append({'secretKey': 'Y', 'remoteRef': {'key': journal.READER}})
        self.assertEqual(journal.check(docs), ['ExternalSecret crm-api-migrate: nesmí obsahovat klíče deníku výmazů'])

    def test_workload_s_tajemstvim_nastroju(self):
        docs = render()
        api = copy.deepcopy(by_name(docs, 'crm-api', 'Deployment'))
        api['spec']['template']['spec']['containers'][0]['envFrom'].append({'secretRef': {'name': 'crm-erasure-tools'}})
        docs.append({**api, 'metadata': {'name': 'jiny'}})
        self.assertEqual(journal.check(docs), ['Deployment/jiny: tajemství crm-erasure-tools patří jen Jobům nástrojů podle runbooku'])


if __name__ == '__main__':
    unittest.main()
