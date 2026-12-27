"""Never run against real paths. Fail unless all branches are empty tmpfs."""
import errno
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from unittest.mock import patch

sys.path.insert(0, '/storage')
from online import View,transfer
import mover
from recovery import reconcile
from maintenance import guard

root=Path('/volumes')
tokens={'disk1':'a'*32,'cache':'b'*32,'disk2':'c'*32}
for slot in tokens:
    path=root/slot
    assert subprocess.check_output(['stat','-f','-c','%T',path],text=True).strip()=='tmpfs'
    assert not list(path.iterdir())
assert os.statvfs(root/'cache').f_blocks*os.statvfs(root/'cache').f_frsize==64*2**20
for k,t in tokens.items():
    (root/k/'.mini-nas-volume').write_text(t)
bindings=dict(volumes=tokens,uuids=tokens,planHash='test')
def lease(valid=True):
    Path('/guard/check.json').write_text(json.dumps(dict(at=int(time.time()),volumes=tokens if valid else {},planHash='test')))
lease()
def setup(name,threshold=0):
    hot=root/'cache'/name
    cold=root/'disk1'/name
    hot.mkdir()
    cold.mkdir()
    code="""import {view} from './views.mjs';
      const [name,hot,cold]=process.argv.slice(1);
      console.log(view(name,hot,cold,true,Number(process.argv[4]),[process.argv[5],process.argv[6]]));"""
    view=Path(subprocess.check_output(['node','--input-type=module','-e',code,name,hot,cold,str(threshold),tokens["cache"],tokens["disk1"]],text=True).strip())
    row=dict(name=name,target='disk1',exportSMB=True,mode='stage')
    return hot,cold,view,row

def space(p):
    f=os.statvfs(p)
    return [v*f.f_frsize for v in (f.f_blocks,f.f_bavail)]
def age(p):
    os.utime(p,(123,123))
def sync(row):
    return transfer(row,bindings,settle=0)
def write_exact(p,data):
    with p.open('xb',buffering=0) as f:
        total=0
        while total<len(data):
            n=f.write(data[total:])
            assert n
            total+=n
        os.fsync(f.fileno())

hot,cold,view,row=setup('Full')
data=os.urandom(2**20)
write_exact(view/'keep',data)
# Age only after the failed write has been rejected.
write_exact(cold/'old',data)
print('capacity',space(hot),space(cold),space(view))
assert space(view)==space(hot)
try:
    with (view/'large').open('xb',buffering=0) as f:
        for _ in range(72):
            f.write(data)
        os.fsync(f.fileno())
    raise AssertionError('expected ENOSPC')
except OSError as e:
    print('cache full',e.errno,space(view),'partial', (hot/'large').stat().st_size)
    assert e.errno==errno.ENOSPC and space(view)[1]==0
assert not (cold/'large').exists() and (view/'keep').read_bytes()==data and (view/'old').read_bytes()==data
assert Path('/work/incomplete-'+str((hot/'large').stat().st_ino)).exists()
age(hot/'large')
assert transfer(row,bindings,settle=600)['unsafe']==1
assert not (cold/'large').exists()
print('failed upload not promoted PASS')
(view/'large').unlink()
write_exact(view/'resumed',data)
assert (hot/'resumed').read_bytes()==data
print('cache full / both layers readable / writes resume PASS')

# Simulate low free space without actually filling a physical target.
quota=root/'disk1/quota'
os.close(os.open(quota,os.O_CREAT|os.O_WRONLY,0o600))
with quota.open('r+b') as f:os.posix_fallocate(f.fileno(),0,128*2**20)
try:
    sync(row)
    raise AssertionError('target reserve')
except RuntimeError as e:
    assert 'low space' in str(e),e
quota.unlink()
assert (hot/'keep').read_bytes()==data
print('target low space PASS')

# Real errno injection at specific I/O boundaries, in the test process only.
for op,error in [('write',errno.ENOSPC),('fsync',errno.EIO),('write',errno.ENODEV),('link',errno.EIO)]:
    with patch.object(mover.os,op,side_effect=OSError(error,'test')):
        try:sync(row)
        except OSError as e:assert e.errno==error,e
        else:raise AssertionError(op)
    assert (hot/'keep').read_bytes()==data and not (cold/'keep').exists()
    print('fault',op,errno.errorcode[error],'PASS')
