"""Exercise Restic recovery against synthetic data only; never read real backups."""
import hashlib
import json
import os
import pathlib
import secrets
import shutil
import subprocess
import tempfile
import unittest

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

class SyntheticRecoveryTest(unittest.TestCase):
    def test_restore_and_corruption_detection(self):
        with tempfile.TemporaryDirectory(prefix='synthetic-recovery-') as tmp:
            root=pathlib.Path(tmp)
            source=root/'fixture-brain'
            source.mkdir()
            (source/'memory-vault').mkdir()
            (source/'memory-vault'/'note.md').write_text('Synthetic recovery fixture\n')
            (source/'binary.dat').write_bytes(bytes(range(256))*128)
            manifest={str(p.relative_to(source)):digest(p) for p in source.rglob('*') if p.is_file()}
            (source/'fixture-manifest.json').write_text(json.dumps(manifest))
            repo=root/'fixture-repo'
            # Ephemeral fixture-only password, unrelated to any production credential.
            env={**os.environ,'RESTIC_PASSWORD':secrets.token_urlsafe(32)}
            env.pop('RESTIC_PASSWORD_FILE',None)
            env.pop('RESTIC_PASSWORD_COMMAND',None)
            def restic(repository,*args,check=True):
                return subprocess.run(['restic','--no-cache','-r',str(repository),*args],
                    env=env,check=check,capture_output=True,text=True,timeout=120)
            restic(repo,'init')
            restic(repo,'backup',str(source),'--tag','synthetic-fixture')
            restic(repo,'check','--read-data')
            snapshots=json.loads(restic(repo,'snapshots','--json').stdout)
            self.assertEqual(len(snapshots),1)
            copy=root/'fixture-replica'
            shutil.copytree(repo,copy)
            target=root/'fixture-restored'
            restic(copy,'restore',snapshots[0]['id'],'--target',str(target),'--verify')
            restored=target/pathlib.Path(str(source).lstrip('/'))
            self.assertEqual(json.loads((restored/'fixture-manifest.json').read_text()),manifest)
            self.assertEqual({str(p.relative_to(restored)):digest(p) for p in restored.rglob('*')
                              if p.is_file() and p.name!='fixture-manifest.json'},manifest)
            pack=next(p for p in (copy/'data').rglob('*') if p.is_file())
            original=pack.read_bytes()
            # Restic makes pack files read-only. Change permissions only on
            # this disposable replica so the corruption test actually runs.
            pack.chmod(pack.stat().st_mode | 0o200)
            pack.write_bytes(bytes([original[0]^1])+original[1:])
            self.assertNotEqual(restic(copy,'check','--read-data',check=False).returncode,0)
            restic(repo,'check','--read-data')

if __name__=='__main__':
    unittest.main()
