"""Testy kontroly strany API pro kvóty v manifestech (ADR-163)."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('quota', Path(__file__).with_name('check-quota.py'))
quota = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quota)


def config(**data):
    return {'kind': 'ConfigMap', 'metadata': {'name': 'crm-api-abc123'}, 'data': {'S3_BUCKET': 'crm', 'API_MAX_REPLICAS': '6', **data}}


def secret(keys=(('REDIS_URL', 'crm/redis'), ('REDIS_CA', 'crm/redis'))):
    return {'kind': 'ExternalSecret', 'metadata': {'name': 'crm-api'},
            'spec': {'data': [{'secretKey': k, 'remoteRef': {'key': s, 'property': 'x'}} for k, s in keys]}}


def hpa(n=6):
    return {'kind': 'HorizontalPodAutoscaler', 'metadata': {'name': 'crm-api'}, 'spec': {'maxReplicas': n}}


def netpol(labels=None, ports=(6379,)):
    return {'kind': 'NetworkPolicy', 'metadata': {'name': 'crm-api-redis'},
            'spec': {'podSelector': {'matchLabels': labels or {'app.kubernetes.io/name': 'crm-api'}},
                     'egress': [{'ports': [{'port': p} for p in ports]}]}}


class CheckQuota(unittest.TestCase):
    def test_v_poradku(self):
        self.assertEqual(quota.check([config(), secret(), hpa(), netpol()]), [])

    def test_tajemstvi_jen_ze_spravce_klicu(self):
        errors = quota.check([config(REDIS_URL='redis://x'), secret((('REDIS_URL', 'crm/api'),)), hpa(), netpol()])
        self.assertIn('ConfigMap crm-api: REDIS_URL do ConfigMap nepatří (ADR-163)', errors)
        self.assertIn('ExternalSecret crm-api: REDIS_URL musí přicházet z crm/redis (ADR-30, ADR-163)', errors)
        self.assertIn('ExternalSecret crm-api: REDIS_CA musí přicházet z crm/redis (ADR-30, ADR-163)', errors)

    def test_lokalni_rezim_a_zanikla_promenna(self):
        errors = quota.check([config(QUOTA_BACKEND='local', IMPORT_RATE_RESERVE='10'), secret(), hpa(), netpol()])
        self.assertEqual(len(errors), 2)

    def test_pocet_replik_odpovida_hpa(self):
        self.assertIn('ConfigMap crm-api: API_MAX_REPLICAS 6 se liší od maxReplicas HPA 4', quota.check([config(), secret(), hpa(4), netpol()]))
        cfg = config()
        del cfg['data']['API_MAX_REPLICAS']
        self.assertIn('ConfigMap crm-api: chybí API_MAX_REPLICAS (ADR-163)', quota.check([cfg, secret(), hpa(), netpol()]))

    def test_networkpolicy(self):
        self.assertIn('chybí NetworkPolicy crm-api-redis', quota.check([config(), secret(), hpa()]))
        self.assertEqual(len(quota.check([config(), secret(), hpa(), netpol(labels={'app': 'x'}, ports=(6379, 443))])), 2)


if __name__ == '__main__':
    unittest.main()
