"""Benchmark only the ephemeral no-published-ports integration fixture."""
import os
import subprocess
import threading
from pathlib import Path


def measure(tmp,container,password,signal):
    ended=threading.Event()
    def renew():
        while not ended.wait(15):
            signal(True)
    signal(True)
    thread=threading.Thread(target=renew,daemon=True)
    thread.start()
    try:
        if os.getenv('VIEW_COST')=='1':
            subprocess.run(['docker','exec','-i','-w','/storage',container,'python3','-B','-u','-'],
                       input=Path(__file__).with_name('check-view-cost.py').read_bytes(),check=True,timeout=120)
            return
        if os.getenv('PRESSURE')=='1':
            subprocess.run(['docker','exec','-i','-e','PASSWD','-w','/storage',container,
                            'python3','-B','-u','-'],input=Path(__file__).with_name('check-pressure.py').read_bytes(),
                           env=dict(os.environ,PASSWD=password),timeout=240,check=True)
            return
        subprocess.run(['docker','exec','-i','-w','/storage',container,'python3','-B','-'],
                       input=Path(__file__).with_name('check-online.py').read_bytes(),check=True,timeout=60)
        subprocess.run(['docker','exec','-i','-e','PASSWD','-w','/storage',container,
                        'python3','-B','-u','-'],input=PROGRAM.encode(),
                       env=dict(os.environ,PASSWD=password),timeout=210,check=True)
    finally:
        ended.set()
        thread.join()
        signal(True)


PROGRAM=r"""
import os,sys,tempfile,json,time,subprocess,threading,hashlib,statistics,shutil
from pathlib import Path
sys.path.insert(0,'/storage')
from online import transfer,View,Pace
assert Path('/fixture-benchmark').exists()
host=Path('/sys/fs/cgroup')
def metric(file,key):
    return int(dict(line.split() for line in (host/file).read_text().splitlines())[key])
def cpu():return metric('cpu.stat','usage_usec')/1e6
def memory():return metric('memory.stat','anon')/1048576
def bench(label,fn,n=0):
    mem=[memory()]
    done=threading.Event()
    def poll():
        while not done.wait(.05):mem.append(memory())
    t=threading.Thread(target=poll,daemon=True)
    t.start()
    c=cpu()
    start=time.monotonic()
    try:fn()
    finally:
        duration=time.monotonic()-start
        used=cpu()-c
        done.set()
        t.join()
    print("BENCH",json.dumps(dict(label=label,sec=round(duration,4),
          MiBs=round(n/1048576/duration,2),cores=round(used/duration,3),
          peakAnonMiB=round(max(mem+[memory()]),1))))
def smb(name,cmd):
    r=subprocess.run(['smbclient','//127.0.0.1/'+name,'-U','editor','-p','445','-m','SMB3','-c',cmd],
                     stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=45)
    assert r.returncode==0 and b'NT_STATUS_' not in r.stdout,r.stdout[-500:]
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        while data:=f.read(1024*1024): h.update(data)
    return h.hexdigest()
policy=Path('/policy')
row=json.loads((policy/'shares.json').read_text())['shares'][0]
cfg=json.loads((policy/'bindings.json').read_text())
hot=Path('/volumes/cache/Team')
cold=Path('/volumes/disk1/Team')
view=Path(View('Team').mount)
n=64*1048576
payload=Path('/tmp/payload')
with payload.open('xb') as f:
    for _ in range(64): f.write(os.urandom(1048576))
expected=digest(payload)
bench('idle',lambda:time.sleep(5))
for share in ['Daily','Team']:
    for i in range(3):
        bench('put-'+share,lambda:smb(share,'put /tmp/payload block'),n)
        bench('get-'+share,lambda:smb(share,'get block /tmp/copy'),n)
        assert digest(Path('/tmp/copy'))==expected
    sample=Path('/tmp/tiny')
    sample.write_bytes(os.urandom(4096))
    for i in range(2):
        cmd=';'.join('put /tmp/tiny f'+str(j) for j in range(100))
        bench('100x4KiB-'+share,lambda:smb(share,cmd),100*4096)
assert digest(hot/'block')==expected
def age(p):os.utime(p,(1000,1000))
def move(**kwargs):
    result=transfer(row,cfg,settle=0,**kwargs)
    print('MOVE',result)
    return result
age(hot/'block')
bench('online-uncapped',lambda:move(),n)
assert not (hot/'block').exists() and digest(cold/'block')==expected
smb('Team','put /tmp/payload paced')
age(hot/'paced')
bench('online-capped',lambda:move(pace=Pace(64)),n)
assert not (hot/'paced').exists() and digest(cold/'paced')==expected
for i in range(100):age(hot/('f'+str(i)))
bench('move-100x4KiB',lambda:move(),100*4096)
assert all((cold/('f'+str(i))).read_bytes()==sample.read_bytes() for i in range(100))
# Race open and modification after the copy has already started. An unrelated
# client must be able to finish a full read before the slow move finishes.
smb('Team','put /tmp/payload late')
age(hot/'late')
started=threading.Event()
pause=Pace(24)
def notify(n):
    started.set()
    pause(n)
for mode in ('late-open','late-write','late-rename'):
    results=[]
    started.clear()
    thread=threading.Thread(target=lambda:results.append(move(pace=notify)))
    thread.start()
    assert started.wait(4)
    if mode=='late-open':
        with (view/'late').open('rb') as f:
            bench('concurrent-get',lambda:smb('Team','get block /tmp/copy'),n)
            assert thread.is_alive() and f.read(64)==payload.open('rb').read(64)
            thread.join()
            assert results[0]['busy']==1
    elif mode=='late-write':
        with (view/'late').open('ab') as f:f.write(b'changed')
        thread.join()
        assert (hot/'late').stat().st_size==n+7 and results[0]['changed']==1
        age(hot/'late')
    else:
        (view/'late').rename(view/'renamed')
        thread.join()
        assert (hot/'renamed').stat().st_size==n+7 and results[0]['changed']==1
    assert not (cold/'late').exists()
    print('RACE',mode,'PASS')
# Separate repository, never the credentials or repo of a deployed NAS.
repo=Path('/volumes/disk2/.bench-snapshots')
env=dict(os.environ,RESTIC_PASSWORD=os.urandom(24).hex())
def restic(*args):
    subprocess.run(['restic','-r',str(repo),'--no-cache',*args],env=env,stdout=subprocess.DEVNULL,check=True)
restic('init')
bench('first-backup',lambda:restic('backup',str(cold/'block')),n)
bench('unchanged-backup',lambda:restic('backup',str(cold/'block')))
bench('full-repo-check',lambda:restic('check','--read-data'),n)
review=Path('/volumes/disk2/.bench-restore')
bench('restore-verify',lambda:restic('restore','latest','--verify','--target',str(review)),n)
assert digest(review/'volumes/disk1/Team/block')==expected
print('BENCHMARK PASS')
"""
