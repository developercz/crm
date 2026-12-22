"""Testy kontroly pravidel Promethea a tvaru pravidel v deploy/base (docs/provoz/observabilita-slo.md)."""
import copy
import importlib.util
import unittest
from pathlib import Path

import yaml

spec = importlib.util.spec_from_file_location('rules', Path(__file__).with_name('check-prometheus-rules.py'))
rules = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rules)

BASE = Path(__file__).with_name('base')


def base_docs():
    docs = []
    for name in ['prometheusrule.yaml', 'prometheusrule-slo.yaml', 'podmonitor.yaml']:
        docs += list(yaml.safe_load_all((BASE / name).read_text(encoding='utf-8')))
    return docs


def slo(docs):
    return next(d for d in docs if d.get('kind') == 'PrometheusRule' and d['metadata']['name'] == 'crm-api-slo')


class BaseRules(unittest.TestCase):
    def test_pravidla_base_projdou(self):
        self.assertEqual(rules.check(base_docs()), [])

    def test_kazde_okno_alertu_ma_zaznam_podilu(self):
        doc = slo(base_docs())
        records = {r['record'] for g in doc['spec']['groups'] for r in g['rules'] if 'record' in r}
        exprs = ' '.join(r['expr'] for g in doc['spec']['groups'] for r in g['rules'] if 'alert' in r)
        for used in set(__import__('re').findall(r'crm:api_error_ratio:rate\w+', exprs)):
            self.assertIn(used, records)
        for w in ['5m', '30m', '1h', '2h', '6h', '1d', '3d']:
            self.assertIn(f'crm:api_error_ratio:rate{w}', exprs)

    def test_definice_chyby_slo(self):
        doc = slo(base_docs())
        errors = next(r['expr'] for g in doc['spec']['groups'] for r in g['rules'] if r.get('record') == 'crm:api_errors:rate5m')
        self.assertIn('status=~"5.."', errors)
        self.assertIn('problem!~"module-disabled|connector-unavailable|upstream-throttled"', errors)
        self.assertIn('operation!="unmatched"', errors)
        self.assertIn('job="crm-api"', errors)

    def test_prahy_burn_rate_podle_sre_workbook(self):
        doc = slo(base_docs())
        alerts = {r['alert']: r for g in doc['spec']['groups'] for r in g['rules'] if 'alert' in r}
        fast = alerts['CrmApiErrorBudgetBurnFast']
        self.assertIn('(14.4 * 0.005)', fast['expr'])
        self.assertIn('(6 * 0.005)', fast['expr'])
        self.assertEqual(fast['labels']['severity'], 'critical')
        slow = alerts['CrmApiErrorBudgetBurnSlow']
        self.assertIn('(3 * 0.005)', slow['expr'])
        self.assertEqual(slow['labels']['severity'], 'warning')


def api_rules(docs):
    doc = next(d for d in docs if d.get('kind') == 'PrometheusRule' and d['metadata']['name'] == 'crm-api')
    return {r.get('alert') or r.get('record'): r for g in doc['spec']['groups'] for r in g['rules']}


class SensitiveAndErasureRules(unittest.TestCase):
    def test_zadosti_o_vymaz_po_lhute_jsou_critical(self):
        alert = api_rules(base_docs())['CrmErasureRequestsOverdue']
        self.assertEqual(alert['labels']['severity'], 'critical')
        self.assertIn('max by (namespace) (crm_erasure_requests_overdue)', alert['expr'])

    def test_novy_drzitel_citliveho_opravneni_jednou_na_zmenu_bez_udaju_uzivatele(self):
        r = api_rules(base_docs())
        self.assertEqual(r['namespace:crm_sensitive_access_grants:max']['expr'], 'max by (namespace) (crm_sensitive_access_grants_total)')
        alert = r['CrmSensitiveAccessGranted']
        # Nárůst agregátu za okno, ne trvalá podmínka, a bez for, aby se změna nehlásila se zpožděním.
        self.assertIn('delta(namespace:crm_sensitive_access_grants:max[15m])', alert['expr'])
        self.assertNotIn('for', alert)
        self.assertEqual(set(alert['labels']), {'severity'})
        # Nový držitel citlivého oprávnění je bezpečnostní incident, dokud se neověří schválení (ADR-165).
        self.assertEqual(alert['labels']['severity'], 'critical')
        self.assertNotRegex(alert['annotations']['summary'], r'\$labels\.(?!namespace)')


class Check(unittest.TestCase):
    def test_alert_bez_severity_a_runbooku(self):
        docs = base_docs()
        bad = copy.deepcopy(slo(docs))
        bad['metadata']['name'] = 'jiny'
        bad['spec']['groups'] = [{'name': 'x', 'rules': [{'alert': 'Bez', 'expr': 'up == 0', 'annotations': {'summary': 's', 'runbook': 'docs/neni.md'}}]}]
        errors = rules.check(docs + [bad])
        self.assertTrue(any('severity' in e for e in errors))
        self.assertTrue(any('docs/neni.md' in e for e in errors))

    def test_zaznam_spatneho_tvaru_a_dvojity_alert(self):
        docs = base_docs()
        extra = {'kind': 'PrometheusRule', 'metadata': {'name': 'x'}, 'spec': {'groups': [{'name': 'y', 'rules': [
            {'record': 'spatny_nazev', 'expr': 'up'},
            {'alert': 'CrmApiTargetsDown', 'expr': 'up == 0', 'labels': {'severity': 'critical'}, 'annotations': {'summary': 's', 'runbook': 'docs/provoz/observabilita-slo.md'}},
        ]}]}}
        errors = rules.check(docs + [extra])
        self.assertTrue(any('spatny_nazev' in e for e in errors))
        self.assertTrue(any('CrmApiTargetsDown je dvakrát' in e for e in errors))

    def test_chybejici_podmonitor(self):
        docs = [d for d in base_docs() if d.get('kind') != 'PodMonitor']
        self.assertIn('chybí PodMonitor crm-api', rules.check(docs))


if __name__ == '__main__':
    unittest.main()
