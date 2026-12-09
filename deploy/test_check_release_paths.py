"""Testy kontroly cest release (ADR-126)."""
import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('paths', Path(__file__).with_name('check-release-paths.py'))
paths = importlib.util.module_from_spec(spec)
spec.loader.exec_module(paths)

WORKFLOW = """on:
  push:
    branches: [main]
    paths: ['apps/**', 'package.json', 'Dockerfile', 'Dockerfile.web', 'docs/api/*.yaml']
"""


class CheckReleasePaths(unittest.TestCase):
    def repo(self, dockerfile: str) -> Path:
        root = Path(tempfile.mkdtemp())
        (root / '.github/workflows').mkdir(parents=True)
        (root / '.github/workflows/release.yml').write_text(WORKFLOW)
        (root / 'apps/api').mkdir(parents=True)
        (root / 'docs/api').mkdir(parents=True)
        (root / 'docs/events').mkdir(parents=True)
        (root / 'Dockerfile').write_text(dockerfile)
        (root / 'Dockerfile.web').write_text('FROM x\nCOPY package.json ./\n')
        return root

    def test_pokryte_zdroje_projdou(self):
        root = self.repo('FROM x\nCOPY package.json ./\nCOPY apps/api apps/api\nCOPY docs/api/v1.yaml ./c.yaml\nCOPY --from=build /out ./out\n')
        self.assertEqual(paths.uncovered(root), [])

    def test_nepokryty_adresar_a_soubor_se_nahlasi(self):
        root = self.repo('FROM x\nCOPY docs/events ./events\nCOPY tsconfig.base.json ./\n')
        self.assertEqual(paths.uncovered(root), ['Dockerfile: docs/events', 'Dockerfile: tsconfig.base.json'])

    def test_hvezdicka_neprekroci_lomitko(self):
        root = self.repo('FROM x\nCOPY docs/api/old/v1.yaml ./\n')
        self.assertEqual(paths.uncovered(root), ['Dockerfile: docs/api/old/v1.yaml'])

    def test_skutecny_repozitar(self):
        self.assertEqual(paths.uncovered(Path(__file__).resolve().parent.parent), [])


if __name__ == '__main__':
    unittest.main()
