"""Testy rozhodnutí o přeskočení CI u změn jen v dokumentaci (ADR-153)."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('docs_only', Path(__file__).with_name('ci-docs-only.py'))
docs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(docs)


class DocsOnly(unittest.TestCase):
    def test_jen_dokumentace_a_markdown_v_koreni(self):
        self.assertTrue(docs.docs_only(['docs/adr/adr-register.md', 'docs/plan/zadani/README.md', 'CLAUDE.md']))

    def test_kontrakt_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['docs/adr/adr-register.md', 'docs/api/crm-openapi-v1.26.yaml']))

    def test_schema_udalosti_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['docs/events/schemas/deal.created.v1.json']))

    def test_kod_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['docs/plan/backlog-po-revizi.md', 'apps/api/src/app.ts']))

    def test_markdown_mimo_koren_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['apps/web/README.md']))

    def test_zmena_workflow_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['.github/workflows/ci.yml']))

    def test_prazdny_seznam_kontroly_nepreskoci(self):
        self.assertFalse(docs.docs_only([]))
        self.assertFalse(docs.docs_only(['', '  ']))


if __name__ == '__main__':
    unittest.main()
