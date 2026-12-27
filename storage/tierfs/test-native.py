"""Disposable Linux test fixture. No Samba client, server, unionfs or host drives."""
import hashlib,errno,subprocess as sp,time,os,signal
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

assert not any(Path('/usr/sbin').glob('smbd'))
root=Path('/lab')
for d in ('fast','bulk','state'):
    p=root/d
    assert not list(p.iterdir())
    assert sp.check_output(['stat','-f','-c','%T',p],text=True).strip()=='tmpfs'
hot=root/'fast/files'
data=root/'bulk/files'
state=root/'state'
mount=root/'pool'
for p in (data,hot,mount):
    p.mkdir(mode=0o770)
state.chmod(0o700)
key='a'*64
for tag,p in [('1',hot),('2',data)]:
    (p.parent/'.mini-nas-volume').write_text(tag*32)

def start(id=key,rate=0,interval=0,crash=False,expect=True,extra=None,fault=False):
    flags=dict(os.environ,TIER_CACHE_ID='1'*32,TIER_DATA_ID='2'*32)
    if extra:
        if 'TIER_POSIX_ACL' in extra:
            flags.pop('TIER_READ_CACHE',None)
            flags.pop('TIER_PASSTHROUGH',None)
        flags.update(extra)
    if crash:flags['CUT_PUBLISH']='1'
    proc=sp.Popen(['/labfs/faultfs' if crash or fault else '/labfs/tierfs',str(hot),str(data),str(state),
                   str(mount),id,'16','0',str(interval),str(rate)],env=flags)
    if not expect:
        assert proc.wait(timeout=4)!=0
        return
    for _ in range(150):
        if proc.poll()!=None:raise RuntimeError('mount failed')
        if ' /lab/pool fuse.tierfs ' in Path('/proc/mounts').read_text():return proc
        time.sleep(.02)
    raise RuntimeError('timeout')
def stop(proc):
    sp.run(['umount',str(mount)],check=True)
    proc.wait(timeout=5)
def move(name):
    return sp.run(['/labfs/tierfs','--move',str(state),'/'+name],capture_output=True,timeout=10)
def wait_for(pred):
    for _ in range(250):
        if pred():return
        time.sleep(.02)
    raise RuntimeError('time out')

proc=start()
start(expect=False)
assert (state/'move.sock').is_socket()
(mount/'Folder').mkdir()
payload=os.urandom(2**20+17)
a=mount/'Folder/α.txt'
a.write_bytes(payload)
os.setxattr(a,'user.test',b'meta')
assert (hot/'Folder/α.txt').is_file()
with a.open('rb') as one,a.open('rb') as two:
    assert move('Folder/α.txt').returncode!=0
    one.close()
    assert move('Folder/α.txt').returncode!=0
assert move('Folder/α.txt').returncode==0
assert (data/'Folder/α.txt').read_bytes()==a.read_bytes()==payload
assert os.getxattr(a,'user.test')==b'meta'
(mount/'Folder/β.txt').write_bytes(b'cache')
(mount/'Folder').rename(mount/'Both')
assert set(os.listdir(mount/'Both'))=={'α.txt','β.txt'}
print('NATIVE merged listing, dual handle, xattr, move and split rename PASS')
def roundtrip(i):
    p=mount/f'p{i}'
    v=os.urandom(32768+i)
    for j in range(12):
        p.write_bytes(v)
        t=mount/f't{i}'
        p.rename(t)
        assert t.read_bytes()==v
        t.unlink()
with ThreadPoolExecutor(8) as pool:list(pool.map(roundtrip,range(8)))
print('NATIVE 8x12 independent local operations PASS')
with (mount/'ongoing').open('wb',buffering=0) as f:
    f.write(b'first')
    space=os.statvfs(hot)
    with (hot.parent/'fill').open('wb') as pressure:
        os.posix_fallocate(pressure.fileno(),0,space.f_bavail*space.f_frsize-14*2**20)
    (mount/'spill').write_bytes(b'cold')
    assert (data/'spill').exists() and os.statvfs(mount).f_blocks==os.statvfs(data).f_blocks
    f.write(b'last')
    assert (hot/'ongoing').read_bytes()==b'firstlast'
