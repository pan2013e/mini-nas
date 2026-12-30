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
    return sp.run(args,check=True,timeout=opts.pop('timeout',100),**opts)
def output(*args):
    return sp.check_output(args,text=True,timeout=30).strip()

def check(tmp,cache_lab=None,disk_lab=None):
    physical=disk_lab is not None
    extra=physical or os.getenv('TIER_EXERCISE')=='1'
    if physical:
        assert cache_lab and not any(os.getenv(k)=='1' for k in ('CRASH_FIXTURE','STORAGE_BENCH'))
    disk1=disk_lab or tmp/'disk1'
    cache=cache_lab or tmp/'cache'

    scale=os.getenv('TIER_SCALE')=='1'
    if scale:
        assert not physical and not cache_lab and not extra and os.getenv('TEST_DRIVER','tierfs')=='tierfs'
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
    for i in ("disk1","disk2"):
        p=dict(cache=cache,disk1=disk1).get(i,tmp/i)/'MiniNAS'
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
    if extra:
        rate=int(os.environ.get('TIER_LAB_MOVE_MIB','64'))
        if not 1<=rate<=1024:raise ValueError('invalid fixture rate')
        if os.getenv('TIER_MIXED_IO')=='1' and (driver!='tierfs' or not 64<=rate<=128):
            raise ValueError('mixed comparison requires TierFS at 64 to 128 MiB/s')
        bindings['moveMiB']=rate
        print('TEST transfer rate MiB/s',rate,flush=True)
    row=dict(name='Team',target='disk1',mode='stage',hour=0,size=4,minFreeGiB=4,exportSMB=True,ro='',rw='editor',replica=True,secondary='disk2')
    daily=dict(row,mode='direct',name='Daily',target='disk2',replica=False)
    daily.pop('secondary')
    shares=[row,daily]
    if extra:
        assert driver=='tierfs'
        row['ro']='reader'
        shares.extend([dict(daily,name='Disk',target='disk1',ro='reader'),
                       dict(daily,name='Hot',mode='ssd',target='cache',ro='reader')])
        cfg['_viewCount']=len(shares)
    if driver=='tierfs' and not physical and not scale:
        inactive=dict(row,name='Inactive',rw='disabled',ro='',replica=False)
        inactive.pop('secondary')
        shares.insert(0,inactive)
        shares.append(dict(row,name='BadTree',replica=False,secondary=None))
        shares[-1].pop('secondary')
    if scale:
        row['size']=1
        bindings['moveMiB']=2
        for i in range(80-len(shares)):
            spec=dict(row if i<31 else daily,name='Extra'+str(i),size=1,replica=False)
            spec.pop('secondary',None)
            shares.append(spec)
        cfg['_viewCount']=len(shares)
    atomic(ctl.POLICY/'shares.json',dict(revision=1,shares=shares))
    atomic(ctl.POLICY/'bindings.json',bindings)
    def signal(ok):
        atomic(ctl.GUARD/'check.json',dict(at=int(time.time()),volumes=ids if ok else {},planHash=digest))
    signal(True)
    spec=ctl.manifest(cfg,set(cfg["bindings"]),True,True,isolated=True)
    services=spec['services']
    for service in services.values():
        service['image']=runtime
    if os.getenv('STORAGE_BENCH')=='1':
        services['files']['image']='mini-nas-storage:bench'
        services['files']['tmpfs'].append('/fixture-benchmark')
    # Ensure an internal network only and zero published host ports.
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
        compose('up','--no-build','--pull','never','-d','--force-recreate','--wait','--wait-timeout','240' if physical else '40','files',timeout=270 if physical else 100)
    password=secrets.token_hex(15)
    def smb(cmd,share='Team'):
        proc=sp.run(['docker','run','--rm','--network','container:'+cid(),'-e','PASSWD',
             os.getenv('TEST_CLIENT','mini-nas-storage:integration'),'smbclient','//127.0.0.1/'+share,'-U','editor',
             '-p','445','-m','SMB3','-c',cmd],timeout=15,env=dict(os.environ,PASSWD=password),stdout=sp.PIPE)
        assert proc.returncode==0 and b'NT_STATUS_' not in proc.stdout,proc.stdout
        return proc.stdout.decode('utf-8','replace')
    state_id=ctl.state_ref(project,fresh=True)
    assert ctl.state_ref(project)==state_id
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
        if extra:
            run('docker','run','--rm','--network','none','-i','-v',accounts+':/var/lib/samba',
                '-v',str(root/'accounts/smb.conf')+':/etc/samba/smb.conf:ro',runtime,'sh','-ec','''
            echo 'reader:!:20001:100::/nonexistent:/sbin/nologin' >>/etc/passwd
            echo '{"users":[{"login":"editor","uid":20000},{"login":"reader","uid":20001}]}' >/var/lib/samba/identities.json
            smbpasswd -s -a reader
            ''',input=(password+'\n'+password+'\n').encode())
        worker('prepare')
        if driver=='tierfs' and not physical and not scale:
            (tmp/'disk1/MiniNAS/BadTree'/('/'.join(['d']*65))).mkdir(parents=True)
        if os.getenv('TIER_METADATA_LAB')=='1':
            assert physical and driver=='tierfs' and not scale
            from metadata_lab import run as metadata_lab
            def select(image):
                # Never download a test variant or alter a running container.
                sp.run(['docker','image','inspect',image],stdout=sp.DEVNULL,check=True)
                services['files']['image']=image
                atomic(ctl.RUN/'files.json',spec)
            metadata_lab(disk1/'MiniNAS',cache/'MiniNAS',start,
                         lambda: compose('stop','-t','45','files'),cid,signal,password,runtime,select)
            return
        before=time.monotonic()
        start()
        if scale:
            c=cid()
            def query(code):
                return output('docker','exec','-w','/storage',c,'python3','-B','-c',code)
            print('SCALE boot seconds',round(time.monotonic()-before,2),flush=True)
            lock=sp.run(['docker','exec',c,'flock','-n','/work/write.lock','true'])
            assert lock.returncode==1,'write lock is not held'
            snapshot=query('''
from pathlib import Path
p=Path('/sys/fs/cgroup')
print("views",Path('/proc/mounts').read_text().count(" fuse.tierfs "),"tasks",(p/'pids.current').read_text().strip(),"max",(p/'pids.max').read_text().strip(),"memoryMiB",int((p/'memory.current').read_text())//1048576)
''')
            print(snapshot,flush=True)
            assert int(snapshot.split()[1])>=32
            smb('put /etc/hosts stable','Extra0')
            smb('put /etc/hosts stable','Extra76')
            key=hashlib.sha256(b'Team').hexdigest()
            source=cache/'MiniNAS/Team/long'
            dest=disk1/'MiniNAS/Team/long'
            payload=os.urandom(12*1024*1024)
            run('docker','exec','-i',c,'sh','-ec','cat >/run/samba/tier-'+key+'/long',input=payload)
            query('''
from pathlib import Path
import time
p=Path('/volumes/cache/Team/long')
for _ in range(120):
    if time.time()-max(p.stat().st_mtime,p.stat().st_ctime)>2.2:break
    time.sleep(.1)
else:raise TimeoutError('idle threshold')
''')
            signal(True)
            moving=sp.Popen(['docker','exec',c,'tierfs','--move','/work/tierfs-'+key,'/long'])

            for _ in range(50):
                if any(dest.parent.glob('.tierfs-*')):break
                time.sleep(.05)
            assert any(dest.parent.glob('.tierfs-*')),moving.poll()
            at=time.monotonic()
            compose('stop','-t','45','files')
            moving.wait(timeout=5)
            assert 'File views unmounted and drained' in output(*ctl.command(cfg,'logs','files'))
            assert not any(dest.parent.glob('.tierfs-*'))
            assert source.exists()!=dest.exists() and (source if source.exists() else dest).read_bytes()==payload
            state=project+'_file_state'
            run('docker','run','--rm','--network','none','--read-only','-v',state+':/work:ro',runtime,'python3','-B','-c','''
from pathlib import Path
dirs=list(Path('/work').glob('tierfs-*'))
assert not any(p.name in ('move.sock','publish','rename','replace') for d in dirs for p in d.iterdir())
assert sum((d/'metrics.json').is_file() for d in dirs)>=32
''')
            print('DRAIN seconds',round(time.monotonic()-at,2),flush=True)
            start()
            smb('get long /tmp/read')
            smb('get stable /tmp/read','Extra76')
            print('PASS 80 valid policies, lease, exclusive lock, stop mid-move, state and restart')
            return
        if driver=='tierfs':
            # A case-sensitive lower filesystem requires Samba's full search on
            # a positive hint. Also exercise Unicode fallback.
            smb('mkdir Lookup;put /etc/hosts Lookup/Name.Bin;get Lookup/NAME.bin /tmp/spelling;'
                'rename Lookup/Name.Bin Lookup/Updated.BIN;get Lookup/updated.bin /tmp/renamed;'
                'put /etc/hosts Lookup/中文.txt;get Lookup/中文.TXT /tmp/unicode;'
                'get Lookup/UPDATED.bin /tmp/again;del Lookup/Updated.BIN;del Lookup/中文.txt;rmdir Lookup')
            listing=smb('mkdir Mixed;put /etc/hosts Mixed/相册-A.JPG;put /etc/hosts Mixed/照片📷.txt;'
                        'put /etc/hosts Mixed/照片🧩.txt;get Mixed/相册-a.jpg /tmp/chinese;'
                        'rename Mixed/相册-A.JPG Mixed/旅行-B.JPG;get Mixed/旅行-b.jpg /tmp/renamed;'
                        'setmode Mixed/旅行-B.JPG +h;ls Mixed/*')
            assert listing.count('照片📷.txt')==1 and listing.count('照片🧩.txt')==1
            assert '相册-' not in listing
            assert any('H' in line.split()[1] for line in listing.splitlines() if '旅行-B.JPG' in line)
            smb('setmode Mixed/旅行-B.JPG -h;del Mixed/旅行-B.JPG;del Mixed/照片📷.txt;'
                'get Mixed/照片🧩.txt /tmp/kept;del Mixed/照片🧩.txt;rmdir Mixed')
            print('PASS SMB case, Chinese rename, colliding name hints and hidden attribute',flush=True)
        smb('put /etc/hosts test')
        src=Path(cfg['bindings']['cache']['mount'])/'MiniNAS/Team/test'
        dst=disk1/'MiniNAS/Team/test'
        data=src.read_bytes()
        assert data and not dst.exists()
        smb('put /etc/hosts normal','Daily')
        smb('put /etc/hosts held')

        container=cid()
        if driver=='tierfs' and not physical:
            state='/work/tierfs-'+hashlib.sha256(b'Team').hexdigest()
            run('docker','exec',container,'tierfs','--move',state,'FLUSH_STATS')
            report=ctl.metrics(cfg)
            assert report['snapshots']['Team']['writes']>0,report
            assert 'Inactive' not in report['snapshots'] and 'BadTree' not in report['snapshots']
            print('PASS aggregate telemetry for published views')
        def python(code):
            return output('docker','exec','-w','/storage',container,'python3','-B','-c',code)
        python("import os;[os.utime('/volumes/cache/Team/'+p,(1000,1000)) for p in ['held','test']]")
        if driver=='tierfs' and not physical and not scale:
            assert json.loads(python("print(open('/run/samba/quarantine.json').read())"))==['BadTree']
            assert 'Inactive' not in json.loads(python("print(open('/run/samba/published.json').read())"))
            print('PASS bad share quarantined, healthy shares served',flush=True)
            smb('put /etc/hosts partial;put /etc/hosts received;put /etc/hosts draft.part')
            sent=(src.parent/'received').read_bytes()
            upload_sha=hashlib.sha256(sent).hexdigest()
            checksum=hashlib.sha256((src.parent/'partial').read_bytes()).hexdigest()
            python('''
import os,hashlib
folder='/work/tierfs-'+hashlib.sha256(b'Team').hexdigest()
inode=os.stat('/volumes/cache/Team/partial').st_ino
open(folder+'/incomplete-0-'+str(inode),'xb').write(b'/partial')
inode=os.stat('/volumes/cache/Team/received').st_ino
open(folder+'/interrupted-0-'+str(inode),'xb').close()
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
        wait_idle('held','test',*(['partial','received','draft.part'] if driver=='tierfs' and not physical else []))
        # Keep one real SMB client handle open across a move.
        command=['docker','run','--rm','-i','--network','container:'+container,'-e','PASSWD',
                 os.getenv('TEST_CLIENT','mini-nas-storage:integration'),'smbclient','//127.0.0.1/Team','-U','editor','-p','445','-m','SMB3']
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
            # Samba may settle the last write time asynchronously, including
            # on the open fixture. Recheck the measured ages immediately
            # before creating the deliberately young control file.
            wait_idle('held','test',*(['received'] if driver=='tierfs' and not physical and not scale else []))
            smb('put /etc/hosts recent')
            python("import os;os.utime('/volumes/cache/Team/recent',(1000,1000))")
            moved=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))
            if driver=='tierfs' and not physical and not scale:
                assert moved['Inactive']=={'unpublished':1} and moved['BadTree']['quarantined']
                print('PASS inactive share does not block next transfer')
            result=moved['Team']
            print('Online move with real SMB handle:',result,flush=True)
            if driver=='tierfs' and not physical and not scale:
                assert result['interrupted']==1 and result['temporary']==1,result
                alerts=json.loads(output('docker','exec',container,'python3','-B','/storage/upload_state.py'))
                assert alerts['Team']==dict(incomplete=1,interrupted=1,expired=0),alerts
                assert result['incomplete']==1 and (src.parent/'partial').exists(),result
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
        if physical and driver=="tierfs":
            # Use the exact live mount, never the two backing paths, for edits.
            # Drive a case-variant parent lookup after one side was created.
            smb('mkdir CaseStudy;put /etc/hosts CaseStudy/first')
            case=src.parent/'CaseStudy/first'
            view='/run/samba/tier-'+hashlib.sha256(b'Team').hexdigest()+'/CaseStudy'
            python(f"import os;os.setxattr('{view}/first','user.test',b'file')")
            wait_idle('CaseStudy/first')
            signal(True)
            report=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))
            assert not case.exists() and (dst.parent/'CaseStudy/first').is_file(),report
            smb('put /etc/hosts casestudy/second;get CASESTUDY/first /tmp/case')
            for d in [src.parent,dst.parent]:
                assert [p.name for p in d.iterdir() if p.name.casefold()=='casestudy']==['CaseStudy']
            python(f"""
import os
view='{view}'
assert sorted(os.listdir(view))==['first','second']
assert os.getxattr(view+'/first','user.test')==b'file'
os.setxattr(view,'user.test',b'directory')
os.chmod(view,0o770)
os.utime(view,(1600000000,1600000000))
for root in ('cache','disk1'):
    d='/volumes/'+root+'/Team/CaseStudy'
    assert os.getxattr(d,'user.test')==b'directory'
    assert os.stat(d).st_mode&0o777==0o770
    assert int(os.stat(d).st_mtime)==1600000000
""")
            print('PASS APFS case-insensitive SMB reopen, spelling, xattrs, mode and timestamps',flush=True)
        if extra:
            from tier_exercise import exercise
            exercise(container,password,signal,disk1/'MiniNAS',cache/'MiniNAS',wait_idle)
        if driver=='tierfs' and not scale:
            # Exercise normal SMB3 naming and permissions, without loading
            # vfs_fruit or changing what a Linux/Windows client can see.
            import struct
            fork=os.urandom(131073)
            meta=(struct.pack('>II16sH',0x51607,0x20000,b'Mac OS X',2)+
                  struct.pack('>IIIIII',9,50,32,2,82,len(fork))+bytes(32)+fork)
            def upload_pair(name):
                run('docker','run','--rm','--network','container:'+container,'-i','-e','PASSWD',
                    os.getenv('TEST_CLIENT','mini-nas-storage:integration'),'sh','-ec',
                    'cat > /tmp/meta; smbclient //127.0.0.1/Team -U editor -m SMB3 -c "put /etc/hosts '+name+';put /tmp/meta ._'+name+'"',
                    input=meta,env=dict(os.environ,PASSWD=password))
                assert (src.parent/('._'+name)).read_bytes()==meta
                return (src.parent/name).read_bytes()
            original=upload_pair('A-apple.bin')
            smb('put /etc/hosts ._orphan;put /etc/hosts Other;put /etc/hosts ._Other')
            wait_idle('A-apple.bin','._A-apple.bin','Other','._Other')
            signal(True)
            moved=json.loads(output('docker','exec',container,'python3','-B','/storage/online.py','now'))['Team']
            assert moved['pairs']>=1 and moved['unpaired']>=2,moved
            assert (dst.parent/'A-apple.bin').read_bytes()==original
            assert (dst.parent/'._A-apple.bin').read_bytes()==meta
            assert not (src.parent/'A-apple.bin').exists() and not (src.parent/'._A-apple.bin').exists()
            assert all((src.parent/n).is_file() for n in ('._orphan','Other','._Other'))
            smb('get A-apple.bin /tmp/main;get ._A-apple.bin /tmp/meta;del ._orphan;del ._Other;del Other')
            print('PASS SMB3 AppleDouble pair, ordinary ._ file retained and orphan reported',flush=True)
            if not physical:
                if not scale:
                    signal(True)
                    run('docker','exec','-i','-e','TRUNCATE_FIXTURE=private-team',container,
                        'python3','-Bu','-',input=(root/'scripts/check-move-truncate.py').read_bytes())
                offline_content=upload_pair('B-apple.bin')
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
        compose('stop','-t','45','files')
        if driver=='tierfs':
            assert 'File views unmounted and drained' in output(*ctl.command(cfg,'logs','files'))
            print('PASS graceful shutdown',flush=True)
        signal(True)
        if driver=='tierfs' and not physical and not scale:
            # Keep the test volume and incomplete marker intact. Temporarily
            # detach one binding and verify even explicit start refuses to reset it.
            path='/work/tierfs-'+hashlib.sha256(b'Team').hexdigest()
            def rename_state(a,b):
                run('docker','run','--rm','--read-only','--network','none',
                    '-v',project+'_file_state:/work',runtime,'mv',a,b)
            for missing in (path,path+'/binding'):
                rename_state(missing,missing+'.saved')
                try:
                    for operation in ('verify-ready','reconcile','prepare','maintain'):
                        failed=sp.run(ctl.command(cfg,'run','--no-deps','--rm','maintenance',operation),
                                      capture_output=True,timeout=25)
                        assert failed.returncode and (b'TierFS state' in failed.stderr or
                            b'/binding' in failed.stderr),failed.stderr[-400:]
                finally:
                    rename_state(missing+'.saved',missing)
            print('PASS lost state and missing binding refuse start, maintenance and recovery')
        if driver=='tierfs' and not physical and not scale:
            # Only this isolated check shortens the threshold. Keep the real
            # binding, lock, release protocol and copy verification intact.
            compose('run','--no-deps','--rm','-T','--entrypoint','flock','maintenance',
                    '-n','/work/write.lock','python3','-B','-c', '''
import json,maintenance as m
b=json.loads((m.POLICY/'bindings.json').read_text())
row=next(x for x in json.loads((m.POLICY/'shares.json').read_text())['shares'] if x['name']=='Team')
m.check_state({'shares':[row]},b)
assert m.offline_pair(b,row,'/B-apple.bin',0)=='moved'
''')
            assert (dst.parent/'B-apple.bin').read_bytes()==offline_content
            assert (dst.parent/'._B-apple.bin').read_bytes()==meta
            print('PASS offline pair through same native journal',flush=True)
        worker('maintain')
        assert not (tmp/'disk2/MiniNAS/.versions').exists()
        signal(True)
        worker('backup','Team')
        assert (tmp/'disk2/MiniNAS/.versions/config').is_file()
        if driver=='tierfs' and not physical and not scale:
            worker('reconcile')
            try:worker('verify-write','Team','cache','partial','0'*64)
            except sp.CalledProcessError:pass
            else:raise AssertionError('accepted mismatched checksum')
            worker('verify-write','Team','cache','partial',checksum)
            assert (src.parent/'received').read_bytes()==sent and (src.parent/'draft.part').exists()
            for sha,size in [(upload_sha,len(sent)+1),('0'*64,len(sent))]:
                try:worker('verify-upload','Team','cache','received',sha,str(size))
                except sp.CalledProcessError:pass
                else:raise AssertionError('accepted short or mismatched upload')
            worker('verify-upload','Team','cache','received',upload_sha,str(len(sent)))
            print('PASS offline independent length and SHA-256 check, temporary retention')
            print('PASS offline marker handling, independent checksum required',flush=True)
        start()
        smb('get test /tmp/read')
        smb('get normal /tmp/normal','Daily')
        smb('ls','Daily')
        if physical:
            smb('get History/a.jpg /tmp/reopened')
            print('PASS two APFS volumes, restart with preserved data and no published ports',flush=True)
            return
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
        compose('down','-v','-t','45')
        if guard_id:
            sp.run(['docker','rm','-f',guard_id],stdout=sp.DEVNULL)
        if driver=='tierfs':
            sp.run(['docker','volume','rm',ipc],stdout=sp.DEVNULL)
        run('docker','volume','rm',accounts,project+'_file_state')

with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='.disposable-files-') as tmp:
    if os.getenv('EXTERNAL_APFS_LAB'):
        from apfs_lab import scratch
        if not __debug__:raise RuntimeError('assertions required')
        devices={Path(tmp).stat().st_dev}
        with scratch('cache',os.environ['INTERNAL_APFS_LAB'],os.environ['CACHE_LAB_UUID'],devices) as hot:
            with scratch('disk1',os.environ['EXTERNAL_APFS_LAB'],os.environ['DISK_LAB_UUID'],devices|{hot.stat().st_dev}) as cold:
                check(Path(tmp),hot,cold)
    elif os.getenv('INTERNAL_APFS_LAB'):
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
