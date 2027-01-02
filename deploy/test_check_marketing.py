import copy
import importlib.util
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('check_marketing', HERE / 'check-marketing.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def render():
    # Vyrenderované overlay dev je v testu nahrazené minimálním výřezem, aby test nepotřeboval kustomize.
    docs = []
    ns = 'marketing-dev'
    docs.append({'kind': 'ConfigMap', 'metadata': {'name': 'marketing-abc', 'namespace': ns}, 'data': {'MARKETING_ENVIRONMENT': 'dev', 'EMAIL_TRANSPORT': 'disabled'}})
    for proc in mod.PROCESSES:
        docs.append({'kind': 'Deployment', 'metadata': {'name': f'marketing-{proc}', 'namespace': ns}, 'spec': {'template': {'spec': {'containers': [{'image': 'ghcr.io/x/marketing-api@sha256:' + 'a' * 64, 'env': [{'name': 'MARKETING_PROCESS', 'value': proc}]}]}}}})
    docs.append({'kind': 'Job', 'metadata': {'name': 'marketing-migrate', 'namespace': ns, 'annotations': {'argocd.argoproj.io/hook': 'PreSync'}}, 'spec': {'template': {'spec': {'containers': [{'env': [{'name': 'APP_DB_ROLE', 'value': 'marketing_app'}, {'name': 'MARKETING_DB_ENVIRONMENT', 'value': 'dev'}]}]}}}})
    docs.append({'kind': 'NetworkPolicy', 'metadata': {'name': 'default-deny', 'namespace': ns}, 'spec': {'podSelector': {}, 'policyTypes': ['Ingress', 'Egress']}})
    ing = lambda name, host, paths: {'kind': 'Ingress', 'metadata': {'name': name, 'namespace': ns}, 'spec': {'rules': [{'host': host, 'http': {'paths': [{'path': p, 'backend': {'service': {'name': s}}} for p, s in paths]}}]}}
    docs.append(ing('marketing', 'marketing.dev', [('/v1', 'marketing-api'), ('/', 'marketing-web')]))
    docs.append(ing('marketing-public', 'forms.dev', [('/v1/public', 'marketing-public')]))
    docs.append(ing('marketing-inbound', 'inbound.dev', [('/v1/inbound', 'marketing-inbound')]))
    docs.append({'kind': 'ExternalSecret', 'metadata': {'name': 'marketing-inbound', 'namespace': ns}, 'spec': {'secretStoreRef': {'name': 'marketing'}, 'data': [{'secretKey': 'DATABASE_URL', 'remoteRef': {'key': 'marketing/api'}}]}})
    docs.append({'kind': 'PrometheusRule', 'metadata': {'name': 'marketing', 'namespace': ns}, 'spec': {'groups': [{'name': 'g', 'rules': [{'alert': 'MarketingDeadLetter', 'expr': 'vector(1)', 'labels': {'severity': 'warning'}, 'annotations': {'summary': 's', 'runbook': 'docs/marketing/provoz/provoz.md', 'runbook_url': 'https://github.com/developercz/crm/blob/main/docs/marketing/provoz/provoz.md#marketingdeadletter'}}]}]}})
    return docs


class CheckMarketingTest(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(mod.check(render()), [])

    def mutate(self, fn):
        docs = copy.deepcopy(render())
        fn(docs)
        return mod.check(docs)

    def test_public_path_on_app_host(self):
        errors = self.mutate(lambda d: next(x for x in d if x['kind'] == 'Ingress' and x['metadata']['name'] == 'marketing')['spec']['rules'][0]['http']['paths'].append({'path': '/v1/public', 'backend': {'service': {'name': 'marketing-api'}}}))
        self.assertTrue(any('/v1/public' in e for e in errors))

    def test_inbound_extra_path(self):
        errors = self.mutate(lambda d: next(x for x in d if x['kind'] == 'Ingress' and x['metadata']['name'] == 'marketing-inbound')['spec']['rules'][0]['http']['paths'].append({'path': '/v1', 'backend': {'service': {'name': 'marketing-api'}}}))
        self.assertTrue(any('marketing-inbound' in e for e in errors))

    def test_wrong_process_and_namespace(self):
        def fn(d):
            dep = next(x for x in d if x['metadata']['name'] == 'marketing-worker')
            dep['spec']['template']['spec']['containers'][0]['env'][0]['value'] = 'api'
            dep['metadata']['namespace'] = 'crm-dev'
        errors = self.mutate(fn)
        self.assertTrue(any('MARKETING_PROCESS' in e for e in errors))
        self.assertTrue(any('namespace crm-dev' in e for e in errors))

    def test_secret_outside_marketing_and_journal_key_for_inbound(self):
        def fn(d):
            es = next(x for x in d if x['kind'] == 'ExternalSecret')
            es['spec']['data'].append({'secretKey': 'CONSENT_JOURNAL_S3_ACCESS_KEY_ID', 'remoteRef': {'key': 'crm/storage'}})
        errors = self.mutate(fn)
        self.assertTrue(any('není pod marketing/' in e for e in errors))
        self.assertTrue(any('inbound nesmí' in e for e in errors))

    def test_memory_transport_in_prod(self):
        def fn(d):
            d[0]['data'] = {'MARKETING_ENVIRONMENT': 'prod', 'EMAIL_TRANSPORT': 'memory'}
        self.assertTrue(any('EMAIL_TRANSPORT' in e for e in self.mutate(fn)))

    def test_migrate_environment_and_hook(self):
        def fn(d):
            job = next(x for x in d if x['kind'] == 'Job')
            job['metadata']['annotations'] = {}
            job['spec']['template']['spec']['containers'][0]['env'][1]['value'] = 'prod'
        errors = self.mutate(fn)
        self.assertTrue(any('PreSync' in e for e in errors))
        self.assertTrue(any('MARKETING_DB_ENVIRONMENT' in e for e in errors))

    def test_missing_default_deny_and_runbook(self):
        def fn(d):
            d[:] = [x for x in d if x['kind'] != 'NetworkPolicy']
            next(x for x in d if x['kind'] == 'PrometheusRule')['spec']['groups'][0]['rules'][0]['annotations']['runbook'] = 'docs/neni.md'
        errors = self.mutate(fn)
        self.assertTrue(any('default-deny' in e for e in errors))
        self.assertTrue(any('runbook' in e for e in errors))

    def test_runbook_url_and_section(self):
        def wrong_url(d):
            next(x for x in d if x['kind'] == 'PrometheusRule')['spec']['groups'][0]['rules'][0]['annotations']['runbook_url'] = 'https://example.com/runbook'
        self.assertTrue(any('runbook_url musí být' in e for e in self.mutate(wrong_url)))

        def no_section(d):
            rule = next(x for x in d if x['kind'] == 'PrometheusRule')['spec']['groups'][0]['rules'][0]
            rule['alert'] = 'MarketingNeexistujici'
            rule['annotations']['runbook_url'] = 'https://github.com/developercz/crm/blob/main/docs/marketing/provoz/provoz.md#marketingneexistujici'
        self.assertTrue(any('nemá oddíl ### MarketingNeexistujici' in e for e in self.mutate(no_section)))

    def test_ses_secrets_only_for_worker(self):
        def fn(d):
            es = next(x for x in d if x['kind'] == 'ExternalSecret')
            es['spec']['data'].append({'secretKey': 'SES_SECRET_ACCESS_KEY', 'remoteRef': {'key': 'marketing/ses'}})
            dep = next(x for x in d if x['metadata']['name'] == 'marketing-inbound')
            dep['spec']['template']['spec']['containers'][0]['envFrom'] = [{'secretRef': {'name': 'marketing-ses'}}]
        errors = self.mutate(fn)
        self.assertTrue(any('patří jen do marketing-ses' in e for e in errors))
        self.assertTrue(any('marketing-inbound: tajemství marketing-ses' in e for e in errors))

    def test_ses_transport_needs_tenants_secret_and_worker_env(self):
        def fn(d):
            d[0]['data']['EMAIL_TRANSPORT'] = 'ses'
        errors = self.mutate(fn)
        self.assertTrue(any('SES_TENANTS' in e for e in errors))
        self.assertTrue(any('ExternalSecret marketing-ses' in e for e in errors))
        self.assertTrue(any('envFrom marketing-ses' in e for e in errors))

        def ok(d):
            d[0]['data']['EMAIL_TRANSPORT'] = 'ses'
            d[0]['data']['SES_TENANTS'] = '{"7e000000-0000-4000-8000-000000000001":{"configuration_sets":{"transactional":"a","bulk":"b"},"topic_arns":["arn:aws:sns:eu-central-1:123456789012:x"]}}'
            d.append({'kind': 'ExternalSecret', 'metadata': {'name': 'marketing-ses', 'namespace': 'marketing-dev'}, 'spec': {'secretStoreRef': {'name': 'marketing'}, 'data': [{'secretKey': 'SES_ACCESS_KEY_ID', 'remoteRef': {'key': 'marketing/ses'}}]}})
            dep = next(x for x in d if x['metadata']['name'] == 'marketing-worker')
            dep['spec']['template']['spec']['containers'][0]['envFrom'] = [{'secretRef': {'name': 'marketing-ses'}}]
        self.assertEqual(self.mutate(ok), [])


if __name__ == '__main__':
    unittest.main()
