"""Self-contained test, including sparse metadata and deliberately abrupt descriptor closes."""
import os,sys,json,subprocess as sp,time,hashlib,random,errno,signal,fcntl
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
assert __debug__ and os.listdir('/sys/class/net')==['lo']
root=Path('/lab')
hot,cold,state,mount=[root/i for i in ['a','b','state','view']]
for d in (hot,cold,state,mount):
    assert sp.check_output(['stat','-f','-c','%T',d]).strip()==b'tmpfs' and not list(d.iterdir())
seconds=int(sys.argv[1])
assert 3<=seconds<=259200
def launch(enabled):
    p=sp.Popen(['/tierfs',hot,cold,state,mount,'c'*64,'4','0','0','0'],
               env=dict(os.environ,TIER_PASSTHROUGH='read',TIER_TELEMETRY=str(int(enabled))))
    for _ in range(150):
        if p.poll()!=None:raise RuntimeError('daemon stopped')
        if ' /lab/view fuse.tierfs ' in Path('/proc/mounts').read_text():return p
        time.sleep(.02)
    raise TimeoutError()
def stop(p):
    sp.run(['umount',mount],check=True)
    assert p.wait(timeout=6)==0
def call(item):
    return sp.run(['/tierfs','--move',state,item],capture_output=True,timeout=20)
def move(item):
    for _ in range(40):
        r=call('/'+item)
        if r.returncode==0:return
        assert r.stderr.strip()==os.strerror(errno.EBUSY).encode(),(item,r.stderr)
        time.sleep(.01)
    raise RuntimeError('stuck pin')
p=launch(True)
sparse=mount/'测试🙂, (a) $[7] #é'
with sparse.open('xb') as f:
    f.write(b'start');f.seek(32*1024*1024+17);f.write(b'end')
    os.fsync(f.fileno())
os.setxattr(sparse,'user.test',b'attr')
move(sparse.name)
assert sparse.read_bytes()==b'start'+bytes(32*1024*1024+12)+b'end'
assert (cold/sparse.name).stat().st_blocks<1024 and os.getxattr(sparse,'user.test')==b'attr'
sparse.unlink()
for i in range(384):
    name='item-'+str(i)
    ((hot if i%2 else cold)/name).write_bytes(bytes([i%256]))
assert len(list(mount.iterdir()))==384
for i in range(384): (mount/('item-'+str(i))).unlink()
assert call('FLUSH_STATS').returncode==0
t=state/'metrics.json'
assert t.stat().st_size<768 and (t.stat().st_mode&0o077)==0
assert json.loads(t.read_bytes())['moves']==1 and sparse.name not in t.read_text()
stop(p)
p=launch(False)
assert call('FLUSH_STATS').returncode==0 and not t.exists()
stop(p)
print('SPARSE_NAMES_PRIVACY_PASS',flush=True)
p=launch(True)
for i in range(8):(mount/('lane'+str(i))).mkdir()
def io(i):
    r=random.Random(step*17+i)
    src=mount/f'lane{i}/a'
    dst=src.with_name('b')
    buf=r.randbytes(r.choice((0,400,4097,16384,65539)))
    src.write_bytes(buf)
    if step%9==0:os.setxattr(src,'user.test',str(step).encode())
    with src.open('rb') as h:
        src.rename(dst)
        assert h.read()==buf
        if step%17==0:assert call('/lane%d/b'%i).returncode!=0
    if (step+i)%19==0:move(f'lane{i}/b')
    if step%9==0:assert os.getxattr(dst,'user.test')==str(step).encode()
    assert dst.read_bytes()==buf
    with dst.open('r+b') as h:
        h.truncate(128);h.seek(0);h.write(b'end')
    assert dst.read_bytes()==b'end'+buf[:128].ljust(128,b'\0')[3:]
    dst.unlink()
    assert not os.listdir(src.parent)
    return len(buf)
start=time.monotonic()
def sample():
    assert p.poll()==None
    path=Path('/proc/%s'%p.pid)
    stats={s.split(':')[0]:int(s.split()[1]) for s in (path/'status').read_text().splitlines() if s.startswith(('Threads:','VmRSS:','RssAnon:','VmHWM:'))}
    assert call('FLUSH_STATS').returncode==0
    report=json.loads(t.read_text())
    assert report['errors']==0 and not report['sealed']
    print(json.dumps(dict(elapsed=round(time.monotonic()-start,2),rounds=step,bytes=count,fd=len(os.listdir(path/'fd')),**stats,**report)),flush=True)
step=0;count=0;next_at=0
with ThreadPoolExecutor(max_workers=8) as pool:
    while time.monotonic()-start<seconds:
        count+=sum(pool.map(io,range(8)))
        step+=1
        if time.monotonic()-start>=next_at:
            time.sleep(.1);sample();next_at+=60
        time.sleep(.5 if seconds>=3600 else .002)
for i in range(8):(mount/f'lane{i}').rmdir()
time.sleep(.25);sample();stop(p)
print('SOAK_PASS',seconds,step,flush=True)
