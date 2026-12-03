"""Testy zápisu digestu do overlay (ADR-117)."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('digest', Path(__file__).with_name('set-image-digest.py'))
digest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(digest)

OVERLAY = """# komentář zůstane
images:
  - name: crm-api
    newName: ghcr.io/developercz/crm-api
    digest: sha256:0000000000000000000000000000000000000000000000000000000000000000
  - name: crm-web
    newName: ghcr.io/developercz/crm-web
    digest: sha256:0000000000000000000000000000000000000000000000000000000000000000
"""
NEW = 'sha256:' + 'ab' * 32


class SetImageDigest(unittest.TestCase):
    def test_changes_only_the_named_image(self):
        out = digest.set_digest(OVERLAY, 'crm-web', NEW)
        self.assertEqual(digest.digest_of(out, 'crm-web'), NEW)
        self.assertEqual(digest.digest_of(out, 'crm-api'), 'sha256:' + '0' * 64)
        self.assertIn('# komentář zůstane', out)
        self.assertEqual(len(out.splitlines()), len(OVERLAY.splitlines()))

    def test_unknown_image_fails(self):
        with self.assertRaises(SystemExit):
            digest.set_digest(OVERLAY, 'crm-api-migrate', NEW)

    def test_invalid_digest_fails(self):
        with self.assertRaises(SystemExit):
            digest.set_digest(OVERLAY, 'crm-api', 'sha256:abc')

    def test_every_overlay_has_both_images(self):
        for overlay in Path(__file__).parent.joinpath('overlays').iterdir():
            text = overlay.joinpath('kustomization.yaml').read_text(encoding='utf-8')
            for image in ('crm-api', 'crm-web'):
                self.assertRegex(digest.digest_of(text, image), r'^sha256:[a-f0-9]{64}$', f'{overlay.name} {image}')


if __name__ == '__main__':
    unittest.main()
