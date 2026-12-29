"""Testy veřejné části kontraktu pro integrátory (ADR-215, tools/ci/public-contract.py)."""
import importlib.util
import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('public_contract', ROOT / 'tools' / 'ci' / 'public-contract.py')
pc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pc)


class PublicContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = yaml.safe_load(pc.latest_contract().read_text(encoding='utf-8'))
        cls.public = pc.build(cls.doc)

    def ops(self, doc):
        return {op['operationId'] for item in doc['paths'].values() for m, op in item.items() if m in pc.METHODS}

    def test_jen_operace_pro_integrace(self):
        expected = {op['operationId'] for item in self.doc['paths'].values() for m, op in item.items() if m in pc.METHODS and op.get('x-integration-access') is True}
        self.assertEqual(self.ops(self.public), expected)
        for forbidden in ['getEmailBody', 'convertLead', 'updatePolicies', 'exportReport', 'createErasureRequest', 'listIntegrationClients', 'listAudit']:
            self.assertNotIn(forbidden, self.ops(self.public))
        for path in self.public['paths']:
            self.assertFalse(path.startswith('/v1/settings'), path)

    def test_bez_internich_rozsireni_a_s_uzavrenymi_odkazy(self):
        # Jediné povolené rozšíření je katalog odebíratelných událostí na nejvyšší úrovni (ADR-256).
        text = yaml.safe_dump({k: v for k, v in self.public.items() if k != 'x-webhook-events'})
        self.assertIsNone(re.search(r'^\s*x-', text, re.M))
        refs = set(re.findall(r"#/components/(\w+)/(\w+)", text))
        for kind, name in refs:
            self.assertIn(name, self.public['components'][kind], f'{kind}/{name}')
        self.assertIn('webhooks', self.public)
        self.assertIn('WebhookPayload', self.public['components']['schemas'])
        self.assertNotIn('IntegrationClientCreate', self.public['components']['schemas'])

    def test_katalog_udalosti_odpovida_kontraktu(self):
        events = self.doc['x-webhook-events']['events']
        self.assertEqual(self.public['x-webhook-events'], {t: {k: events[t][k] for k in ('version', 'record', 'permission')} for t in sorted(events)})

    def test_ulozeny_soubor_odpovida_kontraktu(self):
        self.assertEqual(pc.OUT.read_text(encoding='utf-8'), pc.render(self.doc))

    def test_strip_odstrani_rozsireni_v_hloubce(self):
        self.assertEqual(pc.strip_extensions({'a': {'x-b': 1, 'c': [{'x-d': 2, 'e': 3}]}}), {'a': {'c': [{'e': 3}]}})


if __name__ == '__main__':
    unittest.main()
