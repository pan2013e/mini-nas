import sys,unittest,time,tempfile
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'host'))
from storage_jobs import execute_request,request_id,read
from drive_state import atomic

class SingleUse(unittest.TestCase):
    def test_claim(self):
        calls=[]
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            req=root/'data/files-request.json'
            status=root/'storage-runtime/last-backup.json'
            def handle():return execute_request(root,4,lambda:calls.append(1))
            self.assertFalse(handle())
            stamp=int(time.time())
            task=dict(id='1'*32,time=stamp,revision=4)
            for changes in [dict(id='../file'),dict(time=stamp-600),dict(revision=3),dict(time=stamp+100)]:
                atomic(req,dict(task,**changes))
                self.assertFalse(handle())
            atomic(req,task)
            self.assertTrue(handle())
            self.assertFalse(handle())
            self.assertEqual(calls,[1])
            self.assertEqual(read(status)['state'],'done')
            atomic(req,dict(task,id='2'*32))
            with self.assertRaises(RuntimeError):
                execute_request(root,4,lambda:(_ for _ in ()).throw(RuntimeError()))
            self.assertEqual(read(status)['state'],'failed')
            self.assertFalse(handle())
            self.assertEqual(calls,[1])

if __name__=='__main__': unittest.main()
