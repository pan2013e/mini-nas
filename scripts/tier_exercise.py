"""SMB client + server measurements for check-files.py only. No listener on host."""
from pathlib import Path
import hashlib
import json
import os
import subprocess as sp
import threading
import time

def exercise(container,password,signal,cold,hot,wait_idle):
    meta=json.loads(sp.check_output(['docker','inspect',container]))[0]
    assert meta['Config']['Labels']['com.docker.compose.project'].startswith('lab-')
    assert not meta['HostConfig']['PortBindings']
    assert not (cold/'Disk'/'payload').exists() and not (hot/'Hot'/'payload').exists()
    def start_client(stage):
        sp.run(['docker','run','--rm','--network','container:'+container,'--cap-drop=ALL',
                '--read-only','--tmpfs','/tmp:size=224m','--tmpfs','/run/samba','--tmpfs','/var/cache/samba',
                '--tmpfs','/var/log/samba','--memory=384m','-e','PASSWD','-i',
                'mini-nas-storage:integration','python3','-B','-u','-',stage],
                input=CLIENT.encode(),check=True,timeout=150,env=dict(os.environ,PASSWD=password))
    def stats():
        code="""import json,pathlib
p=pathlib.Path('/sys/fs/cgroup')
print(json.dumps([int((p/'cpu.stat').read_text().split()[1]),int((p/'memory.current').read_text()),int((p/'memory.peak').read_text()),int((p/'pids.current').read_text())]))"""
        return json.loads(sp.check_output(['docker','exec',container,'python3','-B','-c',code]))
    ended=threading.Event()
    def monitor():
        while not ended.wait(12):
            signal(True)
    signal(True)
    thread=threading.Thread(target=monitor,daemon=True)
    thread.start()
    try:
        cpu0,mem0,_,pids=stats()
        started=time.monotonic()
        start_client('load')
        for where,share in [(hot,'Hot'),(hot,'Team'),(cold,'Disk')]:
            file=where/share/'payload'
            assert file.is_file() and file.stat().st_size==32*1024**2
        t0=hot/'Team/payload'
        d0=cold/'Team/payload'
        assert not d0.exists()
        expected=hashlib.sha256(t0.read_bytes()).digest()
        for folder in (hot/'Hot',cold/'Disk'):
            assert hashlib.sha256((folder/'payload').read_bytes()).digest()==expected
        wait_idle('payload','文档-'+('长'*55)+'.txt')
        for attempt in range(3):
            before=t0.stat()
            t=time.monotonic()
            report=json.loads(sp.check_output(['docker','exec',container,'python3','-B','/storage/online.py','now'],timeout=120))['Team']
            dt=time.monotonic()-t
            if not t0.exists():break
            # Host metadata updates can arrive after SMB close. Never accept a
            # skipped move as a success. Prove that it kept the only good copy.
            after=t0.stat()
            assert report['changed']+report['recent'] and not d0.exists(),report
            assert after.st_ino==before.st_ino and after.st_mtime_ns==before.st_mtime_ns
            assert hashlib.sha256(t0.read_bytes()).digest()==expected
            print('DEFER checked original, ctime delta ns',after.st_ctime_ns-before.st_ctime_ns,report,flush=True)
            if attempt<2:wait_idle('payload')
        assert report['moved']>=1 and not t0.exists() and hashlib.sha256(d0.read_bytes()).digest()==expected,report
        print('MOVE',report,'s',round(dt,3),'MB/s',round(report['bytes']/dt/1e6,2),flush=True)
        start_client('verify')
        if os.getenv('TIER_MIXED_IO')=='1':
            start_client('prepare')
            wait_idle(*['batch'+str(i) for i in range(4)])
            signal(True)
            t=time.monotonic()
            with sp.Popen(['docker','exec',container,'python3','-B','/storage/online.py','now'],stdout=sp.PIPE) as proc:
                while not any(d0.parent.glob('.tierfs-*')):
                    assert proc.poll() is None and time.monotonic()-t<10,'move not observed'
                    time.sleep(.01)
                start_client('busy')
                overlap=proc.poll() is None
                report=json.loads(proc.communicate(timeout=150)[0])['Team']
                assert proc.returncode==0 and report['moved']==4,report
            dt=time.monotonic()-t
            for i in range(4):
                name='batch'+str(i)
                assert not (t0.parent/name).exists()
                assert hashlib.sha256((d0.parent/name).read_bytes()).digest()==expected
            print('MIXED',report,'s',round(dt,3),'MB/s',round(report['bytes']/dt/1e6,2),
                  'foreground finished inside move',overlap,flush=True)
        cpu,mem,peak,n=stats()
        dt=time.monotonic()-started
        print('SERVER',json.dumps(dict(seconds=round(dt,2),cpu_seconds=round((cpu-cpu0)/1e6,2),
              cpu_pct_one_core=round((cpu-cpu0)/dt/1e4,1),memory_before_mib=round(mem0/2**20,1),
              memory_after_mib=round(mem/2**20,1),peak_incl_cache_mib=round(peak/2**20,1),tasks=[pids,n])),flush=True)
    finally:
        ended.set()
        thread.join()
        signal(True)

