import sys,unittest,time,tempfile,shutil,subprocess
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'host'))
from storage_jobs import execute_request,request_id,read,task_state
from unittest.mock import patch
from drive_state import atomic

class SingleUse(unittest.TestCase):
    @patch('storage_jobs.subprocess.run')
    def test_expired_request_is_not_the_previous_success(self,launch):
        launch.return_value.returncode=0
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"storage-runtime").mkdir()
            atomic(root/'storage-runtime/policy/bindings.json',
                   dict(approvedRevision=4,planHash='test',uuids={'disk1':'U'}))
            guard=dict(planHash='test',volumes={'disk1':'U'})
            atomic(root/'storage-runtime/last-backup.json',dict(id='a'*32,revision=4,state='done',time=100))
            atomic(root/'data/files-request.json',dict(id='b'*32,revision=4,time=150))
            with patch('storage_jobs.time.time',return_value=749):
                self.assertEqual(task_state(root,guard)['backup'],'pending')
            with patch('storage_jobs.time.time',return_value=750):
                state=task_state(root,guard)
                self.assertEqual((state['backup'],state['backupAt']),('expired',150))
                self.assertFalse(execute_request(root,4,self.fail))

    @patch("storage_jobs.subprocess.run")
    def test_upload_status_is_bound_and_expires(self, launch):
        launch.return_value.returncode=0
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"storage-runtime").mkdir()
            guard=dict(planHash='generation',volumes={})
            atomic(root/'storage-runtime/policy/bindings.json',
                   dict(approvedRevision=4,planHash='generation',uuids={},stageDriver='tierfs'))
            alerts={'Test':{'interrupted':1}}
            for key,age,expected in [('generation',1,alerts),('generation',721,None),('other',1,None)]:
                atomic(root/'storage-runtime/uploads.json',dict(planHash=key,at=int(time.time())-age,alerts=alerts))
                self.assertEqual(task_state(root,guard)['uploads'],expected)

    def test_launch_agent_entry(self):
        # Run the actual CLI and its child, not just the imported handler.
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'host').mkdir()
            (root/'data').mkdir()
            (root/'stats').mkdir()
            for f in (Path(__file__).resolve().parents[1]/'host').glob('*.py'):
                shutil.copyfile(f,root/'host'/f.name)
            atomic(root/'local/storage.json',dict(project='lab-test',webApply=True))
            atomic(root/'data/share-apply/request.json',dict(id='a'*32,at=int(time.time())-360))
            subprocess.run([sys.executable,'-B',str(root/'host/storagectl.py'),'serve-web'],
                           cwd=root,check=True,timeout=15)
            self.assertEqual(read(root/'stats/share-apply.json')['state'],'expired')
            self.assertFalse((root/'data/shares.json').exists())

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
