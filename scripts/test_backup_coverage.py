"""Registry coverage tests; disposable directories only."""
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    'backup', pathlib.Path(__file__).with_name('backup-registered-brains.py'))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

class CoverageTests(unittest.TestCase):
    def test_unchanged(self):
        self.assertEqual(backup.coverage_delta({'a'}, {'a'}),
                         {'added_roots': 0, 'removed_roots': 0, 'coverage_current': True})

    def test_new_brain(self):
        self.assertEqual(backup.coverage_delta({'a'}, {'a', 'b'}),
                         {'added_roots': 1, 'removed_roots': 0, 'coverage_current': False})

    def test_replaced_brain_same_count(self):
        self.assertEqual(backup.coverage_delta({'a'}, {'b'}),
                         {'added_roots': 1, 'removed_roots': 1, 'coverage_current': False})

    def test_registry_resolution(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(backup.registry_roots([{'exists': True, 'brain_path': tmp}]),
                             {str(pathlib.Path(tmp).resolve())})

    def test_missing_and_empty(self):
        for inventory in ([], [{'exists': False, 'name': 'fixture'}]):
            with self.assertRaises(RuntimeError):
                backup.registry_roots(inventory)

if __name__ == '__main__':
    unittest.main()
