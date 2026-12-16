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

class ReceiptTests(unittest.TestCase):
    def test_failed_attempt_preserves_last_success(self):
        import json
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp) / 'status.json'
            success = pathlib.Path(tmp) / 'last-success.json'
            good = {'ok': True, 'snapshot': 'fixture'}
            backup.record_receipt(state, success, good)
            backup.record_receipt(state, success, {'ok': False, 'error': 'fixture'})
            self.assertEqual(json.loads(success.read_text()), good)
            self.assertFalse(json.loads(state.read_text())['ok'])
            self.assertEqual(success.stat().st_mode & 0o777, 0o600)
            self.assertEqual(sorted(p.name for p in pathlib.Path(tmp).iterdir()),
                             ['last-success.json', 'status.json'])

    def test_new_success_replaces_old_receipt(self):
        import json
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp) / 'status.json'
            success = pathlib.Path(tmp) / 'last-success.json'
            backup.record_receipt(state, success, {'ok': True, 'snapshot': 'first'})
            backup.record_receipt(state, success, {'ok': True, 'snapshot': 'second'})
            self.assertEqual(json.loads(success.read_text())['snapshot'], 'second')

if __name__ == '__main__':
    unittest.main()
