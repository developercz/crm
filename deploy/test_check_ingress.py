"""Testy kontroly Ingressů hostu inbound (ADR-141)."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('ingress', Path(__file__).with_name('check-ingress.py'))
ingress = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ingress)


def inbound(**over):
    doc = {
        'kind': 'Ingress',
        'metadata': {'name': 'crm-inbound'},
        'spec': {
            'tls': [{'hosts': ['inbound.example.cz']}],
            'rules': [{'host': 'inbound.example.cz', 'http': {'paths': [
                {'path': '/v1/inbound', 'pathType': 'Prefix', 'backend': {'service': {'name': 'crm-api'}}}]}}],
        },
    }
    doc['spec'].update(over)
    return doc


def crm(path='/v1', host='crm.example.cz'):
    return {
        'kind': 'Ingress',
        'metadata': {'name': 'crm'},
        'spec': {'tls': [{'hosts': [host]}], 'rules': [{'host': host, 'http': {'paths': [
            {'path': path, 'pathType': 'Prefix', 'backend': {'service': {'name': 'crm-api'}}}]}}]},
    }


class CheckIngress(unittest.TestCase):
    def test_platny_render_projde(self):
        self.assertEqual(ingress.check([crm(), inbound()]), [])

    def test_chybi_ingress_inbound(self):
        self.assertEqual(len(ingress.check([crm()])), 1)

    def test_jina_cesta_je_chyba(self):
        doc = inbound()
        doc['spec']['rules'][0]['http']['paths'][0]['path'] = '/v1'
        self.assertIn('není /v1/inbound', ingress.check([crm(), doc])[0])

    def test_druha_cesta_je_chyba(self):
        doc = inbound()
        doc['spec']['rules'][0]['http']['paths'].append({'path': '/', 'pathType': 'Prefix', 'backend': {'service': {'name': 'crm-web'}}})
        self.assertTrue(any('právě jednu cestu' in e for e in ingress.check([crm(), doc])))

    def test_jiny_ingress_na_hostu_inbound(self):
        errors = ingress.check([crm(host='inbound.example.cz'), inbound()])
        self.assertTrue(any('patří jen crm-inbound' in e for e in errors))

    def test_certifikat_pokryva_jiny_host(self):
        doc = inbound(tls=[{'hosts': ['inbound.example.cz', 'crm.example.cz']}])
        self.assertTrue(any('certifikát' in e for e in ingress.check([crm(), doc])))

    def test_vychozi_host_base_projde(self):
        self.assertEqual(ingress.check([crm(host='crm.example.invalid'), inbound()]), [])


if __name__ == '__main__':
    unittest.main()
