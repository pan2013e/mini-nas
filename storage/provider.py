"""One independent owner for a Docker-enabled directory. No Docker socket."""
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import subprocess as sp
import sys
import threading
import time

from maintenance import POLICY, STATE, ROOT, check_state, state_binding, guard
from mover import require, opened
from view_guard import mounts, verify

KEY = os.environ['NAS_VIEW']
require(re.fullmatch('[a-f0-9]{64}',KEY),'unexpected view id')
LIVE = '/run/samba/tier-'+KEY
VIEW = '/publish/view'
OWNER = STATE/('published-'+KEY)
STATUS = Path('/report/status.json')
stop = threading.Event()


def read(file):
    return json.loads(Path(file).read_text())


def write(file, data, durable=False):
    tmp=file.with_suffix('.next')
    with tmp.open('w') as f:
        json.dump(data,f)
        f.flush()
        if durable:os.fsync(f.fileno())
    tmp.replace(file)
    if durable:
        with opened(file.parent) as d:os.fsync(d)


def policy():
    # Local-only additions may be midway through an atomic revision change.
    for _ in range(3):
        try:
            guard_hash=read('/guard/check.json')['planHash']
            transaction=POLICY/'local-add.json'
            if transaction.exists():
                versions=read(transaction)['versions']
                pair=next(v for v in versions if v['b']['planHash']==guard_hash)
                b,plan=pair['b'],pair['plan']
            else:
                b,plan=read(POLICY/'bindings.json'),read(POLICY/'shares.json')
            if b['planHash']==guard_hash and plan['revision']==b['approvedRevision']:
                break
        except (FileNotFoundError,StopIteration):
            pass
        time.sleep(.03)
    else:raise RuntimeError('no matching approval')
    require(b['stageDriver']=='tierfs','TierFS required')
    row=next(r for r in plan['shares'] if hashlib.sha256(r['name'].encode()).hexdigest()==KEY)
    access=row.get('dockerAccess')
    require(access in ('apps','ro','rw') and not (row['exportSMB'] and access=='apps'),
            'not approved for Docker')
    state,token,slots=state_binding(row,b)
    require(token==os.environ['NAS_BINDING'] and access==os.environ['NAS_ACCESS'],'approval changed')
    # An unrelated disk must not renew or revoke this view's lease.
    b=dict(b,volumes={s:b['volumes'][s] for s in slots})
    guard(b)
    return row,b,state,token,slots


def detach(token,stale=False):
    refs=mounts(VIEW)
    if not refs:return
    require(len(refs)==1,'ambiguous publication')
    dev,root,_,kind=refs[0]
    require(root=='/' and kind==['fuse.tierfs','TierFS'] and read(OWNER)==[token,dev],
            'unknown publication')
    if stale:
        try:os.statvfs(VIEW)
        except OSError as e:
            if e.errno!=errno.ENOTCONN:raise
        else:raise RuntimeError('publication still live')
    sp.run(['umount','-l',VIEW],check=True,timeout=3)
    require(not mounts(VIEW),'mount still present')