(hot.parent/'fill').unlink()
(mount/'returned').write_bytes(b'cache')
assert (hot/'returned').exists()
print('NATIVE threshold bypass and handle placement PASS')
(hot/'escape').symlink_to('/etc/passwd')
try:(mount/'escape').read_bytes()
except OSError:pass
else:raise AssertionError('symlink access')
(hot/'escape').unlink()
stop(proc)
start('b'*64,expect=False)
(hot/'spill').write_bytes(b'new')
start(expect=False)
assert (data/'spill').read_bytes()==b'cold' and (hot/'spill').read_bytes()==b'new'
(hot/'spill').unlink()
print('NATIVE wrong binding and ambiguous files refused PASS')
proc=start(crash=True)
(mount/'cut').write_bytes(payload)
assert move('cut').returncode!=0
assert proc.wait(timeout=4)==86
assert (state/'publish').exists() and (data/'cut').exists() and (hot/'cut').exists()
sp.run(['umount','-l',str(mount)],check=True)
proc=start(rate=3)
assert (mount/'cut').read_bytes()==payload and not (state/'publish').exists()
assert (hot/'cut').exists() and not (data/'cut').exists()
print('NATIVE interrupted publication and verified rollback PASS')
for action in ('append','open','rename'):
    p=mount/action
    p.write_bytes(payload)
    with ThreadPoolExecutor(1) as pool:
        job=pool.submit(move,action)
        wait_for(lambda:any(data.glob('.tierfs-*')))
        if action=='append':
            with p.open('ab') as f:f.write(b'new')
        if action=='rename':p.rename(mount/'different')
        if action=='open':held=p.open('rb')
        assert job.result().returncode!=0
        if action=='open':held.close()
        assert not (data/action).exists()
        assert (mount/('different' if action=='rename' else action)).read_bytes()==payload+(b'new' if action=='append' else b'')
print('NATIVE mid-copy append, late open and rename PASS')
stop(proc)
proc=start(interval=1)
wait_for(lambda:(data/'cut').exists() and not (hot/'cut').exists())
assert (mount/'cut').read_bytes()==payload
stop(proc)
print('NATIVE periodic evacuation PASS')
proc=start(rate=2)
(mount/'disconnect').write_bytes(payload)
with ThreadPoolExecutor(1) as pool:
    t=pool.submit(move,'disconnect')
    wait_for(lambda:any(data.glob('.tierfs-*')))
    (data.parent/'.mini-nas-volume').unlink()
    assert t.result().returncode!=0
    assert (hot/'disconnect').read_bytes()==payload
    assert not (data/'disconnect').exists()
proc.wait(timeout=5)
assert ' /lab/pool fuse.tierfs ' not in Path('/proc/mounts').read_text()
print('NATIVE marker revoked mid-copy, source preserved PASS')
(data.parent/'.mini-nas-volume').write_text('2'*32)
proc=start()
# Force ENOSPC only on the bounded scratch cache for an already-open file.
with (mount/'unfinished').open('xb',buffering=0) as f:
    f.write(b'header')
    s=os.statvfs(hot)
    with (hot.parent/'full').open('wb') as fill:
        os.posix_fallocate(fill.fileno(),0,s.f_frsize*s.f_bavail)
    try:
        # A short write into the final allocated page can precede ENOSPC.
        assert f.write(b'x'*1048576)<1048576
        f.write(b'x'*1048576)
    except OSError as e:assert e.errno==errno.ENOSPC,e
    else:raise AssertionError("full volume")
    (mount/'bypassed').write_bytes(b'new')
    assert (data/'bypassed').read_bytes()==b'new'
(hot.parent/'full').unlink()
assert move('unfinished').returncode!=0 and (hot/'unfinished').exists()
marker=state/('incomplete-0-'+str((hot/'unfinished').stat().st_ino))
assert marker.read_bytes()==b'/unfinished'
assert marker.stat().st_mode&0o777==0o600
assert not (data/'unfinished').exists()
(mount/'limited').write_bytes(payload)
with (data.parent/'quota').open('wb') as reserve:
    os.posix_fallocate(reserve.fileno(),0,180*1024*1024)
assert move('limited').returncode!=0 and not (data/'limited').exists()
assert (hot/'limited').read_bytes()==payload
(data.parent/'quota').unlink()
assert move('limited').returncode==0 and (data/'limited').read_bytes()==payload
stop(proc)
print('NATIVE real ENOSPC, partial retained, bypass and target reserve PASS')

proc=start()
rewind=mount/'rewind'
rewind.mkdir()
(rewind/'one').touch()
fd=os.open(rewind,os.O_RDONLY|os.O_DIRECTORY)
assert os.listdir(fd)==['one']
(rewind/'one').rename(rewind/'two')
os.lseek(fd,0,os.SEEK_SET)
assert os.listdir(fd)==['two']
assert move('rewind/two').returncode==0
os.lseek(fd,0,os.SEEK_SET)
assert os.listdir(fd)==['two']
os.close(fd)
(rewind/'two').unlink()
rewind.rmdir()
deep=mount
for i in range(64):
    deep=deep/'a'
    deep.mkdir()
try:(deep/'refuse').mkdir()
except OSError as e:assert e.errno==errno.ENAMETOOLONG,e
else:raise AssertionError('created directory over depth limit')
(mount/'wrap').mkdir()
try:(mount/'a').rename(mount/'wrap/a')
except OSError as e:assert e.errno==errno.ENAMETOOLONG,e
else:raise AssertionError('over-depth rename')
assert deep.is_dir()
for i in range(64):
    deep.rmdir()
    deep=deep.parent
(mount/'wrap').rmdir()
stop(proc)
print('NATIVE same-handle rewind, depth limit and nested rename PASS')
exec(Path('/extra.py').read_text())
