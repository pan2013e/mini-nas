"""Memory correctness and cache coherence inside isolated tmpfs mounts only."""
import os,time,subprocess as sp,sys,errno
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
assert __debug__ and os.listdir('/sys/class/net')==['lo']
assert set(Path('/lab').iterdir())=={Path('/lab')/x for x in ['a','b','s']}
root=Path('/lab')
a,b,s=(root/x for x in ['a','b','s'])
for p in a,b,s:
    assert not list(p.iterdir())
    assert sp.check_output(['stat','-f','-c','%T',p]).strip()==b'tmpfs'
s.chmod(0o700)
m=root/'view'
m.mkdir()
hot=a/'dir'
cold=b/'dir'
hot.mkdir()
cold.mkdir()
for j in range(1200):
    ((hot if j%2 else cold)/f'file-{j:04d}').write_bytes(str(j).encode())
def move(path):
    return sp.run(['/tmp/fs','--move',s,path],capture_output=True,timeout=30)
def exercise(limit):
    # Open/rename before getdents, then pin an active directory snapshot.
    d=m/'dir'
    held=os.open(d,os.O_RDONLY|os.O_DIRECTORY)
    d.rename(m/'other')
    d.mkdir()
    (d/'unrelated').write_bytes(b'x')
    names={f'file-{j:04d}' for j in range(1200)}
    assert set(os.listdir(held))==names
    os.close(held)
    assert os.listdir(d)==['unrelated']
    (d/'unrelated').unlink()
    d.rmdir()
    (m/'other').rename(d)
    with os.scandir(d) as it:
        first=next(it).name
        (d/'changed').touch()
        assert set(os.listdir(d))==names|{'changed'}
        assert {first}|{e.name for e in it}==names
        (d/'changed').unlink()
    def listing(k):
        for _ in range(limit):
            assert set(os.listdir(d))==names
    def small(k):
        for i in range(limit*3):
            f=m/f'file-{k}'
            g=m/f'next-{k}'
            v=f'{i}-{k}'.encode()
            f.write_bytes(v)
            key='user.note'
            assert key not in os.listxattr(f)
            os.setxattr(f,key,v)
            assert os.getxattr(f,key)==v and key in os.listxattr(f)
            os.removexattr(f,key)
            assert key not in os.listxattr(f)
            f.rename(g)
            with g.open('rb') as pinned:
                g.unlink()
                assert pinned.read()==v
                assert not g.exists()
    with ThreadPoolExecutor(6) as t:
        jobs=[t.submit(listing if i<3 else small,i) for i in range(6)]
        for j in jobs:j.result()
    p=m/'blob'
    q=m/'new'
    n=1048576+997
    for i in range(min(15,limit)):
        v=os.urandom(n)
        p.write_bytes(v)
        assert p.read_bytes()==p.read_bytes()==v
        # Overwrite with identical length and unchanged filename.
        w=os.urandom(n)
        with p.open('rb',buffering=0) as reader:
            assert reader.read()==v
            p.write_bytes(w)
            reader.seek(0)
            assert reader.read()==w
        with p.open('r+b') as h:
            h.seek(987)
            h.write(v[:64])
            h.truncate(n-217)
        assert p.read_bytes()==w[:987]+v[:64]+w[1051:-217]
        q.write_bytes(v)
        q.replace(p)
        assert p.read_bytes()==v
        p.unlink()
        p.write_bytes(w)
        assert p.read_bytes()==w
        # RELEASE may arrive asynchronously after close. Retry EBUSY only.
        for _ in range(40):
            result=move('/blob')
            if result.returncode==0:break
            assert result.stderr.strip()==os.strerror(errno.EBUSY).encode(),result
            time.sleep(.02)
        else:raise AssertionError('unreleased final FD')
        assert p.read_bytes()==w and (b/'blob').read_bytes()==w
        p.unlink()
    print('COHERENCE PASS',limit,flush=True)
def launch(cached,vg):
    env=os.environ.copy()
    if cached:env['TIER_READ_CACHE']='1'
    else:env.pop('TIER_READ_CACHE',None)
    cmd=['/tmp/fs',a,b,s,m,'c'*64,'0','0','0','0']
    if vg:
        cmd=['valgrind','--tool=memcheck','--leak-check=full','--show-leak-kinds=all',
             '--errors-for-leak-kinds=definite,indirect','--track-fds=yes','--error-exitcode=93',
             '--num-callers=16']+cmd
    print('RUN cached',cached,'memcheck',vg,flush=True)
    p=sp.Popen(cmd,env=env)
    try:
        for i in range(400):
            if p.poll()!=None:raise RuntimeError(p.returncode)
            if ' /lab/view fuse.tierfs ' in Path('/proc/mounts').read_text():break
            time.sleep(.05)
        else:raise TimeoutError()
        exercise(40)
    finally:
        if p.poll()==None:
            sp.run(['umount',m],check=True)
            assert p.wait(timeout=25)==0,p.returncode
for vg in [False,True]:
    for cached in [False,True]:launch(cached,vg)
print('MEMORY PASS')
