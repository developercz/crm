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
        self.assertFalse(docs.docs_only(['docs/adr/adr-register.md', 'docs/api/crm-openapi-v1.54.yaml']))

    def test_schema_udalosti_neni_dokumentace(self):
        self.assertFalse(docs.docs_only(['docs/events/schemas/deal.created.v1.json']))

    def test_schema_deniku_vymazu_neni_dokumentace(self):
        # Schéma kopíruje image a API podle něj ověřuje položky deníku (ADR-148).
        self.assertFalse(docs.docs_only(['docs/provoz/schemas/erasure-journal-entry.v1.json']))
        self.assertTrue(docs.docs_only(['docs/provoz/obnova-ze-zalohy.md']))

    def test_definice_podprocesu_neni_dokumentace(self):
        # Pilotní definice právní kontroly a předprodeje načítají testy API, seed lokálního prostředí a ukázka webu (ADR-144, ADR-175).
        self.assertFalse(docs.docs_only(['docs/provoz/definice/pravni-kontrola-pilot.json']))
        self.assertFalse(docs.docs_only(['docs/provoz/definice/predprodej-pilot.json']))
        self.assertTrue(docs.docs_only(['docs/provoz/docusign-pilot.md']))

    def test_balicek_konfigurace_neni_dokumentace(self):
        # Schéma balíčku kopíruje image a balíčky v config/ kontrolují testy API (ADR-211).
        self.assertFalse(docs.docs_only(['docs/config/config-package.v1.schema.json']))
        self.assertFalse(docs.docs_only(['config/staging/konfigurace.json']))
        self.assertFalse(docs.docs_only(['config/README.md']))

    def test_kontrakt_a_schemata_marketingu_nejsou_dokumentace(self):
        # Kontrakt Marketingu načítá API a generátor typů webu, schémata deníků kopíruje image (ADR-222).
        self.assertFalse(docs.docs_only(['docs/marketing/api/marketing-openapi-v0.1.yaml']))
        self.assertFalse(docs.docs_only(['docs/marketing/provoz/schemas/consent-journal-entry.v1.json']))
        self.assertTrue(docs.docs_only(['docs/marketing/provoz/provoz.md']))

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
