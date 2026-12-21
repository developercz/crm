"""Testy kontroly prostředí DocuSign v konfiguraci nasazení (ADR-144, zadání C8.9)."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('docusign', Path(__file__).with_name('check-docusign.py'))
docusign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(docusign)

ACCOUNT = {
    'DOCUSIGN_BASE_URI': 'https://demo.docusign.net',
    'DOCUSIGN_ACCOUNT_ID': 'acc',
    'DOCUSIGN_INTEGRATION_KEY': 'ik',
    'DOCUSIGN_USER_ID': 'user',
}


def config(**data):
    return {'kind': 'ConfigMap', 'metadata': {'name': 'crm-api-abc123'}, 'data': {'S3_BUCKET': 'crm', **data}}


def secret(data=(('DOCUSIGN_PRIVATE_KEY', 'crm/docusign'), ('INBOUND_SECRET_DOCUSIGN', 'crm/docusign')), name='crm-api-docusign'):
    return {'kind': 'ExternalSecret', 'metadata': {'name': name},
            'spec': {'data': [{'secretKey': k, 'remoteRef': {'key': s, 'property': 'x'}} for k, s in data]}}


def deployment(*secrets):
    env_from = [{'configMapRef': {'name': 'crm-api-abc123'}}] + [{'secretRef': {'name': s}} for s in secrets]
    return {'kind': 'Deployment', 'metadata': {'name': 'crm-api'},
            'spec': {'template': {'spec': {'containers': [{'name': 'api', 'envFrom': env_from}]}}}}


class CheckDocusign(unittest.TestCase):
    def test_vypnuty_konektor_v_demo(self):
        self.assertEqual(docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='false'), deployment('crm-api')]), [])

    def test_chybejici_prostredi(self):
        self.assertIn('chybí DOCUSIGN_ENVIRONMENT', docusign.check([config()])[0])

    def test_production_v_pilotu_zakazana(self):
        errors = docusign.check([config(DOCUSIGN_ENVIRONMENT='production')])
        self.assertEqual(len(errors), 1)
        self.assertIn('pilot používá demo', errors[0])
        self.assertIn('není demo ani production', docusign.check([config(DOCUSIGN_ENVIRONMENT='sandbox')])[0])

    def test_hostitele_musi_patrit_prostredi(self):
        errors = docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_OAUTH_HOST='account.docusign.com', DOCUSIGN_BASE_URI='https://eu.docusign.net')])
        self.assertEqual(len(errors), 2)
        self.assertIn('DOCUSIGN_OAUTH_HOST', errors[0])
        self.assertIn('DOCUSIGN_BASE_URI', errors[1])

    def test_tajemstvi_nepatri_do_configmap(self):
        errors = docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_PRIVATE_KEY='x')])
        self.assertEqual(errors, ['ConfigMap crm-api: DOCUSIGN_PRIVATE_KEY patří do tajemství, ne do ConfigMap'])

    def test_zapnuty_konektor_kompletni(self):
        docs = [config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='true', **ACCOUNT), secret(), deployment('crm-api', 'crm-api-docusign')]
        self.assertEqual(docusign.check(docs), [])

    def test_zapnuty_konektor_bez_uctu_a_tajemstvi(self):
        errors = docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='true'), deployment('crm-api')])
        self.assertEqual(len(errors), 6)
        self.assertTrue(any('ExternalSecret crm-api-docusign' in e for e in errors))
        self.assertTrue(errors[-1].startswith('Deployment crm-api nenačítá'))

    def test_zapnuty_konektor_se_spatnym_zdrojem_tajemstvi(self):
        docs = [config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='true', **ACCOUNT), secret((('DOCUSIGN_PRIVATE_KEY', 'crm/api'),)), deployment('crm-api-docusign')]
        errors = docusign.check(docs)
        self.assertEqual(len(errors), 2)
        self.assertIn('DOCUSIGN_PRIVATE_KEY', errors[0])
        self.assertIn('INBOUND_SECRET_DOCUSIGN', errors[1])

    def test_vypnuty_konektor_bez_tajemstvi(self):
        errors = docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='false'), secret()])
        self.assertEqual(errors, ['vypnutý konektor DocuSign nesmí mít tajemství z crm/docusign, používá ho crm-api-docusign'])
        self.assertIn('true nebo false', docusign.check([config(DOCUSIGN_ENVIRONMENT='demo', DOCUSIGN_ENABLED='ano')])[0])


if __name__ == '__main__':
    unittest.main()
