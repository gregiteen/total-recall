"""Shared backup/mirror lock tests using disposable files only."""
import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    'mirror', pathlib.Path(__file__).with_name('mirror-encrypted-brain-backup.py'))
mirror = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mirror)

class BackupLockTests(unittest.TestCase):
    def test_competing_lock_refused_and_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / 'fixture.lock'
            fd = mirror.acquire_lock(lock)
            try:
                with self.assertRaises(BlockingIOError):
                    mirror.acquire_lock(lock)
            finally:
                os.close(fd)
            os.close(mirror.acquire_lock(lock))

    def test_child_inherits_lock_without_releasing_parent(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / 'fixture.lock'
            fd = mirror.acquire_lock(lock)
            try:
                subprocess.run([sys.executable, __file__, '--check-inherited', str(lock), str(fd)],
                               check=True, pass_fds=(fd,))
                with self.assertRaises(BlockingIOError):
                    mirror.acquire_lock(lock)
            finally:
                os.close(fd)

    def test_wrong_descriptor_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / 'fixture.lock'
            fd = mirror.acquire_lock(lock)
            other = mirror.acquire_lock(pathlib.Path(tmp) / 'other.lock')
            try:
                with self.assertRaisesRegex(RuntimeError, 'identity mismatch'):
                    mirror.acquire_lock(lock, other)
            finally:
                os.close(other)
                os.close(fd)

    def test_symlink_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / 'target').touch()
            (root / 'fixture.lock').symlink_to(root / 'target')
            with self.assertRaises(OSError):
                mirror.acquire_lock(root / 'fixture.lock')

if __name__ == '__main__':
    if len(sys.argv) == 4 and sys.argv[1] == '--check-inherited':
        mirror.acquire_lock(pathlib.Path(sys.argv[2]), int(sys.argv[3]))
    else:
        unittest.main()
