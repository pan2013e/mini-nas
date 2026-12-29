"""Exercise the web queue, controller and real smbd. No external ports, accounts or disks."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import time
from unittest.mock import patch

repo=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(repo/'host'))
import storagectl as ctl
import storage_apply as app
from storage_snapshot import refresh_guard
from drive_state import atomic

if not __debug__:raise RuntimeError('assertions required')
os.umask(0o077)
runtime=os.getenv('TEST_RUNTIME','mini-nas-storage:direct')
client=os.getenv('TEST_CLIENT','mini-nas-storage:integration')
project='lab-web-'+secrets.token_hex(6)
accounts=project+'_samba'
passwd=secrets.token_hex(18)

def docker(*args,**kw):
    return sp.check_output(['docker',*args],timeout=kw.pop('timeout',45),**kw)

class InterruptedSwitch(BaseException):pass

def check(root):
    ctl.ROOT=root
    ctl.RUN=root/'storage-runtime'
    ctl.POLICY=ctl.RUN/'policy'
    ctl.GUARD=root/'stats/guard'
    ctl.PLAN=root/'data/shares.json'
    ctl.KEY=root/'unused'
    ctl.RUN.mkdir()
    (root/'app').symlink_to(repo/'app',target_is_directory=True)
    (root/'accounts').symlink_to(repo/'accounts',target_is_directory=True)
    (root/'storage').symlink_to(repo/'storage',target_is_directory=True)
    (root/'data/share-apply').mkdir(parents=True)
    cfg=dict(webApply=True,volumeProbe="container",project=project,addresses=['127.0.0.1'],bindings={})
    for slot in ['disk1']:
        d=root/slot/'MiniNAS'
        d.mkdir(parents=True)
        token=secrets.token_hex(16)
        (d/'.mini-nas-volume').write_text(token)
        cfg['bindings'][slot]={'mount':str(d.parent),'uuid':slot,'token':token}
    atomic(root/'local/console.json',dict(timeZone='UTC'))
    atomic(root/'local/storage.json',cfg)
    docker('volume','create',accounts)
    docker('run','--rm','-i','--network','none','-v',accounts+':/var/lib/samba',
           '-v',str(repo/'accounts/smb.conf')+':/etc/samba/smb.conf:ro',runtime,'sh','-ec',"""
        mkdir -p /var/lib/samba/private
        echo 'editor:!:20000:100::/nonexistent:/sbin/nologin' >> /etc/passwd
        echo '{"users":[{"login":"editor","uid":20000}]}' >/var/lib/samba/identities.json
        smbpasswd -s -a editor
    """,input=(passwd+'\n'+passwd+'\n').encode())
    # Fixture only: replace macOS physical identity sampling with a synthetic
    # slot. Keep actual controller placement, leases, folder markers and locks.
    ctl.bound=lambda ids:{k:dict(online=True,free=64*1024**3) for k in ids}
    normal_admission=ctl.admission
    ctl.admission=lambda *args:normal_admission(*args,probe=ctl.bound)
    original_manifest=ctl.manifest
    def isolated(*args):
        spec=original_manifest(*args,isolated=True)
        files=spec['services']['files']
        files['healthcheck']['interval']='2s'
        for service in spec['services'].values():
            service['image']=runtime
            assert not service.get('ports')
            for volume in service['volumes']:
                if volume['type']=='bind':volume['source']=str(Path(volume['source']).resolve())
        assert spec['networks']['files_only']['internal']
        return spec
    ctl.manifest=isolated
    app.runtime_image=lambda cfg:runtime
    ctl.check_roots(cfg,{'disk1'},probe=ctl.bound)
    for names,token in [({'disk1':['.mini-nas-volume']},None),({},'0'*32)]:
        copy=json.loads(json.dumps(cfg))
        if token:copy['bindings']['disk1']['token']=token
        try:ctl.check_roots(copy,{'disk1'},names,probe=ctl.bound)
        except ValueError as err:
            assert ('marker' if token else 'untracked') in str(err)
        else:raise AssertionError('accepted bad slot')
    print('PASS read-only root probe, wrong marker and name conflict')
    inbox,out=app.paths(root)
    def queue(op):
        js="""import {propose} from './shares.mjs';import * as api from './share-apply.mjs';
import fs from 'node:fs';const data=JSON.parse(fs.readFileSync(0,'utf8'));
const answer=api.enqueue(propose(data,['editor']));
if(!answer.apply.pending)throw Error('not queued');
"""
        docker('run','--network','none','--rm','--read-only','-i','-v',str(repo/'app')+':/app:ro',
               '-v',str(root/'data')+':/data','-v',str(root/'local')+':/settings:ro',
               '-v',str(root/'stats')+':/stats/host:ro','-w','/app',runtime,
               'node','--input-type=module','-e',js,input=json.dumps(op).encode())
    def invoke(expected):
        refresh_guard(root,cfg['bindings'],ctl.bound(cfg['bindings']))
        assert app.needed(root,ctl.RUN)
        app.process(ctl,cfg)
        state=ctl.read(out)
        print('APPLY',state['state'],state['message'],flush=True)
        assert state['state']==expected,state
        return state
    def cid():return app.run(ctl,cfg,'ps','-q','files')
    item=dict(name='Photos',index=-1,revision=0,mode='direct',target='disk1',
              exportSMB=True,rw='editor',ro='')
    queue(item)
    assert invoke('done')['published']==['Photos']
    before=cid()
    # A new share and an unexported directory must skip the idle queue.
    with patch.object(app,'busy_reason',side_effect=AssertionError('unexpected idle check')):
        for i,name in enumerate(['Movies','私有文件','LocalOnly'],1):
            exported=name!='LocalOnly'
            queue(dict(item,revision=i,name=name,exportSMB=exported))
            then=time.monotonic()
            state=invoke('done')
            print(name,round(time.monotonic()-then,2),'s')
            assert (name in state['published'])==exported and before==cid()
            assert (root/'disk1/MiniNAS'/name).is_dir()
        queue(dict(item,revision=4,name='AfterInterruption'))
        original=app.atomic
        def interrupt(path,obj):
            if path==ctl.POLICY/'bindings.json':raise InterruptedSwitch()
            original(path,obj)
        with patch.object(app,'atomic',interrupt):
            try:invoke('done')
            except InterruptedSwitch:pass
            else:raise AssertionError('expected interrupted transaction')
        time.sleep(2.3)
        assert cid()==before and (ctl.POLICY/'local-add.json').exists()
        assert 'AfterInterruption' in invoke('done')['published']
        assert cid()==before and not (ctl.POLICY/'local-add.json').exists()
    queue(dict(item,index=0,revision=5,rw='',ro='editor'))
    with patch.object(app,'busy_reason',return_value='busy'):
        invoke('waiting')
    assert cid()==before and ctl.read(ctl.PLAN)['revision']==5
    print('PASS direct web add, recovery, unchanged daemon, active-share edit deferral')


with tempfile.TemporaryDirectory(dir=repo,prefix='.disposable-files-') as temp:
    try:check(Path(temp))
    finally:
        if (ctl.RUN/'files.json').is_file():
            sp.run(ctl.command(dict(project=project),'down','-v','-t','45'),timeout=90)
        for name in (accounts,project+'_file_state'):
            sp.run(['docker','volume','rm',name],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