CLIENT=r'''
from pathlib import Path
import hashlib,os,subprocess as sp,time,json,sys,statistics
from concurrent.futures import ThreadPoolExecutor
assert Path('/tmp').is_mount()
def smb(share,cmd,user='editor',deny=False):
    r=sp.run(['smbclient','//127.0.0.1/'+share,'-m','SMB3','-p','445','-U',user,'-c',cmd],
            stdout=sp.PIPE,stderr=sp.STDOUT,timeout=60)
    if deny:
        assert any(m in r.stdout for m in [b'NT_STATUS_ACCESS_DENIED',b'NT_STATUS_LOGON_FAILURE',b'NT_STATUS_NO_SUCH_USER']),r.stdout[:250]
    else:assert r.returncode==0 and b'NT_STATUS_' not in r.stdout,r.stdout[:250]
def measure(name,func,amount,repeat=3):
    elapsed=[]
    for i in range(repeat):
        t=time.monotonic()
        func()
        elapsed.append(time.monotonic()-t)
    print('MEASURE',name,'MB/s',round(amount/1e6/statistics.median(elapsed),2),
          'runs-ms',[round(n*1000,1) for n in elapsed],flush=True)
payload=hashlib.shake_256(b'Mini NAS fixture 1').digest(32*1024**2)
f=Path('/tmp/payload')
f.write_bytes(payload)
tiny=Path('/tmp/tiny')
tiny.write_bytes(payload[:8192])
out=Path('/tmp/received')
name='文档-'+('长'*55)+'.txt'
if sys.argv[1]=='prepare':
    smb('Team',';'.join('put /tmp/payload batch'+str(i) for i in range(4)))
    sys.exit(0)
if sys.argv[1]=='busy':
    def probe(i):
        t=time.monotonic()
        dst='/tmp/read'+str(i)
        smb('Disk',f'put /tmp/tiny concurrent{i};get concurrent{i} {dst};del concurrent{i}')
        assert Path(dst).read_bytes()==tiny.read_bytes()
        return (time.monotonic()-t)*1000
    with ThreadPoolExecutor(4) as pool: times=sorted(pool.map(probe,range(40)))
    print('FOREGROUND Disk 40 write/read/delete batches, 4 clients p50/p95 ms',
          round(statistics.median(times),1),round(times[37],1))
    sys.exit(0)
if sys.argv[1]=='verify':
    measure('Team-after-move-read',lambda:smb('Team','get payload /tmp/received','reader'),len(payload))
    assert out.read_bytes()==payload
    smb('Team','get '+name+' /tmp/received','reader')
    assert out.read_bytes()==tiny.read_bytes()
    print('PASS post-move SMB read hash and long Unicode name')
    sys.exit(0)
for share in ['Disk','Hot','Team']:
    measure(share+'-write',lambda:smb(share,'put /tmp/payload payload'),len(payload))
    measure(share+'-read',lambda:smb(share,'get payload /tmp/received','reader'),len(payload))
    assert out.read_bytes()==payload
    smb(share,'put /tmp/tiny payload','reader',True)
    smb(share,'del payload','reader',True)
    smb(share,'ls','root',True)
    smb(share,'ls','guest',True)
smb('Team','put /tmp/tiny '+name)
print('PASS 3 placements, reader, denied writes/deletes, root and guest')
for share in ['Disk','Team']:
    def op(i):
        start=time.monotonic()
        cmd=';'.join(f'put /tmp/tiny part{i}_{j};rename part{i}_{j} tmp{i}_{j};get tmp{i}_{j} /tmp/out{i};del tmp{i}_{j}' for j in range(4))
        smb(share,cmd)
        assert Path('/tmp/out'+str(i)).read_bytes()==tiny.read_bytes()
        return time.monotonic()-start
    t=time.monotonic()
    with ThreadPoolExecutor(4) as pool:times=sorted(pool.map(op,range(24)))
    print('SMALL',share,'96 cycles 4 clients ops/s',round(384/(time.monotonic()-t),1),
          '4-cycle batch p50/p95 ms',round(statistics.median(times)*1000,1),round(times[22]*1000,1))
'''
