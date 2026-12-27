from pathlib import Path
import os
import tempfile
import unittest
import sys
from unittest.mock import patch
root=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(root/'storage'),str(root/'host')]
import mover
import storage_snapshot

class Checks(unittest.TestCase):
    def setUp(self):
        if not hasattr(os,'listxattr') and self._testMethodName not in ('test_log','test_phases'):
            self.skipTest("run scripts/check-mover.sh for Linux filesystem checks")
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.tokens={'disk2':'1'*32,'cache':'2'*32}
        for key,value in self.tokens.items():
            path=self.root/key
            (path/'照片').mkdir(parents=True)
            (path/'.mini-nas-volume').write_text(value)
        self.a=self.root/'cache/照片'
        self.b=self.root/'disk2/照片'
        self.row={'mode':'stage','name':'照片','target':'disk2','hour':2}

    def move(self,**kw):
        return mover.move_offline(self.root,self.row,self.tokens,quiesced=True,settle=0,reserve=0,**kw)

    def test_phases(self):
        self.assertFalse(mover.due(self.row,'Asia/Shanghai',None,16*3600))
        self.assertTrue(mover.due(self.row,'Asia/Shanghai',None,18*3600))
        self.assertFalse(mover.due(self.row,'Asia/Shanghai','1970-01-02',18*3600))
        for mode in ['direct','ssd']:
            self.assertFalse(mover.due(dict(self.row,mode=mode),'UTC',None))
        with self.assertRaises(RuntimeError):
            mover.move_offline(self.root,self.row,self.tokens)

    def test_verified_copy_and_repeat(self):
        (self.a/'照片 1').mkdir()
        data=os.urandom(2**20+33)
        (self.a/'照片 1/文件').write_bytes(data)
        (self.a/'空').touch()
        self.assertEqual(self.move()['moved'],2)
        self.assertEqual((self.b/'照片 1/文件').read_bytes(),data)
        self.assertFalse((self.a/'空').exists())
        self.assertEqual(self.move()['moved'],0)

    def test_reconcile_after_offline_link(self):
        import recovery
        a=self.a/'nested/note'
        b=self.b/'nested/note'
        a.parent.mkdir()
        a.write_bytes(b'content')
        original=os.fsync
        def fault(fd):
            if b.exists() and a.exists() and os.path.samestat(os.fstat(fd),b.parent.stat()):
                raise OSError("post-link fault")
            return original(fd)
        with patch('os.fsync',fault),self.assertRaisesRegex(OSError,'post-link'):
            self.move()
        self.assertEqual(a.read_bytes(),b.read_bytes())
        self.assertEqual(recovery.reconcile(self.root,self.row,lambda:None)['rolled_back'],1)
        self.assertFalse(b.exists())
        self.assertEqual(a.read_bytes(),b'content')
        self.assertEqual(self.move()['moved'],1)

    def test_symlink(self):
        (self.a/'file').symlink_to('/etc/hosts')
        with self.assertRaises(RuntimeError): self.move()
        self.assertEqual(list(self.b.iterdir()),[])

    def test_hardlink(self):
        (self.a/'file').touch()
        os.link(self.a/'file',self.a/'link')
        with self.assertRaises(RuntimeError): self.move()
        self.assertEqual(list(self.b.iterdir()),[])

    def test_wrong_disk(self):
        (self.a/'data').touch()
        (self.root/'disk2/.mini-nas-volume').write_text('3'*32)
        with self.assertRaises(RuntimeError):self.move()
        self.assertTrue((self.a/'data').exists())

    def test_conflict(self):
        (self.a/'ok').write_bytes(b'123')
        (self.b/'ok').write_bytes(b'xyz')
        with self.assertRaises(FileExistsError):self.move()
        self.assertEqual((self.a/'ok').read_bytes(),b'123')
        self.assertEqual((self.b/'ok').read_bytes(),b'xyz')
        self.assertEqual(len(list(self.b.iterdir())),1)

    def test_mutation(self):
        src=self.a/'active'
        src.write_bytes(b'123')
        digest=mover.digest
        def mutate(fd,target=None):
            val=digest(fd,target)
            if target is not None:src.write_bytes(b'changed')
            return val
        with patch.object(mover,'digest',mutate),self.assertRaisesRegex(RuntimeError,'source changed'):
            self.move()
        self.assertEqual(src.read_bytes(),b'changed')
        self.assertFalse((self.b/'active').exists())

    def test_low_space(self):
        src=self.a/'data'
        src.touch()
        with self.assertRaisesRegex(RuntimeError,'low space'):
            mover.move_offline(self.root,self.row,self.tokens,quiesced=True,settle=0,reserve=10**20)
        self.assertTrue(src.exists())

    def test_failed_copy(self):
        (self.a/'ok').write_bytes(b'123')
        with patch.object(mover,'digest',side_effect=[b'1',b'2']),self.assertRaisesRegex(RuntimeError,'verification'):
            self.move()
        self.assertEqual((self.a/'ok').read_bytes(),b'123')
        self.assertEqual(list(self.b.iterdir()),[])

    def test_recent(self):
        (self.a/'ok').touch()
        self.assertEqual(mover.move_offline(self.root,self.row,self.tokens,quiesced=True)['recent'],1)

    def test_scheduler(self):
        row=dict(self.row,exportSMB=False)
        plan=dict(revision=3,shares=[row])
        bindings=dict(timeZone="Asia/Shanghai",approvedRevision=3,volumes=self.tokens)
        def tick(hour):
            return mover.cycle(self.root,plan,bindings,self.root/'state',quiesced=True,now=hour*3600)
        file=self.a/'pending'
        file.write_text('ready')
        os.utime(file,(100,100))
        self.assertFalse(tick(17))
        self.assertTrue(file.exists())
        with patch('mover.time.time',return_value=file.stat().st_ctime+601):
            self.assertEqual(tick(18)['照片']['moved'],1)
        self.assertEqual((self.b/'pending').read_text(),'ready')
        self.assertFalse(tick(19))
        row['exportSMB']=True
        with self.assertRaisesRegex(RuntimeError,'stage export'):tick(44)
        plan['revision']+=1
        with self.assertRaisesRegex(RuntimeError,'unapproved policy'):tick(45)

    @unittest.skipUnless(os.getenv('TEST_CROSS_DEVICE')=='1','requires disposable Linux mounts')
    def test_two_mounts(self):
        base=Path('/lab')
        self.assertNotEqual((base/'cache').stat().st_dev,(base/'disk2').stat().st_dev)
        for key,token in self.tokens.items():
            folder=base/key
            self.assertEqual(list(folder.iterdir()),[])
            (folder/'.mini-nas-volume').write_text(token)
            (folder/'照片').mkdir()
        src=base/'cache/照片/a'
        dst=base/'disk2/照片/a'
        payload=os.urandom(2000017)
        src.write_bytes(payload)
        os.utime(src,(100,100))
        result=mover.move_offline(base,self.row,self.tokens,quiesced=True,reserve=1024)
        self.assertEqual(result['recent'],1)
        result=mover.move_offline(base,self.row,self.tokens,quiesced=True,reserve=1024,settle=0)
        self.assertEqual(result['moved'],1)
        self.assertEqual(dst.read_bytes(),payload)
        self.assertFalse(src.exists())

    def test_log(self):
        line='SMART 194=31\n100 READ_VERIFY 50/100 154.0 MB/s elapsed 3s RUNNING'
        state=storage_snapshot.progress(line,102)
        self.assertEqual(state['percent'],75)
        self.assertEqual(state['temperature'],31)
        self.assertEqual(storage_snapshot.progress(line,230)['state'],'stale')
        self.assertIsNone(storage_snapshot.progress(line.replace('READ_VERIFY','PASS'),105))
        self.assertEqual(storage_snapshot.progress(line.replace('RUNNING','STOPPED'),105)['state'],'stopped')
        self.assertEqual(storage_snapshot.progress('111 PASS 100/100 120.0 MB/s elapsed 15s ALL_BYTES_VERIFIED',130)['state'],'passed')

if __name__=='__main__':unittest.main()