for kind in ['marker','lease']:
    marker=root/'disk1/.mini-nas-volume'
    def detach(length):
        if kind=='marker':marker.write_text('0'*32)
        else:lease(False)
    try:
        transfer(row,bindings,settle=0,pace=detach)
    except RuntimeError:pass
    else:raise AssertionError(kind)
    assert (hot/'keep').read_bytes()==data and not (cold/'keep').exists()
    lease()
    marker.write_text(tokens['disk1'])
    print('lost during copy',kind,'PASS')
assert sync(row)['moved']==2
print('resume after correct mount PASS')
# Separate mount for each crash point. Kill only a child created in this container.
for step in ['partial','verified','after-link','after-dirsync','after-unlink','before-cleanup']:
    hot,cold,view,row=setup('Fault'+step)
    target=hot/'sample'
    write_exact(target,data+data)
    age(target)
    pid=os.fork()
    if pid==0:
        def killed():
            os.kill(os.getpid(),signal.SIGKILL)
        write,syncfd,link,unlink=os.write,os.fsync,os.link,os.unlink
        def killwrite(*args):
            n=write(*args)
            if step=='partial':killed()
            return n
        def killflush(fd):
            syncfd(fd)
            if step=='after-dirsync' and os.path.samestat(os.fstat(fd),cold.stat()):killed()
        def killlink(*args,**kwargs):
            if step=='verified':killed()
            link(*args,**kwargs)
            if step=='after-link':killed()
        def killunlink(name,**kwargs):
            if step=='before-cleanup' and name.startswith('.mini-transfer-'):killed()
            unlink(name,**kwargs)
            if step=='after-unlink' and name=='sample':killed()
        os.write,os.fsync,os.link,os.unlink=killwrite,killflush,killlink,killunlink
        sync(row)
        os._exit(88)
    _,rc=os.waitpid(pid,0)
    assert os.waitstatus_to_exitcode(rc)==-signal.SIGKILL,(step,rc)
    layers=[p for p in [target,cold/'sample'] if p.exists()]
    assert layers and all(p.read_bytes()==data+data for p in layers)
    print('SIGKILL',step,'source=',target.exists(),'destination=',(cold/'sample').exists(),'intact=',len(layers))
    if step in ['after-link','after-dirsync','after-unlink','verified']:
        try:
            (view/'unexpected').touch()
        except OSError as e:
            assert e.errno==errno.EIO,e
        else:raise AssertionError('unsafe post-crash admission')
    checked=reconcile(root,row,lambda:guard(bindings))
    assert checked['rolled_back']==int(len(layers)==2)
    assert checked['unlinked_alias']==int(not target.exists())
    assert (target if target.exists() else cold/'sample').read_bytes()==data+data
    assert target.exists() != (cold/'sample').exists()
    assert not any(reconcile(root,row,lambda:guard(bindings)).values())
    print('recovery and replay',step,'PASS')
hot,cold,view,row=setup('Ambiguous')
(hot/'x').write_bytes(b'original')
(cold/'x').write_bytes(b'changed')
os.link(cold/'x',cold.parent/('.mini-transfer-'+'0'*32))
try:reconcile(root,row,lambda:guard(bindings))
except RuntimeError as e:assert 'ambiguous' in str(e)
else:raise AssertionError('ambiguous rollback')
assert (hot/'x').read_bytes()==b'original' and (cold/'x').read_bytes()==b'changed'
print('ambiguous data preserved PASS')

# Never rename just the cache half of a split directory. Neither an overwrite
# across layers nor a same-name directory rename should resurrect old data.
hot,cold,view,row=setup('Split')
for folder in [hot,cold]:
    (folder/'Album').mkdir()
(hot/'Album/b').write_bytes(b'2')
(cold/'Album/a').write_bytes(b'1')
assert set(os.listdir(view/'Album'))=={'a','b'}
(view/'Album').rename(view/'Archive')
assert set(os.listdir(view/'Archive'))=={'a','b'} and not (view/'Album').exists()
(view/'Archive').rename(view/'Album')
for src,dst in [('Album/b','Album/a')]:
    try:(view/src).rename(view/dst)
    except OSError as e:assert e.errno in (errno.EBUSY,errno.EEXIST),e
    else:raise AssertionError('split/overwrite')
assert set(os.listdir(view/'Album'))=={'a','b'}
(view/'Album/b').rename(view/'Album/c')
assert (view/'Album/c').read_bytes()==b'2'
print('mixed directory rename, cross-layer overwrite denied; single-file rename PASS')

