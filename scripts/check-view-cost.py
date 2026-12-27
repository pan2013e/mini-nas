"""Read-only warm comparison plus disposable synchronous writes, never a physical disk benchmark."""
import hashlib,json,os,statistics,sys,time
from pathlib import Path

sys.path.insert(0,'/storage')
from online import View
assert Path('/fixture-benchmark').is_dir()
base=Path('/volumes/cache/Team')
view=Path(View('Team').mount)
assert not (base/'perf').exists()
(view/'perf').mkdir()
hot=base/'perf'
stack=view/'perf'
block=os.urandom(1024*1024)
n=32
with (stack/'sample').open('xb') as f:
    for _ in range(n): f.write(block)
    f.flush()
    os.fsync(f.fileno())
for i in range(250):
    (stack/str(i)).write_bytes(block[:4096])
assert (hot/'sample').stat().st_size==n*len(block)

def cpu():
    return int(dict(x.split() for x in Path('/sys/fs/cgroup/cpu.stat').read_text().splitlines())['usage_usec'])/1e6

def measure(p,op,r):
    count=n if op in ('read','write') else 250
    c=cpu()
    start=time.perf_counter()
    if op=='read':
        with (p/'sample').open('rb',buffering=0) as f:
            for i in range(n): assert f.read(len(block))==block
    elif op=='write':
        with (p/('out'+str(r))).open('xb',buffering=0) as f:
            for i in range(n): assert f.write(block)==len(block)
            os.fsync(f.fileno())
    elif op=='stat':
        for i in range(count):assert (p/str(i)).stat().st_size==4096
    elif op=='tiny':
        for i in range(count):assert (p/str(i)).read_bytes()==block[:4096]
    elapsed=time.perf_counter()-start
    cores=(cpu()-c)/elapsed
    if op=='write':
        saved=hot/('out'+str(r))
        with saved.open('rb') as f:
            for i in range(n):assert f.read(len(block))==block
        saved.unlink()
    print('VIEWBENCH',json.dumps(dict(branch='base' if p==hot else 'fuse',op=op,
          seconds=elapsed,rate=count/elapsed,cpu=cores,round=r)),flush=True)

for r in range(6):
    for op in ['read','write','stat','tiny']:
        for folder in ([hot,stack] if r%2==0 else [stack,hot]):
            measure(folder,op,r)
print('VIEW COST PASS',flush=True)
