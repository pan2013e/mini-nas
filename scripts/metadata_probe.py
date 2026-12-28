"""Synthetic microbench, sent on stdin into the private lab by metadata_lab."""
import os,sys,time,random,statistics,json,resource,hashlib
from pathlib import Path

layer,base,mixed,index,*sizes=sys.argv[1:]
assert mixed in ('0','1') and index in '01234' and len(index)==1
mixed=mixed=='1'
prefix_cn='测试' if mixed else ''
if not __debug__ or sys.argv[0]!='-':
    raise RuntimeError('run through scripts/check-files.py with assertions enabled')
assert layer in ('host','orb','tier','smb')
if layer=='tier':assert base=='/run/samba/tier-'+hashlib.sha256(b'Team').hexdigest()
if layer=='orb':assert base=='/volumes/disk1/Team'
assert sizes in (['1000'],['1000','10000','100000'])
payload=hashlib.shake_256(b'mini-nas-meta').digest(4096)
def key(i):
    if not mixed:return 'f%06d.bin'%i
    return ('照片','文档','IMG','家庭记录','笔记','视频','素材','工作','旅行','相册📷')[i%10]+'-%06d.bin'%i

def check(ret):
    if ret<0:
        code=C.get_errno()
        raise OSError(code,os.strerror(code))
    return ret

if layer=='smb':
    import ctypes as C
    assert base=='smb://127.0.0.1/Team'
    lib=C.CDLL('libsmbclient.so.0',use_errno=True)
    @C.CFUNCTYPE(None,C.c_char_p,C.c_char_p,C.c_void_p,C.c_int,C.c_void_p,C.c_int,C.c_void_p,C.c_int)
    def auth(host,share,group,ng,user,nu,secret,ns):
        for out,n,data in [(group,ng,b'WORKGROUP'),(user,nu,b'editor'),(secret,ns,os.environ['PASSWD'].encode())]:
            assert len(data)<n
            C.memmove(out,data+b'\0',len(data)+1)
    check(lib.smbc_init(auth,0))
    lib.smbc_readdir.restype=C.c_void_p
    class Entry(C.Structure):
        _fields_=[('kind',C.c_uint),('length',C.c_uint),('desc',C.c_uint),('comment',C.c_void_p),('size',C.c_uint),('name',C.c_char)]
    def listing(path):
        fd=check(lib.smbc_opendir(path.encode()))
        names=[]
        try:
            while True:
                C.set_errno(0)
                ptr=lib.smbc_readdir(fd)
                if not ptr:
                    if C.get_errno():check(-1)
                    return names
                e=Entry.from_address(ptr)
                assert 0<e.size<256
                name=C.string_at(ptr+Entry.name.offset,e.size).decode()
                if name not in ('.','..'):names.append(name)
        finally:check(lib.smbc_closedir(fd))
    buf=C.create_string_buffer(4096)
    def getstat(p):
        check(lib.smbc_stat(p.encode(),buf))
    def read(p):
        fd=check(lib.smbc_open(p.encode(),os.O_RDONLY,0))
        try:
            assert check(lib.smbc_read(fd,buf,4096))==4096 and buf.raw==payload
        finally:check(lib.smbc_close(fd))
    def create(p):
        fd=check(lib.smbc_open(p.encode(),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o660))
        try:assert check(lib.smbc_write(fd,payload,4096))==4096
        finally:check(lib.smbc_close(fd))
    def rename(p,q):check(lib.smbc_rename(p.encode(),q.encode()))
    def unlink(p):check(lib.smbc_unlink(p.encode()))
else:
    listing=os.listdir
    getstat=os.stat
    def read(p):
        with open(p,'rb') as f:assert f.read()==payload
    def create(p):
        with open(p,'xb') as f:assert f.write(payload)==4096
    rename=os.rename
    unlink=os.unlink

def missing(p):
    try:getstat(p)
    except FileNotFoundError:return
    raise AssertionError(p)

def measure(label,op,items):
    ts=[]
    cpu=time.process_time()
    start=time.perf_counter_ns()
    for item in items:
        now=time.perf_counter_ns()
        op(item)
        ts.append((time.perf_counter_ns()-now)/1e3)
    dt=(time.perf_counter_ns()-start)/1e9
    cpu=time.process_time()-cpu
    ts.sort()
    n=len(ts)
    print('META',json.dumps(dict(layer=layer,size=size,op=label,n=n,ms=round(dt*1000,3),
        ops=round(n/dt,1),p50_us=round(statistics.median(ts),1),p95_us=round(ts[(95*n-1)//100],1),
        p99_us=round(ts[(99*n-1)//100],1),cpu_ms=round(cpu*1000,2),
        rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)),flush=True)

if layer=='host':
    assert Path(base).parent.parent.name.startswith('.disposable-files-') and Path(base).name=='Team'
    os.umask(0o007)
    for size in map(int,sizes):
        root=base+'/N'+str(size)
        assert not os.listdir(root)
        measure('seed',create,(root+'/'+key(i) for i in range(size)))

for size in map(int,sizes):
    root=base+'/N'+str(size)
    prefix=root+'/'
    print('START',layer,size,flush=True)
    expected={key(i) for i in range(size)}
    for j in range(3):
        before=time.perf_counter()
        names=listing(root)
        ms=round(1000*(time.perf_counter()-before),3)
        assert len(names)==size and set(names)==expected,(len(names),names[:2])
        print('LIST',layer,size,j,ms,flush=True)
    files=[prefix+key(i) for i in random.Random(17).sample(range(size),256)]
    measure('stat',getstat,files)
    measure('repeat',getstat,files)
    measure('missing',missing,[prefix+prefix_cn+'missing'+str(i) for i in range(256)])
    measure('read',read,files[:128])
    if layer=='orb':continue
    paths=[prefix+prefix_cn+'new'+str(i) for i in range(128)]
    measure('create',create,paths)
    measure('rename',lambda p:rename(p,p+'r'),paths)
    measure('reread',read,[p+'r' for p in paths])
    measure('delete',unlink,[p+'r' for p in paths])

if mixed and layer in ('tier','smb'):
    size=512
    root=base+'/Batch-'+layer+'-'+index
    items=[f'删除-{i:04d}.dat' for i in range(size)]
    assert sorted(listing(root))==items
    for item in items[::32]:read(root+'/'+item)
    measure('bulk-hdd',unlink,[root+'/'+item for item in items])
    assert not listing(root)
