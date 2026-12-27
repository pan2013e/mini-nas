"""Production-profile exercise using only a private project, disposable TDB and scratch data."""
import json
import hashlib
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import time
import uuid
import shutil
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'host'))
import storagectl as ctl
from drive_state import atomic
os.umask(0o077)
def run(*args,**opts):
    return sp.run(args,check=True,timeout=100,**opts)
def output(*args):
    return sp.check_output(args,text=True,timeout=30).strip()

def check(tmp,cache_lab=None):
    project='lab-'+secrets.token_hex(6)
    accounts=project+'_samba'
    ipc=project+'_tdb'
    guard_id=None
    ctl.RUN=tmp/'state'
    ctl.GUARD=tmp/'guard'
    ctl.POLICY=tmp/'policy'
    ctl.KEY=tmp/'key'
    ctl.KEY.write_text(secrets.token_hex(32))
    cfg=dict(bindings={},project=project,addresses=['127.0.0.1'])
    tokens={}
    ids={}
    for i in ctl.SLOTS:
        p=(cache_lab if i=='cache' and cache_lab else tmp/i)/'MiniNAS'
        p.mkdir(parents=True)
        p.chmod(0o711)
        tokens[i]=secrets.token_hex(16)
        ids[i]=str(uuid.uuid4())
        (p/'.mini-nas-volume').write_text(tokens[i])
        cfg['bindings'][i]=dict(mount=str(p.parent))
    digest=secrets.token_hex(32)
    # Legacy instrumentation hooks Python os.link and the nasgate lock ABI.
    legacy=any(os.getenv(key)=='1' for key in ('CRASH_FIXTURE','STORAGE_BENCH'))
    driver=os.getenv('TEST_DRIVER','unionfs' if legacy else 'tierfs')
    assert not legacy or driver=='unionfs'
    assert driver in ('tierfs','unionfs')
    runtime=os.getenv('TEST_RUNTIME','mini-nas-storage:runtime')
    bindings=dict(stageDriver=driver,settleSeconds=2,tierTelemetry=True,volumes=tokens,uuids=ids,planHash=digest,timeZone='UTC',approvedRevision=1,cacheGiB=32)
    row=dict(name='Team',target='disk1',mode='stage',hour=0,size=4,minFreeGiB=4,exportSMB=True,ro='',rw='editor',replica=True,secondary='disk2')
    daily=dict(row,mode='direct',name='Daily',target='disk2',replica=False)
    daily.pop('secondary')
    shares=[row,daily]
    if driver=='tierfs':
        shares.append(dict(row,name='BadTree',replica=False,secondary=None))
        shares[-1].pop('secondary')
    atomic(ctl.POLICY/'shares.json',dict(revision=1,shares=shares))
    atomic(ctl.POLICY/'bindings.json',bindings)
    def signal(ok):
        atomic(ctl.GUARD/'check.json',dict(at=int(time.time()),volumes=ids if ok else {},planHash=digest))
    signal(True)
    spec=ctl.manifest(cfg,set(ctl.SLOTS),True,True)
    services=spec['services']
    for service in services.values():
        service['image']=runtime
    if os.getenv('STORAGE_BENCH')=='1':
        services['files']['image']='mini-nas-storage:bench'
        services['files']['tmpfs'].append('/fixture-benchmark')
    # Ensure an internal network only and zero published host ports.
    del services['files']['ports']
    services['files']['healthcheck']['interval']='2s'
    assert not any(x.get('ports') for x in services.values())
    assert spec['networks']['files_only']['internal']
    atomic(ctl.RUN/'files.json',spec)
    def compose(*args,**kw):
        return run(*ctl.command(cfg,*args),**kw)
    def worker(*args):
        compose('run','--no-deps','--rm','maintenance',*args)
    def cid():
        return output(*ctl.command(cfg,'ps','-q','files'))
    def start():
        signal(True)
        compose('up','--no-build','-d','--force-recreate','--wait','--wait-timeout','40','files')
    password=secrets.token_hex(15)
    def smb(cmd,share='Team'):
        proc=sp.run(['docker','run','--rm','--network','container:'+cid(),'-e','PASSWD',
             'mini-nas-storage:integration','smbclient','//127.0.0.1/'+share,'-U','editor',
             '-p','445','-m','SMB3','-c',cmd],timeout=15,env=dict(os.environ,PASSWD=password),stdout=sp.PIPE)
        assert proc.returncode==0 and b'NT_STATUS_' not in proc.stdout,proc.stdout
    run('docker','volume','create',accounts)
    try:
        run('docker','run','--rm','--network','none','-i','-v',accounts+':/var/lib/samba',
            '--mount','type=bind,src='+str(root/'accounts/smb.conf')+',dst=/etc/samba/smb.conf,readonly',
            runtime,'sh','-ec',"""
            mkdir -p /var/lib/samba/private
            echo 'editor:!:20000:100::/nonexistent:/sbin/nologin' >> /etc/passwd
            echo '{"users":[{"login":"editor","uid":20000}]}' >/var/lib/samba/identities.json
            smbpasswd -s -a editor
            """,input=(password+'\n'+password+'\n').encode())
        if driver=='tierfs':
            image=os.getenv('TEST_ACCOUNTS_IMAGE','mini-nas-storage:accounts-test')
            if not os.getenv('TEST_ACCOUNTS_IMAGE'):
                run('docker','build','-t',image,str(root/'accounts'))
            run('docker','volume','create',ipc)
            mounts=[]
            for name in ['accounts/accounts.mjs','app/state.mjs','app/shares.mjs','app/policy.mjs']:
                mounts.extend(['-v',str(root/name)+':/service/'+Path(name).name+':ro'])
            guard_id=output('docker','run','-d','--rm','--network','none','--cap-drop=ALL','--tmpfs','/ipc',
                '-v',accounts+':/var/lib/samba','-v',ipc+':/tdb-ipc','-e','TDB_BARRIER=1',
                *mounts,image)
        worker('prepare')
        if driver=='tierfs':
            (tmp/'disk1/MiniNAS/BadTree'/('/'.join(['d']*65))).mkdir(parents=True)
        start()
        smb('put /etc/hosts test')
        src=Path(cfg['bindings']['cache']['mount'])/'MiniNAS/Team/test'
        dst=tmp/'disk1/MiniNAS/Team/test'
        data=src.read_bytes()
        assert data and not dst.exists()
        smb('put /etc/hosts normal','Daily')
        smb('put /etc/hosts held')

        container=cid()
        def python(code):
            return output('docker','exec','-w','/storage',container,'python3','-B','-c',code)
        python("import os;[os.utime('/volumes/cache/Team/'+p,(1000,1000)) for p in ['held','test']]")
        if driver=='tierfs':
            assert json.loads(python("print(open('/run/samba/quarantine.json').read())"))==['BadTree']
            print('PASS bad share quarantined, healthy shares served',flush=True)
            smb('put /etc/hosts partial')
            checksum=hashlib.sha256((src.parent/'partial').read_bytes()).hexdigest()
            python('''
import os,hashlib
folder='/work/tierfs-'+hashlib.sha256(b'Team').hexdigest()
inode=os.stat('/volumes/cache/Team/partial').st_ino
open(folder+'/incomplete-0-'+str(inode),'xb').write(b'/partial')
''')
        def wait_idle(*names):
            python("""
from pathlib import Path
import time
paths=[Path('/volumes/cache/Team')/n for n in %r]
for _ in range(120):
    if all(time.time()-max(p.stat().st_mtime,p.stat().st_ctime)>2.1 for p in paths):break
    time.sleep(.1)
else:raise TimeoutError('idle threshold')
"""%(list(names),))
        wait_idle('held','test',*(['partial'] if driver=='tierfs' else []))
        # Keep one real SMB client handle open across a move.
        command=['docker','run','--rm','-i','--network','container:'+container,'-e','PASSWD',
                 'mini-nas-storage:integration','smbclient','//127.0.0.1/Team','-U','editor','-p','445','-m','SMB3']
        client=sp.Popen(command,env=dict(os.environ,PASSWD=password),stdin=sp.PIPE,
                        stdout=sp.PIPE,stderr=sp.STDOUT)
        try:
            client.stdin.write(b'open held\n')
            client.stdin.flush()
            proof=python("""
import os,time
from pathlib import Path
procs=[p for p in Path('/proc').glob('[0-9]*') if os.path.basename(os.path.realpath(p/'exe')) in ('tierfs','unionfs')]
for _ in range(40):
    if any(os.path.realpath(path)=='/volumes/cache/Team/held' for proc in procs for path in (proc/'fd').iterdir()):
        print('OPEN'); break
    time.sleep(.1)
""")
            assert proof=='OPEN',proof
            signal(True)
            if driver=='tierfs':
                run('docker','run','--rm','--network','none','-v',accounts+':/fixture/samba:ro','-v',ipc+':/tdb-ipc:ro',
                    '-v',str(root/'scripts/vault.mjs')+':/vault.mjs:ro',runtime,'node','--input-type=module','-e','''
import {lockedCollect,seal,decode,unpack} from '/vault.mjs';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
for(const d of ['local','secrets','data'])fs.mkdirSync('/fixture/'+d);
for(const f of ['.env','data/root.json','local/console.json'])fs.writeFileSync('/fixture/'+f,'{}');
const a=await lockedCollect('/fixture'),b=await lockedCollect('/fixture');
if(!a['samba/private/passdb.tdb']||JSON.stringify(a)!==JSON.stringify(b))throw Error('unstable TDB');
if(Object.keys(a).some(k=>k.includes('msg.sock/')||k.includes('msg.lock/')))throw Error('unexpected IPC');
const key=crypto.randomBytes(32);
unpack(decode(seal(a,key),key),'/tmp/restored');
fs.appendFileSync('/etc/passwd','editor:!:20000:100::/nonexistent:/sbin/nologin\\n');
const db='/tmp/restored/samba';
const users=execFileSync('pdbedit',['--option=private dir='+db+'/private',
  '--option=state directory='+db,'-L'],{encoding:'utf8'});
if(!users.includes('editor:20000:'))throw Error('restored account missing');
console.log('PASS TDB read barrier, encrypted restore and pdbedit during live disposable SMB session');
''')
            smb('put /etc/hosts recent')
            python("import os;os.utime('/volumes/cache/Team/recent',(1000,1000))")
            result=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))['Team']
            print('Online move with real SMB handle:',result,flush=True)
            if driver=='tierfs':
                assert result['unsafe']==1 and (src.parent/'partial').exists(),result
            assert result['busy']==1 and result['recent']==1 and result['moved']==1,result
            assert (src.parent/'held').read_bytes() and dst.read_bytes()==data and not src.exists()
            assert cid()==container and client.poll() is None
            smb('get test /tmp/read')
        finally:
            text=client.communicate(b'quit\n',timeout=10)[0]
            print('Handle closed',text[-200:])
        smb('del recent')
        time.sleep(.25)
        result=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))['Team']
        assert result['moved']==1,result
        assert not (tmp/'disk2/MiniNAS/.versions').exists()
        assert (tmp/'disk2/MiniNAS/Daily/normal').is_file()
        smb('mkdir Album;put /etc/hosts Album/a.jpg')
        python("import os;os.utime('/volumes/cache/Team/Album/a.jpg',(1000,1000))")
        wait_idle('Album/a.jpg')
        smb('put /etc/hosts Album/b.jpg')
        result=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))['Team']
        assert result['moved']==1,result
        assert (src.parent/'Album/b.jpg').exists() and (dst.parent/'Album/a.jpg').exists()
        smb('rename Album Renamed')
        for folder in [src.parent,dst.parent]:
            assert not (folder/'Album').exists() and (folder/'Renamed').is_dir()
        smb('get Renamed/a.jpg /tmp/fromdisk;get Renamed/b.jpg /tmp/fromcache')
        smb('rename Renamed History')
        assert (src.parent/'History/b.jpg').exists() and (dst.parent/'History/a.jpg').exists()
        print("Real SMB mixed-directory rename and round trip passed",flush=True)
        if driver=='tierfs':
            # Replace a disk file via a new cache temp in a split directory.
            smb('put /etc/hosts History/save.tmp')
            expected=(src.parent/'History/save.tmp').read_bytes()
            smb('rename History/save.tmp History/a.jpg -f')
            smb('get History/a.jpg /tmp/save;get History/b.jpg /tmp/still')
            assert (src.parent/'History/a.jpg').read_bytes()==expected
            assert not (src.parent/'History/save.tmp').exists() and not (dst.parent/'History/a.jpg').exists()
            print('PASS mixed-directory SMB editor replacement',flush=True)
        if os.getenv('STORAGE_BENCH')=='1':
            import storage_bench
            storage_bench.measure(tmp,container,password,signal)
        if os.getenv('CRASH_FIXTURE')=='1':
            # Persistent APFS directories survive the loss of this disposable
            # project's entire server, FUSE and mover process tree.
            assert project.startswith('lab-') and not services['files'].get('ports')
            assert cid()==container
            assert output('docker','inspect','-f','{{index .Config.Labels "com.docker.compose.project"}}',container)==project
            smb('put /etc/hosts interrupted')
            source=src.parent/'interrupted'
            saved=source.read_bytes()
            dest=dst.parent/'interrupted'
            signal(True)
            run('docker','exec','-d','-w','/storage',container,'python3','-B','-c',"""
import os,time,online
os.utime('/volumes/cache/Team/interrupted',(1000,1000))
time.sleep(2.2)
link=os.link
def pause(*args,**kwargs):
    link(*args,**kwargs)
    time.sleep(45)
os.link=pause
online.run(True)
""")
            for _ in range(100):
                if dest.exists():break
                time.sleep(.05)
            assert dest.read_bytes()==saved and source.read_bytes()==saved
            run('docker','kill','--signal=KILL',container)
            signal(True)
            worker('reconcile')
            assert source.read_bytes()==saved and not dest.exists()
            start()
            smb('get interrupted /tmp/recovered')
            report=json.loads(output('docker','exec',cid(),'python3','-B','/storage/online.py','now'))
            assert report['Team']['moved']==1 and dest.read_bytes()==saved and not source.exists()
            print('PASS: container loss after publication, verify both, reconcile and retry',flush=True)
        compose('stop','-t','5','files')
        signal(True)
        worker('maintain')
        assert not (tmp/'disk2/MiniNAS/.versions').exists()
        signal(True)
        worker('backup','Team')
        assert (tmp/'disk2/MiniNAS/.versions/config').is_file()
        if driver=='tierfs':
            worker('reconcile')
            try:worker('verify-write','Team','cache','partial','0'*64)
            except sp.CalledProcessError:pass
            else:raise AssertionError('accepted mismatched checksum')
            worker('verify-write','Team','cache','partial',checksum)
            print('PASS offline marker handling, independent checksum required',flush=True)
        start()
        smb('get test /tmp/read')
        smb('get normal /tmp/normal','Daily')
        smb('ls','Daily')
        signal(False)
        for i in range(15):
            if not cid():break
            time.sleep(1)
        assert not cid(),'service did not fail closed'
        start()
        smb('get test /tmp/read')
        print('PASS: fresh TDB, staged SMB write, maintenance backup + move, stable path, UUID mismatch and recovery')
    except Exception:
        if cid():
            sp.run(['docker','exec',cid(),'sh','-c','id editor; ls -ldn /volumes/* /volumes/*/Team /run/samba/union-*; cat /var/log/samba/log.smbd | tail -12; cat /run/samba/verified.conf|tail -15'])
        compose('logs' ,'--tail','20','files')
        raise
    finally:
        compose('down','-v','-t','4')
        if guard_id:
            sp.run(['docker','rm','-f',guard_id],stdout=sp.DEVNULL)
        if driver=='tierfs':
            sp.run(['docker','volume','rm',ipc],stdout=sp.DEVNULL)
        run('docker','volume','rm',accounts)

with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='.disposable-files-') as tmp:
    if os.getenv('INTERNAL_APFS_LAB'):
        from drive_state import info
        cache=Path(os.environ['INTERNAL_APFS_LAB']).resolve(strict=True)
        meta=info(cache)
        assert cache.parent==Path('/Volumes') and meta.get('Internal') and meta.get('FilesystemType')=='apfs'
        assert meta['MountPoint']==str(cache) and cache.stat().st_dev!=Path(tmp).stat().st_dev
        with tempfile.TemporaryDirectory(prefix='.disposable-files-',dir=cache) as lab:
            assert Path(lab).stat().st_dev!=Path(tmp).stat().st_dev
            check(Path(tmp),Path(lab))
    else:
        check(Path(tmp))
