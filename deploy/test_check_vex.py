"""Testy kontroly výjimek VEX (ADR-166)."""
import datetime
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('vex', Path(__file__).with_name('check-vex.py'))
vex = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vex)

TODAY = datetime.date(2026, 12, 22)


def statement(**changes):
    st = {
        'vulnerability': {'name': 'CVE-2026-0001'},
        'products': [{'@id': 'pkg:npm/tar@7.5.22'}],
        'status': 'not_affected',
        'justification': 'vulnerable_code_not_in_execute_path',
        'impact_statement': 'Zranitelná funkce rozbalení archivu se v image za běhu nikdy nevolá.',
        'timestamp': '2026-12-22T00:00:00Z',
        'crm_expires': '2027-03-31',
    }
    st.update(changes)
    return {k: v for k, v in st.items() if v is not None}


def doc(*statements):
    return {'@context': 'https://openvex.dev/ns/v0.2.0', 'statements': list(statements)}


class CheckVex(unittest.TestCase):
    def test_platna_vyjimka_projde(self):
        self.assertEqual(vex.check(doc(statement()), TODAY), ([], []))

    def test_prazdny_dokument_projde(self):
        self.assertEqual(vex.check(doc(), TODAY), ([], []))

    def test_vyprsela_vyjimka_selze(self):
        errors, _ = vex.check(doc(statement(crm_expires='2026-12-22')), TODAY)
        self.assertEqual(errors, ['prohlášení 0 (CVE-2026-0001): výjimka vypršela 2026-12-22'])

    def test_brzy_vyprsi_jen_varuje(self):
        errors, warnings = vex.check(doc(statement(crm_expires='2027-01-03')), TODAY)
        self.assertEqual(errors, [])
        self.assertEqual(warnings, ['prohlášení 0 (CVE-2026-0001): výjimka vyprší 2027-01-03'])

    def test_bez_data_vyprseni_selze(self):
        errors, _ = vex.check(doc(statement(crm_expires=None)), TODAY)
        self.assertIn('crm_expires musí být datum RRRR-MM-DD', errors[0])

    def test_neplatne_datum_selze(self):
        errors, _ = vex.check(doc(statement(crm_expires='2027-02-30')), TODAY)
        self.assertIn('není platné datum', errors[0])

    def test_bez_zduvodneni_selze(self):
        errors, _ = vex.check(doc(statement(impact_statement='nevadí')), TODAY)
        self.assertIn('impact_statement', errors[0])

    def test_jiny_stav_nez_not_affected_selze(self):
        errors, _ = vex.check(doc(statement(status='affected')), TODAY)
        self.assertIn('status not_affected', errors[0])

    def test_neznamy_duvod_selze(self):
        errors, _ = vex.check(doc(statement(justification='nemame_cas')), TODAY)
        self.assertIn('justification', errors[0])

    def test_produkt_musi_byt_package_url(self):
        errors, _ = vex.check(doc(statement(products=[{'@id': 'ghcr.io/developercz/crm-api'}])), TODAY)
        self.assertIn('není package URL', errors[0])

    def test_bez_id_zranitelnosti_a_casu_selze(self):
        errors, _ = vex.check(doc(statement(vulnerability={}, timestamp=None)), TODAY)
        self.assertEqual(len(errors), 2)

    def test_main_vraci_chybu_pro_vyprselou(self):
        path = Path(tempfile.mkdtemp()) / 'vex.json'
        path.write_text(json.dumps(doc(statement(crm_expires='2026-12-01'))))
        self.assertEqual(vex.main([str(path), '--today', '2026-12-22']), 1)
        self.assertEqual(vex.main([str(path), '--today', '2026-11-01']), 0)

    def test_soubor_v_repozitari_je_platny(self):
        path = Path(__file__).resolve().parent.parent / 'security/vex.openvex.json'
        self.assertEqual(vex.main([str(path)]), 0)


if __name__ == '__main__':
    unittest.main()