# Bounded, separate tmpfs filesystems: never fill a physical cache to test thresholds.
threshold=16*2**20
hot,cold,view,row=setup('Route',threshold)
(view/'Photos').mkdir()
assert (hot/'Photos').exists() and not (cold/'Photos').exists()
ongoing=(view/'Photos/active').open('xb',buffering=0)
ongoing.write(b'first')
write_exact(view/'Photos/old',b'old')
ballast=root/'cache/ballast'
def free_to(n):
    if not ballast.exists():ballast.touch()
    with ballast.open('r+b') as file:
        file.truncate(0)
        os.posix_fallocate(file.fileno(),0,space(hot)[1]-n)
    assert space(hot)[1]==n
free_to(threshold)
assert space(view)==space(cold)
write_exact(view/'Photos/disk',b'low')
assert not (hot/'Photos/disk').exists() and (cold/'Photos/disk').read_bytes()==b'low'
ongoing.write(b'last')
ongoing.close()
assert (hot/'Photos/active').read_bytes()==b'firstlast' and not (cold/'Photos/active').exists()
(view/'Photos/old').write_bytes(b'modified')
assert (hot/'Photos/old').read_bytes()==b'modified' and not (cold/'Photos/old').exists()
(view/'Photos/Sub').mkdir()
write_exact(view/'Photos/Sub/hdd',b'data')
assert (cold/'Photos/Sub/hdd').is_file()
free_to(0)
assert space(hot)[1]==0
write_exact(view/'EvenWhenFull',b'completely full')
assert (cold/'EvenWhenFull').read_bytes()==b'completely full'
marker=root/'disk1/.mini-nas-volume'
marker.write_text('9'*32)
try:write_exact(view/'WrongDisk',b'no')
except OSError:pass
else:raise AssertionError('target identity not checked')
assert not (hot/'WrongDisk').exists() and not (cold/'WrongDisk').exists()
marker.write_text(tokens['disk1'])
free_to(threshold+2**20)
write_exact(view/'still-on-disk',b'low')
assert (cold/'still-on-disk').is_file()
free_to(threshold+threshold//4)
assert space(view)==space(hot)
write_exact(view/'Photos/Sub/cached',b'new')
assert (hot/'Photos/Sub/cached').is_file()
(view/'Photos/disk').write_bytes(b'still disk')
assert not (hot/'Photos/disk').exists() and (cold/'Photos/disk').read_bytes()==b'still disk'
ballast.unlink()
(view/'Photos').rename(view/'Archive')
assert (cold/'Archive/disk').read_bytes()==b'still disk'
assert (hot/'Archive/active').read_bytes()==b'firstlast'
assert not (view/'Photos').exists()
assert set(os.listdir(view/'Archive/Sub'))=={'cached','hdd'}
(view/'New').mkdir()
(view/'Archive').rename(view/'New/Archive')
assert (cold/'New/Archive/disk').is_file() and (hot/'New/Archive/active').is_file()
(view/'Existing').mkdir()
try:(view/'New/Archive').rename(view/'Existing')
except OSError as e:assert e.errno in [errno.EEXIST,errno.ENOTEMPTY],e
else:raise AssertionError('replaced another directory')
assert (cold/'New/Archive/disk').exists() and (hot/'New/Archive/active').exists()
print('low space at 16 MiB / hysteresis / resume at 20 MiB / pinned handles / multi-level split rename PASS')

# In this private mount namespace only, mount another temporary filesystem
# over disk1 and detach it during streaming. No real device is involved.
subprocess.run(['mount','-t','tmpfs','-o','size=1120m','synthetic',str(root/'disk1')],check=True)
tokens['disk1']='d'*32
(root/'disk1/.mini-nas-volume').write_text(tokens['disk1'])
lease()
hot,cold,view,row=setup('Detached')
write_exact(hot/'usb',data)
dropped=[]
def remove_target(_):
    if not dropped:
        subprocess.run(['umount','-l',str(root/'disk1')],check=True)
        dropped.append(1)
try:transfer(row,bindings,settle=0,pace=remove_target)
except (OSError,RuntimeError):pass
else:raise AssertionError('unexpected successful detach')
assert dropped and (hot/'usb').read_bytes()==data and not cold.exists()
print('live target detach, no fallback write, source intact PASS')
print('FAULT SUITE PASS')
