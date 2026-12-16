import datetime
import importlib.util
import pathlib
import unittest

spec=importlib.util.spec_from_file_location('check',pathlib.Path(__file__).with_name('check-brain-backup.py'))
check=importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.now=datetime.datetime.now(datetime.timezone.utc)
        self.receipt={'ok':True,'local_verified':True,'unique_roots':1,
                      'github_commit':'a'*40,'snapshot':'b'*64,'finished_at':self.now.isoformat()}
        self.roots={'fixture'}
        self.local={'snapshots/'+'b'*64:'c'*40}
        self.remote={'sha':'a'*40,'truncated':False,'tree':[
            {'type':'blob','path':k,'sha':v} for k,v in self.local.items()]}

    def check(self):
        return check.evidence(self.receipt,self.roots,{'fixture'},self.local,self.remote,24,self.now)

    def test_valid_upload_not_restore(self):
        result=self.check()
        self.assertTrue(result['upload_verified'])
        self.assertFalse(result['upgrade_ready'])

    def test_added_root(self):
        self.roots.add('new')
        self.assertFalse(self.check()['upload_verified'])

    def test_changed_blob(self):
        self.remote['tree'][0]['sha']='d'*40
        self.assertFalse(self.check()['upload_verified'])

    def test_stale_receipt(self):
        self.receipt['finished_at']=(self.now-datetime.timedelta(hours=25)).isoformat()
        self.assertFalse(self.check()['upload_verified'])

    def test_partial_tree(self):
        self.remote['truncated']=True
        self.assertFalse(self.check()['upload_verified'])

    def test_missing_snapshot(self):
        self.receipt['snapshot']='f'*64
        self.assertFalse(self.check()['upload_verified'])

    def test_failed_attempt(self):
        self.receipt['ok']=False
        self.assertFalse(self.check()['upload_verified'])

if __name__=='__main__':
    unittest.main()
