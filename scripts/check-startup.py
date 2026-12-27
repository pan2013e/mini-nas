"""No mount, no production files, no Docker daemon needed."""
import sys, tempfile, unittest, os
from pathlib import Path
from unittest.mock import patch
sys.path[:0]=[str(Path(__file__).resolve().parents[1]/'host')]
from storage_start import admission, remember, resume
from drive_state import atomic
import storagectl

class Boot(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name)
        self.cfg={'bindings':{}}
        self.policy=dict(planHash='P',uuids={},volumes={})
        self.lease=dict(at=100,planHash='P',volumes={})
        self.probe={}
        for i,k in enumerate(('cache','disk1')):
            p=self.base/k
            token=str(i)*32
            (p/'MiniNAS').mkdir(parents=True)
            (p/'MiniNAS/.mini-nas-volume').write_text(token)
            self.cfg['bindings'][k]=dict(mount=str(p),uuid=k,token=token)
            self.policy['uuids'][k]=self.lease['volumes'][k]=k
            self.policy['volumes'][k]=token
            self.probe[k]=dict(online=True)
        for path in ('policy/bindings.json','policy/shares.json','files.json'):atomic(self.base/path,{'ok':True})
    def guard(self,**kw):
        admission(self.cfg,self.policy,{**self.lease,**kw},100,lambda _:self.probe)
    def test_progress_is_advisory(self):
        from storage_snapshot import continued, progress
        initial=progress('100 READ_VERIFY 20/100 12.0 MB/s elapsed 20s STOPPED',101)
        f=self.base/'read.log'
        f.write_text('SENTINELS_OK start/checkpoint/end\n110 READ_VERIFY 30/100 120.0 MB/s elapsed 30s RUNNING')
        self.assertTrue(continued(initial,f,112)['resumed'])
        f.write_text('SENTINELS_OK start/checkpoint/end\n120 PASS 100/100 120.0 MB/s elapsed 120s ALL_BYTES_VERIFIED')
        self.assertEqual(continued(initial,f,121)['state'],'review')
        f.chmod(0o666)
        self.assertEqual(continued(initial,f,121),initial)

    def test_lease(self):
        self.guard()
        for opts in ({'at':0},{'at':110},{'at':None},{'planHash':'old'},{'volumes':{'cache':'cache','disk1':'other'}}):
            with self.assertRaises(ValueError):self.guard(**opts)
        self.probe['disk1']['online']=False
        with self.assertRaises(ValueError):self.guard()
    def test_no_mount_creation(self):
        f=self.base/'disk1/MiniNAS/.mini-nas-volume'
        f.write_text('0'*32)
        with self.assertRaises(ValueError):self.guard()
        f.unlink()
        f.symlink_to(self.base/'cache/MiniNAS/.mini-nas-volume')
        with self.assertRaises(OSError):self.guard()
        (self.base/'disk1/MiniNAS').rename(self.base/'offline')
        with self.assertRaises(OSError):self.guard()
        self.assertFalse(f.parent.exists())
    def test_manual_and_modified(self):
        run=lambda:resume(self.base,False,self.fail)
        self.assertFalse(run())
        remember(self.base,True);remember(self.base,False)
        self.assertFalse(run())
        remember(self.base,True)
        atomic(self.base/'files.json',dict(changed=True))
        with self.assertRaises(ValueError):run()
    def test_bounded(self):
        calls=[]
        remember(self.base,True)
        def fail():
            calls.append(1)
            raise RuntimeError()
        for _ in range(3):
            with self.assertRaises(RuntimeError):resume(self.base,False,fail)
        with self.assertRaises(ValueError):resume(self.base,False,self.fail)
        self.assertEqual(len(calls),3)
        remember(self.base,True)
        self.assertTrue(resume(self.base,False,lambda:calls.append(1)))
        self.assertFalse(resume(self.base,True,self.fail))
    def test_published_manifest(self):
        self.cfg.update(project='lab',addresses=['127.0.0.1'])
        doc=storagectl.manifest(self.cfg,{'disk1','cache'},True,False)
        for v in doc['services'].values():
            self.assertEqual(v['restart'],'no')
            for m in v['volumes']:
                if m['type']=='bind':self.assertIs(m['bind']['create_host_path'],False)
        self.assertEqual(doc['services']['files']['ports'],['127.0.0.1:445:445/tcp'])

if __name__=='__main__':unittest.main()