def grant(project,slot,uid,epoch,action):
    # Paths come from the broker's validated project and slot, never a host path.
    require(re.fullmatch('[a-z][a-z0-9-]{0,62}',project) and
            re.fullmatch('[a-z][a-z0-9-]{0,30}',slot) and re.fullmatch('[0-9a-f]{24}',uid)
            and action in ('create','existing'),'invalid claim')
    row,b,state,token,slots=policy()
    status=read(STATUS)
    require(status['ready'] and status['epoch']==epoch,'view changed')
    verify(VIEW,status['device'],'rw')
    if row['dockerAccess']!='apps':return
    claims=STATE/('claims-'+KEY)
    claims.mkdir(mode=0o700,exist_ok=True)
    with opened(claims) as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        with opened(VIEW) as view:
            parent=view
            try:
                for i,name in enumerate((project,slot)):
                    pin=claims/hashlib.sha256(json.dumps([project,slot][:i+1]).encode()).hexdigest()
                    if not pin.exists():
                        require(action=='create','missing application claim')
                        os.mkdir(name,0o770,dir_fd=parent)
                        with opened(name,parent=parent) as fd:
                            os.fchmod(fd,0o770)
                            os.fsync(fd)
                        os.fsync(parent)
                        write(pin,[uid,token],True)
                    require(read(pin)==[uid,token],'folder belongs to another application')
                    fd=os.open(name,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
                    if parent!=view:os.close(parent)
                    parent=fd
                    require(os.fstat(fd).st_dev==os.fstat(view).st_dev,'unexpected submount')
            finally:
                if parent!=view:os.close(parent)


def serve():
    row,b,state,token,slots=policy()
    write(STATUS,{'ready':False})
    # Coexist with smbd and other single-owner views. Offline maintenance
    # continues to require an exclusive lock on this same inode.
    lock=(STATE/'write.lock').open('a')
    fcntl.flock(lock,fcntl.LOCK_SH|fcntl.LOCK_NB)
    lease=Path('/run/samba/lease')
    lease.touch()
    check_state({'shares':[row]},b)
    detach(token,True)
    require(not any(Path(VIEW).iterdir()),'nonempty mount placeholder')
    roots=[str(ROOT/s/row['name']) for s in slots]
    env=dict(PATH='/usr/bin:/bin',TIER_REQUIRE_BINDING='1',TIER_PASSTHROUGH='read',
             TIER_CACHE_ID=b['volumes'][slots[0]],TIER_TELEMETRY='1' if b.get('tierTelemetry') else '0')
    if row['exportSMB']:env['TIER_SMB_CASE']='1'
    if len(slots)==1:
        env['TIER_SINGLE']='1'
        Path('/run/samba/empty').mkdir(mode=0o700)
        roots.append('/run/samba/empty')
    else:env['TIER_DATA_ID']=b['volumes'][slots[1]]
    if os.environ.get('TIER_NAME_HINTS')=='1':env['TIER_NAME_HINTS']='1'
    cmd=['tierfs',*roots,str(state),LIVE,token,str(row['minFreeGiB']*1024),
         str(b['settleSeconds']),'0',str(b['moveMiB']),'100']
    Path(LIVE).mkdir(mode=0o700)
    sp.run(cmd,env=dict(env,TIER_RECOVER_ONLY='1'),check=True,timeout=180)
    sp.run(['python3','-B','/storage/tiercheck.py',*roots,'--state',str(state)],check=True,timeout=180)
    policy()
    proc=sp.Popen(cmd,env=dict(env,TIER_HOST_LEASE=str(lease)))
    published=False
    try:
        for _ in range(200):
            require(not stop.is_set() and proc.poll() is None,'mount failed')
            if mounts(LIVE):break
            time.sleep(.04)
        dev=mounts(LIVE)[0][0]
        verify(LIVE,dev,'rw')
        write(OWNER,[token,dev],True)
        # The immutable entrypoint is outside the writable application view.
        shutil.copyfile('/usr/bin/nas-entry','/publish/entry.next')
        os.chmod('/publish/entry.next',0o555)
        os.replace('/publish/entry.next','/publish/entry')
        require(not mounts(VIEW),'unexpected mount')
        sp.run(['mount','--bind',LIVE,VIEW],check=True,timeout=3)
        published=True
        verify(VIEW,dev,'rw')
        write(STATUS,dict(ready=True,device=dev,epoch=secrets.token_hex(12),name=row['name'],
                          key=KEY,access=row['dockerAccess'],mode=row['mode'],binding=token))
        progress=[time.monotonic()]
        def watchdog():
            while not stop.wait(1):
                if time.monotonic()-progress[0]>12:
                    os._exit(74)
        threading.Thread(target=watchdog,daemon=True).start()
        while not stop.wait(1):
            require(proc.poll() is None,'TierFS exited')
            current,_,_,_,_=policy()
            require(row==current,'placement changed')
            verify(VIEW,dev,'rw')
            lease.touch()
            os.utime(STATUS,None)
            progress[0]=time.monotonic()
    finally:
        try:
            write(STATUS,{'ready':False})
            if published:detach(token)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:proc.wait(timeout=3)
                except sp.TimeoutExpired:proc.kill();proc.wait()


if __name__=='__main__':
    if sys.argv[1:]==['health']:
        s=read(STATUS)
        require(s['ready'] and -2<=time.time()-STATUS.stat().st_mtime<=6,'not ready')
        verify(VIEW,s['device'],'rw')
    elif sys.argv[1:2]==['grant']:
        grant(*sys.argv[2:])
    else:
        for sig in (signal.SIGINT,signal.SIGTERM):signal.signal(sig,lambda *_:stop.set())
        serve()
