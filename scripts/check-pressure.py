"""Disposable SMB loopback tests. Invoked only by scripts/check-files.py."""
import concurrent.futures as futures
import hashlib,json,os,statistics,subprocess,sys,time
from pathlib import Path
sys.path.insert(0,'/storage')
from online import View,transfer
assert Path('/fixture-benchmark').is_dir()
assert Path('/volumes/cache/Team').is_dir()
policy=Path('/policy')
row=json.loads((policy/'shares.json').read_text())['shares'][0]
cfg=json.loads((policy/'bindings.json').read_text())
hot=Path('/volumes/cache/Team')
cold=Path('/volumes/disk1/Team')
view=Path(View('Team').mount)
client=['smbclient','//127.0.0.1/Team','-U','editor','-p','445','-m','SMB3','-c']
def smb(cmd):
    r=subprocess.run(client+[cmd],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=45)
    assert r.returncode==0 and b'NT_STATUS_' not in r.stdout,r.stdout[-600:]
    return r.stdout.decode()
def cpu():
    return int(dict(x.split() for x in Path('/sys/fs/cgroup/cpu.stat').read_text().splitlines())['usage_usec'])/1e6
def record(key,sec,c,count=1,size=0,extra=None):
    print('MEASURE',json.dumps(dict(op=key,seconds=sec,cores=c/sec,count=count,
          ops=count/sec,MiBs=size/1048576/sec,**(extra or {}))),flush=True)
def bench(key,fn,count=1,size=0):
    c=cpu()
    start=time.perf_counter()
    result=fn()
    sec=time.perf_counter()-start
    record(key,sec,cpu()-c,count,size)
    return result
def checksum(p):
    return hashlib.sha256(p.read_bytes()).digest()

tiny=Path('/tmp/small')
tiny.write_bytes(os.urandom(4096))
smb('mkdir Album;put /tmp/small Album/a.jpg;put /tmp/small Album/b.jpg')
os.utime(hot/'Album/a.jpg',(1000,1000))
time.sleep(1.1)
os.utime(hot/'Album/b.jpg',None)
print('PARTIAL',transfer(row,cfg,settle=1),flush=True)
print('SMB_VIEW',smb('ls Album/*; get Album/a.jpg /tmp/a; get Album/b.jpg /tmp/b'),flush=True)
assert (cold/'Album/a.jpg').exists() and (hot/'Album/b.jpg').exists()
assert not (hot/'Album/a.jpg').exists() and not (cold/'Album/b.jpg').exists()
assert checksum(Path('/tmp/a'))==checksum(tiny)==checksum(Path('/tmp/b'))
assert sorted(os.listdir(view/'Album'))==['a.jpg','b.jpg']
for p in (hot,cold,view):
    s=os.statvfs(p)
    print('SPACE',p,s.f_blocks*s.f_frsize,s.f_bavail*s.f_frsize,flush=True)
for cmd in ['get ALBUM/A.JPG /tmp/upper1','get album/B.JPG /tmp/upper2','ls Album/*.JPG']:
    r=subprocess.run(client+[cmd],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    assert r.returncode==0 and b'NT_STATUS_' not in r.stdout,r.stdout
    if cmd.startswith('ls'):assert b'a.jpg' in r.stdout and b'b.jpg' in r.stdout
    print('CASE',cmd,'PASS',flush=True)
smb('put /tmp/small Album/中文名.txt;get Album/中文名.txt /tmp/unicode;del Album/中文名.txt')
assert checksum(Path('/tmp/unicode'))==checksum(tiny)
def parallel(n,fn):
    with futures.ThreadPoolExecutor(max_workers=n) as pool:
        return list(pool.map(fn,range(n)))
data=Path('/tmp/random')
n=32*1048576
data.write_bytes(os.urandom(n))
digest=checksum(data)
for workers in (1,4):
    for repeat in range(3):
        bench(f'write-{workers}',lambda:parallel(workers,lambda i:smb(f'put /tmp/random big{i}')),workers,n*workers)
        bench(f'read-{workers}',lambda:parallel(workers,lambda i:smb(f'get big{i} /tmp/res{i}')),workers,n*workers)
        for i in range(workers):
            assert checksum(Path(f'/tmp/res{i}'))==checksum(hot/f'big{i}')==digest
def mixed(i):
    t=time.perf_counter()
    if i%2==0:smb(f'put /tmp/random big{i}')
    else:smb(f'get big{i} /tmp/res{i}')
    return 1000*(time.perf_counter()-t)
for _ in range(3):
    times=bench('mixed-4',lambda:parallel(4,mixed),4,n*4)
    print('LATENCY',json.dumps(times),flush=True)
    assert all(checksum(hot/f'big{i}')==digest for i in range(4))
for i in range(4):
    smb(f'del big{i}')
workers=4
qty=50
def names(i):
    return [f'f{i}-{j}' for j in range(qty)]
for iteration in range(3):
    for key,cmd in [('create','put /tmp/small {0}'),('rename','rename {0} {0}r'),('readtiny','get {0}r /tmp/out{0}'),('delete','del {0}r')]:
        bench(key,lambda:parallel(workers,lambda i:smb(';'.join(cmd.format(name) for name in names(i)))),workers*qty)
        for i in range(workers):
            for name in names(i):
                if key=='delete':assert not (view/(name+'r')).exists()
                elif key=='readtiny':assert checksum(Path('/tmp/out'+name))==checksum(tiny)
                else:assert checksum(view/(name if key=='create' else name+'r'))==checksum(tiny)
        if key=='create':
            bench('list',lambda:parallel(4,lambda i:smb('ls')),4)
for iteration in range(3):
    for j in range(200):
        p=hot/f'move{iteration}-{j}'
        p.write_bytes(tiny.read_bytes())
        os.utime(p,(1000,1000))
    result=bench('move-small',lambda:transfer(row,cfg,settle=0),200,200*4096)
    assert result['moved']==200,result
    for j in range(200): assert checksum(cold/f'move{iteration}-{j}')==checksum(tiny)
# Distinct payloads catch cross-client mix-ups and content substitution.
def independent(i):
    local=Path(f'/tmp/unique{i}')
    out=Path(f'/tmp/unique{i}-out')
    local.write_bytes(os.urandom(1048576+37*i))
    for j in range(4):
        name=f'user-{i}-{j}'
        smb(f'put {local} {name}; rename {name} {name}.m; get {name}.m {out}; del {name}.m')
        assert checksum(out)==checksum(local) and not (view/(name+'.m')).exists()
parallel(8,independent)
print('8 clients x 4 independent round trips PASS',flush=True)
print('PRESSURE PASSED',flush=True)
