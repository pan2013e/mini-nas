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
runtime=os.getenv('TEST_RUNTIME','mini-nas-storage:runtime-names')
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
    cfg=dict(webApply=True,volumeProbe="container",project=project,addresses=['127.0.0.1'],bindings={},tierNameHints=True)
    for slot in ['cache','disk1']:
        d=root/slot/'MiniNAS'
        d.mkdir(parents=True)
        token=secrets.token_hex(16)
        (d/'.mini-nas-volume').write_text(token)
        cfg['bindings'][slot]={'mount':str(d.parent),'uuid':slot,'token':token}
    atomic(root/'local/console.json',dict(cacheGiB=32,timeZone='UTC'))
    atomic(root/'local/storage.json',cfg)
    docker('volume','create',accounts)
    docker('run','--rm','-i','--network','none','-v',accounts+':/var/lib/samba',
           '-v',str(repo/'accounts/smb.conf')+':/etc/samba/smb.conf:ro',runtime,'sh','-ec',"""
        mkdir -p /var/lib/samba/private
        echo 'editor:!:20000:100::/nonexistent:/sbin/nologin' >> /etc/passwd
        echo '{"users":[{"login":"editor","uid":20000}]}' >/var/lib/samba/identities.json
        smbpasswd -s -a editor
    """,input=(passwd+'\n'+passwd+'\n').encode())
    # Fixture only: replace macOS physical identity sampling with two synthetic
    # slots. Keep actual controller placement, leases, folder markers and locks.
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
    ctl.check_roots(cfg,{'cache','disk1'},probe=ctl.bound)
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
const answer=api.enqueue(propose(data,32,['editor']));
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
    def cmd():
        return ['docker','run','--rm','-i','--network','container:'+cid(),'-e','PASSWD',
                client,'smbclient','//127.0.0.1/Photos','-m','SMB3','-U','editor']
    env=dict(os.environ,PASSWD=passwd)
    item=dict(name='Photos',index=-1,revision=0,mode='stage',target='disk1',size=4,
              minFreeGiB=1,hour=3,exportSMB=True,rw='editor',ro='')
    if os.getenv('TEST_SAVE_COMPAT')=='1':
        # Diagnostic, not Windows certification. Operate exclusively on this
        # fixture's files; never alter permissions of an existing user share.
        queue(item)
        invoke('done')
        if os.getenv('TEST_WIN_CLIENT'):
            def trace(*args):
                return docker('exec',cid(),'python3','-B','/storage/save_trace.py',*args).decode()
            directory=trace('arm','--share','Photos').split()[0]
            sp.run(
                ['docker','run','--rm','-i','--network','container:'+cid(),'-e','PASSWD',
                 '-e','SAVE_FIXTURE=disposable','-e','SAVE_DIRECTORY='+directory,os.environ['TEST_WIN_CLIENT'],'python3','-Bu','-'],
                input=(repo/'scripts/windows-save.py').read_bytes(),env=env,timeout=150,check=True)
            events=[json.loads(s) for s in trace('report').splitlines()]
            trace('clear')
            assert any(x['op']=='create' and x['requested']==7 and x['granted']==5 and
                       x['path'].endswith('~draft.tmp') for x in events)
            assert any(x['op']=='rename' for x in events)
            assert any(x['op']=='ea_refused' and x['status']=='c000004f'
                       and x['path']=='/.DS_Store' for x in events)
            # The independent non-durable pipeline still needs scheduling.
            durable=[x for x in events if x['path'].startswith('/durable-probe/')]
            assert any(x['op']=='create' and x['access']=='110080' and
                       int(x['flags'],16)&256 and x['status']=='0' for x in durable)
            assert any(x['op']=='create' and x['access']=='100080' and
                       x['path'].endswith('/draft.txt') and x['status']=='0' for x in durable)
            assert not any(x['op']=='defer' for x in durable)
            assert any(x['op']=='defer' and x['path']=='/concurrent/draft.txt' for x in events)
            assert any(x['op']=='create' and x['granted']==5 and
                       (int(x['flags'],16)&2048) for x in events)
            assert all('快速保存.docx' not in x['path'] for x in events)
            print('PASS scoped observation',len(events),'events')
            sp.run(['docker','run','--rm','-i','--network','container:'+cid(),'-e','PASSWD',
                    '-e','SAVE_FIXTURE=disposable',os.environ['TEST_WIN_CLIENT'],'python3','-Bu','-'],
                   input=(repo/'scripts/smb-notify-order.py').read_bytes(),env=env,timeout=45,check=True)
            sp.run(['docker','run','--rm','-i','--network','container:'+cid(),'-e','PASSWD',
                    '-e','SAVE_FIXTURE=disposable',os.environ['TEST_WIN_CLIENT'],'python3','-Bu','-'],
                   input=(repo/'scripts/smb-interruption.py').read_bytes(),env=env,timeout=30,check=True)
            for _ in range(50):
                alerts=json.loads(docker('exec',cid(),'python3','-B','/storage/upload_state.py'))
                if alerts.get('Photos',{}).get('interrupted'):break
                time.sleep(.1)
            assert alerts=={'Photos':dict(interrupted=1,incomplete=0,expired=0)},alerts
            for filename in ('graceful.bin','interrupted.bin'):
                assert (root/'cache/MiniNAS/Photos'/filename).stat().st_size==1048576
            print('PASS one flushed SMB upload closed normally, one lost its transport')
        def smb(tool,*args):
            r=sp.run(['docker','run','--rm','-i','--network','container:'+cid(),'-e','PASSWD',
                      client,tool,'//127.0.0.1/Photos',*args,'-U','editor'],
                     env=env,timeout=50,stdout=sp.PIPE,stderr=sp.STDOUT,text=True)
            return r.stdout.strip()
        def file(command):
            return smb('smbclient','-m','SMB3','-c',command)
        folder=root/'cache/MiniNAS/Photos'
        print(file('put /etc/hosts Photo.jpg;put /etc/hosts draft.tmp;rename Photo.jpg photo.jpg'))
        print('case change',sorted(p.name for p in folder.iterdir()))
        if os.getenv('TEST_WIN_CLIENT'):
            assert 'photo.jpg' in os.listdir(folder) and 'Photo.jpg' not in os.listdir(folder)
            case_ops=';'.join(['rename photo.jpg PHOTO.JPG','get Photo.jpg /tmp/r1',
                'rename PHOTO.JPG photo.jpg','get PHOTO.jpg /tmp/r2']*15)
            case_out=file(case_ops)
            assert 'NT_STATUS_' not in case_out and case_out.count('getting file')==30,case_out[:300]
            assert 'photo.jpg' in os.listdir(folder)
            print('PASS 30 case-only renames, alternate-case reads and final spelling')
            nested=file('mkdir Nested;put /etc/hosts Nested/中文-A.JPG;rename Nested/中文-A.JPG Nested/中文-a.jpg;rename Nested nested;get NESTED/中文-A.JPG /tmp/ch')
            assert 'NT_STATUS_' not in nested and 'getting file' in nested,nested
            assert 'nested' in os.listdir(folder) and '中文-a.jpg' in os.listdir(folder/'nested')
            print('PASS nested Unicode and directory spelling')
            # On a normalization-insensitive APFS lab, the parent spellings
            # differ in bytes but refer to the same physical directory.
            view='/run/samba/tier-'+hashlib.sha256(b'Photos').hexdigest()
            docker('exec',cid(),'python3','-B','-c',"""
import os,sys,unicodedata as ud
from pathlib import Path
base=Path(sys.argv[1])
for form in ('NFD','NFC'):
    label='Folder-Café-Å-'+form
    parent=base/ud.normalize(form,label)
    alias=base/ud.normalize('NFC' if form=='NFD' else 'NFD',label)
    parent.mkdir()
    if not alias.is_dir():continue
    assert os.listdir(alias)==[]
    a=parent/'Photo.jpg'
    a.write_bytes(b'content')
    a.rename(alias/'photo.jpg')
    assert os.listdir(parent)==['photo.jpg'] and (parent/'photo.jpg').read_bytes()==b'content'
""",view)
            for d in folder.iterdir():
                if d.name.startswith('Folder-Café-Å-') or d.name.startswith('Folder-Cafe'):
                    if list(d.iterdir()):assert os.listdir(d)==['photo.jpg']
            print('PASS mixed parent spelling and APFS case transaction')
        acl=smb('smbcacls','draft.tmp','--numeric','-x')
        print(acl)
        entries=','.join(x for x in acl.splitlines() if x.startswith('ACL:'))
        assert entries
        answer=smb('smbcacls','draft.tmp','--numeric','--set-security-info=4','-S',entries)
        print('write same DACL',answer or 'accepted')
        if os.getenv('TEST_WIN_CLIENT'):assert not answer,answer
        print(file('rename photo.jpg intermediate.tmp;rename intermediate.tmp photo.jpg'))
        print('two steps',sorted(p.name for p in folder.iterdir()))
        commands=['put /etc/hosts sample.txt']
        for n in range(100):
            commands.extend([f'put /etc/hosts save{n}.tmp',
                             f'rename save{n}.tmp sample.txt -f',
                             f'get sample.txt /tmp/result{n}'])
        result_text=file(';'.join(commands))
        failures=[x for x in result_text.splitlines() if 'NT_STATUS_' in x]
        print('100 quick saves',len(failures),'SMB errors',failures[:3],
              'reads',result_text.count('getting file'),'temporary files',len(list(folder.glob('save*.tmp'))))
        assert (folder/'sample.txt').is_file()
        if os.getenv('TEST_WIN_CLIENT'):
            assert not failures and result_text.count('getting file')==100
            assert not list(folder.glob('save*.tmp'))
            queue(dict(item,index=0,revision=1,rw='',ro='editor'))
            invoke('done')
            acl=smb('smbcacls','draft.tmp','--numeric','-x')
            maximum=int(acl.split('Maximum access: ')[1].split()[0],16)
            assert maximum & 0x40000==0
            assert 'NT_STATUS_ACCESS_DENIED' in smb('smbcacls','draft.tmp','--numeric',
                    '--set-security-info=4','-S',entries)
            assert 'NT_STATUS_ACCESS_DENIED' in file('put /etc/hosts forbidden')
            print('PASS read-only user cannot change DACL or content')
        return
    if os.getenv('TEST_APP_VIEWS')=='1':
        # Dedicated scratch storage only. Supplying this flag also authorizes
        # the same fixed Docker broker used by the private management console.
        cfg['settleSeconds']=1
        queue(dict(item,exportSMB=False,name='AppData',dockerAccess='apps',rw=''))
        invoke('done')
        queue(dict(item,revision=1,dockerAccess='ro'))
        invoke('done')
        docker(*cmd()[1:],'-c','put /etc/hosts index.html',env=env)
        lab=root/'client'
        lab.mkdir()
        (lab/'ready').write_text(str(root)+'\n'+project)
        try:
            result=docker('run','--rm','--pull','never','--network','none','--security-opt',
                   'no-new-privileges','--cap-drop=ALL','--tmpfs','/tmp',
                   '-v',str(lab)+':/lab','-v',str(root/'stats')+':/host-stats:ro',
                   '-v',str(repo/'app')+':/app:ro',
                   '-v',str(repo/'scripts/check-mounted-app.mjs')+':/check.mjs:ro',
                   '-v','/var/run/docker.sock:/var/run/docker.sock:ro',
                   os.getenv('TEST_BROKER','mini-nas-broker:compose-v1'),'node','/check.mjs',
                   stderr=sp.STDOUT,timeout=100)
            print(result.decode(),flush=True)
        except sp.CalledProcessError as exc:
            print(exc.output.decode()[-1600:])
            raise
        finally:
            prefix='labapp-'+project[-10:]
            for role in ['app','cache']:
                doc=lab/('integration-'+project)/(prefix+'-'+role+'.json')
                if doc.exists():
                    assert ctl.read(doc)['name']==prefix+'-'+role
                    sp.run(['docker','compose','-f',str(doc),'down','-v'],check=True,timeout=50)
        assert list((root/'disk1/MiniNAS/AppData').glob('*/cache/bar'))
        print('PASS production provider, SMB, managed apps, RO/RW, mover and native volume recovery')
        return
    queue(item)
    assert not ctl.PLAN.exists()
    q=ctl.read(inbox)
    atomic(inbox,dict(q,at=int(time.time())-360))
    invoke('expired')
    assert not ctl.PLAN.exists()
    queue(item)
    assert invoke('done')['published']==['Photos']
    assert not app.needed(root,ctl.RUN)
    before=cid()
    assert before and not json.loads(docker('inspect',before))[0]['HostConfig']['PortBindings']
    session=sp.Popen(cmd(),env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.STDOUT)
    try:
        session.stdin.write(b'put /etc/hosts live\nopen live\n')
        session.stdin.flush()
        for _ in range(80):
            if (root/'cache/MiniNAS/Photos/live').is_file() and app.occupied(ctl,cfg):break
            time.sleep(.1)
        else:raise AssertionError('SMB session not opened')
        saved=(root/'cache/MiniNAS/Photos/live').read_bytes()
        change=dict(item,index=0,revision=1,ro='editor',rw='')
        queue(change)
        assert '个会话' in invoke('waiting')['message']
        assert cid()==before and ctl.read(ctl.PLAN)['revision']==1 and session.poll() is None
        atomic(inbox.with_name('cancel.json'),dict(id=ctl.read(inbox)['id']))
        invoke('cancelled')
        assert cid()==before
        queue(change)
        invoke('waiting')
    finally:
        session.communicate(b'quit\n',timeout=10)
    time.sleep(1)
    # A mounted client without open files must not veto the change forever.
    idle=sp.Popen(cmd(),env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.STDOUT)
    try:
        idle.stdin.write(b'ls\n')
        idle.stdin.flush()
        for _ in range(50):
            sessions=json.loads(app.run(ctl,cfg,'exec','-T','files','smbstatus',
                '-s','/run/samba/verified.conf','--json'))
            if sessions['tcons'] and not sessions['open_files']:break
            time.sleep(.1)
        else:raise AssertionError('idle fixture not connected')
        assert '无数据传输' in invoke('waiting')['message']
        time.sleep(app.IDLE_SECONDS+.2)
        idle.stdin.write(b'ls\n')
        idle.stdin.flush()
        time.sleep(.3)
        invoke('waiting')
        assert cid()==before and idle.poll() is None
        time.sleep(app.IDLE_SECONDS+.2)
        invoke('done')
        print('PASS new traffic resets standby and an idle connection permits apply')
    finally:
        idle.communicate(b'quit\n',timeout=10)
    assert cid()!=before and ctl.read(ctl.PLAN)['revision']==2
    denied=sp.run(cmd()+['-c','del live'],env=env,stdout=sp.PIPE,stderr=sp.STDOUT,timeout=10)
    assert b'NT_STATUS_ACCESS_DENIED' in denied.stdout and (root/'cache/MiniNAS/Photos/live').read_bytes()==saved
    time.sleep(.5)
    queue(dict(item,index=0,revision=2,target='disk2'))
    prev=cid()
    invoke('failed')
    assert prev==cid() and ctl.read(ctl.PLAN)['revision']==2
    queue(dict(item,index=0,revision=2))
    start=app.start
    def fail(*args):
        if args[-1]:raise ValueError('simulated startup failure')
        return start(*args)
    with patch.object(app,'start',fail):
        assert '已恢复原服务' in invoke('failed')['message']
    assert cid() and ctl.read(ctl.PLAN)['revision']==2
    queue(dict(item,index=0,revision=2))
    with patch.object(app,'start',side_effect=InterruptedSwitch):
        try:invoke('done')
        except InterruptedSwitch:pass
        else:raise AssertionError('expected interrupted switch')
    assert (ctl.RUN/'web-switch.json').exists() and not cid()
    assert '已恢复原服务' in invoke('failed')['message']
    assert cid() and ctl.read(ctl.PLAN)['revision']==2
    assert not (ctl.RUN/'web-switch.json').exists()
    print('PASS interrupted cutover restores previous confirmed revision and service')
    queue(dict(item,index=0,revision=2,exportSMB=False,rw=''))
    assert invoke('done')['published']==[] and not cid()
    queue(dict(index=0,revision=3,remove=True))
    invoke('done')
    assert not ctl.read(ctl.PLAN)['shares'] and (root/'cache/MiniNAS/Photos/live').read_bytes()==saved
    print('PASS idle apply, busy/cancel, permissions, offline rejection, rollback, last export and data retention')

    # An unrelated SMB handle can remain open when adding a private directory
    # on a volume already in this service's approved manifest.
    queue(dict(item,revision=4))
    assert invoke('done')['published']==['Photos']
    before=cid()
    session=sp.Popen(cmd(),env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.STDOUT)
    try:
        session.stdin.write(b'open live\n')
        session.stdin.flush()
        def handles():
            return json.loads(app.run(ctl,cfg,'exec','-T','files','smbstatus',
                              '-s','/run/samba/verified.conf','--json'))['open_files']
        for _ in range(40):
            if handles():break
            time.sleep(.1)
        assert handles()
        private=dict(item,name='LocalOnly',mode='ssd',revision=5,size=1,rw='',exportSMB=False)
        queue(private)
        assert invoke('done')['published']==['Photos']
        assert (root/'cache/MiniNAS/LocalOnly').is_dir() and cid()==before
        # Interrupt after the new plan is visible but before switching bindings.
        queue(dict(private,revision=6,name='LocalNext'))
        original=app.atomic
        def interrupt(path,obj):
            if path==ctl.POLICY/'bindings.json':raise InterruptedSwitch()
            original(path,obj)
        with patch.object(app,'atomic',interrupt):
            try:invoke('done')
            except InterruptedSwitch:pass
            else:raise AssertionError('expected local switch interruption')
        assert (ctl.POLICY/'local-add.json').exists()
        time.sleep(3)
        assert handles() and session.poll() is None and cid()==before
        assert invoke('done')['published']==['Photos']
        time.sleep(3)
        assert not (ctl.POLICY/'local-add.json').exists()
        assert handles() and cid()==before and session.poll() is None
        assert (root/'cache/MiniNAS/LocalNext').is_dir()
        assert ctl.read(ctl.PLAN)['revision']==7
        assert (root/'cache/MiniNAS/Photos/live').read_bytes()==saved
        print('PASS local-only addition and interrupted commit preserve an open SMB file')
    finally:
        session.communicate(b'quit\n',timeout=10)


with tempfile.TemporaryDirectory(dir=repo,prefix='.disposable-files-') as temp:
    try:check(Path(temp))
    finally:
        if (ctl.RUN/'files.json').is_file():
            sp.run(ctl.command(dict(project=project),'down','-v','-t','45'),timeout=90)
        for name in (accounts,project+'_file_state'):
            sp.run(['docker','volume','rm',name],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
