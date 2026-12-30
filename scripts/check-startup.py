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
        for i,k in enumerate(('disk2','disk1')):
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
    def test_live(self):
        from live import rates,counters
        snapshot=counters('en0 1500 <Link#3> address 35 0 5000 60 0 3000 0')
        self.assertEqual(rates(snapshot,{'en0':(2000,1000)},2,{'en0':2500}),
                         [dict(name='en0',rx=1500,tx=1000,mbps=2500)])
        self.assertFalse(rates(snapshot,{'en0':(9000,0)},2,{'en0':2500}))
        self.assertFalse(rates(snapshot,snapshot,99,{'en0':1000}))

    def test_idle(self):
        from drive_state import health
        import plistlib
        (self.base/'bin').mkdir()
        (self.base/'bin/drive-smart').touch()
        disks=[dict(id='disk9')]
        with patch('drive_state.subprocess.check_output',return_value=plistlib.dumps(
                    [{'BSD Name':'disk9','IORegistryEntryID':17}])) as invoke:
            health(disks,{},self.base,set())
            self.assertTrue(disks[0]['smartDeferred'])
            self.assertEqual(invoke.call_count,1)
            self.assertIn('ioreg',invoke.call_args.args[0][0])

    def test_more_disks(self):
        available={k:dict(online=k!='disk2',free=n*2**30) for k,n in [('disk1',20),('disk2',80),('disk7',30)]}
        result=storagectl.place([dict(name='Test',target='auto',mode='direct',replica=True)],available,{})
        self.assertEqual((result[0]['target'],result[0]['secondary']),('disk7','disk1'))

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

    def test_review_annotation(self):
        from storage_snapshot import reviewed, log_digest
        import io
        cfg=dict(self.cfg,verificationJob='job',verificationResume='job')
        hashes=[log_digest(io.BytesIO(b'original')),log_digest(io.BytesIO(b'resume'))]
        job=dict(at=120,total=100,state='review')
        self.assertFalse(reviewed(job,cfg,self.probe,hashes))
        note=dict(slot='disk1',uuid='disk1',job='job',completedAt=120,bytes=100,sha256=hashes)
        cfg['verificationReview']=note
        self.assertTrue(reviewed(job,cfg,self.probe,hashes))
        for change in [dict(uuid='changed'),dict(job='old'),dict(bytes=1),dict(slot='cache'),
                       dict(completedAt=119),dict(sha256=hashes[::-1])]:
            self.assertFalse(reviewed(job,dict(cfg,verificationReview=dict(note,**change)),self.probe,hashes))
        self.assertFalse(reviewed(job,cfg,self.probe,[None,None]))
        self.assertFalse(reviewed(dict(job,state='stopped'),cfg,self.probe,hashes))
        self.probe['disk1']['online']=False
        self.assertFalse(reviewed(job,cfg,self.probe,hashes))
        self.assertEqual(job['state'],'review')

    def test_smart_refresh(self):
        from drive_state import health
        import json, plistlib, subprocess
        helper=self.base/'bin/drive-smart'
        helper.parent.mkdir()
        helper.touch()
        calls=[]
        def output(cmd,**kw):
            if cmd[0]=='/usr/sbin/ioreg':
                return plistlib.dumps([{'BSD Name':'disk1','IORegistryEntryID':42}])
            calls.append(cmd)
            if len(calls)<=2:raise subprocess.CalledProcessError(1,cmd)
            return json.dumps(dict(key='id',model='test',failing=True))
        with patch('drive_state.subprocess.check_output',side_effect=output):
            for at,count in [(100,1),(120,1),(130,2),(160,2),(429,2),(430,3),(460,3)]:
                d=dict(id='disk1')
                with patch('drive_state.time.time',return_value=at):
                    health([d],{},self.base)
                self.assertEqual(len(calls),count)
                if count==3:self.assertEqual(d['smart']['level'],'critical')
                else:self.assertNotIn('smart',d)

    def test_lease(self):
        self.guard()
        for opts in ({'at':0},{'at':110},{'at':None},{'planHash':'old'},{'volumes':{'disk2':'disk2','disk1':'other'}}):
            with self.assertRaises(ValueError):self.guard(**opts)
        self.probe['disk1']['online']=False
        with self.assertRaises(ValueError):self.guard()
    def test_no_mount_creation(self):
        f=self.base/'disk1/MiniNAS/.mini-nas-volume'
        f.write_text('0'*32)
        with self.assertRaises(ValueError):self.guard()
        f.unlink()
        f.symlink_to(self.base/'disk2/MiniNAS/.mini-nas-volume')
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
    def test_real_replacement_blocks_recovery(self):
        root=self.base/'disk1/MiniNAS'
        path=root/'Code'
        path.mkdir()
        spec=storagectl.manifest(dict(self.cfg,project='lab',addresses=['127.0.0.1']),{'disk1'},False,False)
        atomic(self.base/'files.json',spec)
        atomic(self.base/'policy/shares.json',dict(shares=[dict(name='Code',target='disk1',exportSMB=True)]))
        remember(self.base,True)
        (path/'example').touch()
        self.assertTrue(resume(self.base,False,lambda:None))
        path.rename(root/'Old')
        path.mkdir()
        with self.assertRaises(ValueError):resume(self.base,False,self.fail)
        path.rmdir()
        path.symlink_to(root/'Old')
        with self.assertRaises(ValueError):resume(self.base,False,self.fail)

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
    def test_missing_or_replaced_state_volume(self):
        import subprocess, json
        def meta(label):
            return json.dumps([dict(Name='lab_file_state',CreatedAt='same-second',Labels={'mini-nas.state':label})])
        with patch.object(storagectl.subprocess,'check_output',side_effect=[
                meta('original'),meta('replacement'),subprocess.CalledProcessError(1,['inspect'])]), \
                patch.object(storagectl.subprocess,'run') as create:
            ref=storagectl.state_ref('lab')
            self.assertNotEqual(ref,storagectl.state_ref('lab'))
            with self.assertRaises(subprocess.CalledProcessError):
                storagectl.state_ref('lab')
            create.assert_not_called()

    def test_published_manifest(self):
        self.cfg.update(project='lab',addresses=['127.0.0.1'])
        doc=storagectl.manifest(self.cfg,{'disk1','disk2'},True,False)
        self.assertEqual(doc['volumes']['file_state'],dict(external=True,name='lab_file_state'))
        self.assertEqual(doc['services']['files']['build']['target'],'direct')
        self.assertNotIn('devices',doc['services']['files'])
        self.assertNotIn('cap_add',doc['services']['files'])
        for v in doc['services'].values():
            self.assertEqual(v['restart'],'no')
            for m in v['volumes']:
                if m['type']=='bind':self.assertIs(m['bind']['create_host_path'],False)
        self.assertEqual(doc['services']['files']['ports'],['127.0.0.1:445:445/tcp'])
        self.assertFalse(doc['networks']['files_only'].get('internal'))
        self.assertEqual(doc['networks']['files_only']['driver_opts']['com.docker.network.bridge.enable_ip_masquerade'],'false')
        lab=storagectl.manifest(self.cfg,{'disk1'},False,False,isolated=True)
        self.assertTrue(lab['networks']['files_only']['internal'])
        self.assertNotIn('ports',lab['services']['files'])

    def test_unpublished_and_wildcard_ports_fail(self):
        cfg=dict(self.cfg,project='lab',addresses=['127.0.0.1'])
        spec=storagectl.manifest(cfg,{'disk1'},False,False)
        atomic(self.base/'files.json',spec)
        for output in ('{"445/tcp":null}','{"445/tcp":[{"HostIp":"0.0.0.0","HostPort":"445"}]}'):
            with patch.object(storagectl,'RUN',self.base),patch.object(storagectl.subprocess,'check_output',side_effect=['container',output]):
                with self.assertRaisesRegex(ValueError,'mapping mismatch'):storagectl.verify_ports(cfg)

if __name__=='__main__':unittest.main()
