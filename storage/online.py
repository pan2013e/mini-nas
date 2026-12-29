"""Run inside the approved files container. Only the guarded union view may write."""
from contextlib import contextmanager
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
import fcntl
import hashlib
import json
import os
import stat
import sys
import time
from maintenance import ROOT, STATE, POLICY, guard
from mover import temporary_upload, DIRECTORY, READ, opened, metadata, move_file, require, companion_exists


class Busy(Exception):
    pass


class Pace:
    def __init__(self, mib):
        require(type(mib) is int and 1 <= mib <= 1024, 'invalid I/O budget')
        self.rate = mib * 1048576
        self.deadline = 0

    def __call__(self, length):
        now = time.monotonic()
        self.deadline = max(self.deadline, now-.04) + length/self.rate
        if self.deadline > now:
            time.sleep(self.deadline-now)


class View:
    def __init__(self, name):
        key = hashlib.sha256(name.encode()).hexdigest()
        self.mount = '/run/samba/union-'+key
        self.path = '/run/samba/gate-'+key
        require(' '+self.mount+' fuse.unionfs ' in Path('/proc/mounts').read_text(), 'no guarded mount')
        raw=Path(self.path).read_bytes()
        require(0<len(raw)<32, 'interrupted publication')
        self.pid = int(raw)
        self.proc = Path('/proc')/str(self.pid)
        self.start = (self.proc/'stat').read_text().split()[21]
        self.gate = os.lstat(self.path)
        require(self.gate.st_uid == 0 and stat.S_ISREG(self.gate.st_mode), 'invalid gate')

    @contextmanager
    def lock(self, inode=None):
        with opened(self.path,os.O_RDWR|os.O_NOFOLLOW) as fd:
            require(os.path.samestat(os.fstat(fd),self.gate), 'gate replaced')
            try:
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:
                raise Busy()
            require((self.proc/'stat').read_text().split()[21]==self.start and
                    (self.proc/'comm').read_text().strip()=='unionfs', 'view process changed')
            if inode is not None:
                # The unionfs daemon holds a real lower descriptor from open
                # until release. New opens and renames cannot enter the gate.
                fuse = False
                for handle in (self.proc/'fd').iterdir():
                    try:
                        if os.readlink(handle)=='/dev/fuse':
                            fuse=True
                        elif os.path.samestat(handle.stat(),inode):
                            raise Busy()
                    except FileNotFoundError:
                        # The handle closed while enumerating. No new open
                        # can race publication because we hold the gate.
                        continue
                require(fuse, 'cannot confirm live view')
            length=os.fstat(fd).st_size
            require(0<length<32, 'interrupted publication')
            def latch(pending):
                os.ftruncate(fd,64 if pending else length)
            yield latch


def same_path(base,parts,expected):
    # Pin every ancestor, including the immediate parent, across a long copy.
    if len(parts)==1:
        return os.path.samestat(os.stat(parts[0],dir_fd=base,follow_symlinks=False),
                                os.fstat(expected))
    current=os.dup(base)
    try:
        for part in parts:
            nxt=os.open(part,DIRECTORY,dir_fd=current)
            os.close(current)
            current=nxt
        return os.path.samestat(os.fstat(current),os.fstat(expected))
    finally:
        os.close(current)


def tier_transfer(row, bindings, counts, settle):
    import errno
    import socket
    import struct
    key = hashlib.sha256(row['name'].encode()).hexdigest()
    mount = '/run/samba/tier-' + key
    require(' '+mount+' fuse.tierfs ' in Path('/proc/mounts').read_text(), 'TierFS offline')
    endpoint = str(STATE / ('tierfs-' + key) / 'move.sock')
    skipped = {errno.EBUSY:'busy', errno.EAGAIN:'changed', errno.ENOENT:'changed',
               errno.EEXIST:'conflict', errno.EMLINK:'unpaired', errno.EPERM:'unsafe',
               errno.EINPROGRESS:'interrupted', errno.ENODATA:'incomplete', errno.EOPNOTSUPP:'metadata', errno.E2BIG:'metadata',
               errno.ERANGE:'unsafe', errno.EACCES:'unsafe'}
    last = time.monotonic()

    def walk(fd, prefix, depth):
        nonlocal last
        require(depth <= 64, 'depth limit')
        # Snapshot names before issuing moves, which mutate the directory.
        snapshot=os.listdir(fd)
        names=set(snapshot)
        for name in snapshot:
            # The owner request moves both files. Never queue ._ individually,
            # even if the underlying listing returned the companion first.
            if name.startswith('._'):
                owner=name[2:]
                if owner not in names:
                    counts['unpaired']+=1
                elif owner not in ('.','..'):
                    try:
                        if stat.S_ISDIR(os.stat(owner,dir_fd=fd,follow_symlinks=False).st_mode):
                            counts['directorySidecars']+=1
                    except FileNotFoundError:pass
                continue
            if time.monotonic() - last > .25:
                guard(bindings)
                last = time.monotonic()
            path = prefix + b'/' + os.fsencode(name)
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                counts['changed'] += 1
                continue
            if stat.S_ISDIR(info.st_mode):
                try:
                    sub = os.open(name, DIRECTORY, dir_fd=fd)
                except (FileNotFoundError, NotADirectoryError):
                    counts['changed'] += 1
                    continue
                try:
                    require(os.path.samestat(info,os.fstat(sub)) and
                            info.st_dev == os.fstat(fd).st_dev, 'nested or changed directory')
                    walk(sub, path, depth+1)
                finally:
                    os.close(sub)
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or len(path) >= 4096:
                counts['unsafe'] += 1
                continue
            if (os.path.lexists(STATE/('tierfs-'+key)/('incomplete-0-'+str(info.st_ino))) or
                os.path.lexists(STATE/('tierfs-'+key)/('incomplete-'+str(info.st_ino)))):
                counts['incomplete'] += 1
                continue
            if temporary_upload(name,info,time.time()):
                counts['temporary'] += 1
                continue
            if settle and time.time() - max(info.st_mtime,info.st_ctime) < settle:
                counts['recent'] += 1
                continue
            side=None
            if '._'+name in names:
                try:side=os.stat('._'+name,dir_fd=fd,follow_symlinks=False)
                except FileNotFoundError:
                    counts['changed']+=1
                    continue
                if not stat.S_ISREG(side.st_mode) or side.st_nlink!=1:
                    counts['unsafe']+=1
                    continue
                if settle and time.time()-max(side.st_ctime,side.st_mtime)<settle:
                    counts['recent']+=1
                    continue
            size=info.st_size+(side.st_size if side else 0)
            # Only the owning daemon can check handles and commit a move.
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as sock:
                sock.settimeout(10)
                sock.connect(endpoint)
                sock.settimeout(120+4*size/max(1,bindings.get("moveMiB",64)*1048576))
                require(sock.send(path) == len(path), 'short request')
                reply=sock.recv(5)
                require(len(reply)==4,'incomplete transfer result')
                rc, = struct.unpack('=i',reply)
            if rc == 0:
                counts['moved'] += 1
                counts['bytes'] += size
                if side:counts['pairs']+=1
            elif -rc in skipped:
                counts[skipped[-rc]] += 1
            else:
                raise OSError(-rc, 'TierFS publication stopped')
    with opened(ROOT/'cache') as cache, opened(row['name'], DIRECTORY, cache) as directory:
        walk(directory, b'', 0)
    guard(bindings)
    return counts


def transfer(row, bindings, *, settle=600, pace=None):
    require(row['mode']=='stage' and (row['exportSMB'] is True or row.get('dockerAccess')) and
            row['target'] in ('disk1','disk2'), 'not a managed SMB share')
    name=row['name']
    require(name and '/' not in name and name not in ('.','..'), 'bad root')
    counts=dict(moved=0,busy=0,recent=0,conflict=0,changed=0,unsafe=0,bytes=0)
    guard(bindings)
    if bindings.get('stageDriver')=='tierfs':
        counts.update(pairs=0,unpaired=0,metadata=0,directorySidecars=0,incomplete=0,interrupted=0,temporary=0)
        return tier_transfer(row, bindings, counts, settle)
    require(bindings.get('stageDriver','unionfs')=='unionfs','unknown storage driver')
    view=View(name)
    def check():
        guard(bindings)

    with opened(ROOT/'cache') as cache, opened(ROOT/row['target']) as disk:
        def walk(src,dst,parts):
            require(len(parts)<=64, 'depth limit')
            require(os.fstat(src).st_dev==os.fstat(cache).st_dev and
                    os.fstat(dst).st_dev==os.fstat(disk).st_dev, 'nested mount')

            @contextmanager
            def transaction(inode=None):
                with view.lock(inode) as latch:
                    if not same_path(cache,parts,src) or not same_path(disk,parts,dst):
                        raise Busy()
                    yield latch

            # Preserve the full proof at the copy and both commit boundaries.
            # Recent files need only a periodic read-only scan check.
            last=time.monotonic()
            for item in os.listdir(src):
                try:
                    if time.monotonic()-last>.25:
                        check()
                        last=time.monotonic()
                    info=os.stat(item,dir_fd=src,follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode):
                        with opened(item,DIRECTORY,src) as child:
                            with transaction():
                                check()
                                if not os.path.samestat(os.fstat(child),os.stat(item,dir_fd=src,follow_symlinks=False)):
                                    raise Busy()
                                if info.st_mode & 0o7000:
                                    counts['unsafe']+=1
                                    continue
                                # Only ordinary SMB directories. Never silently
                                # weaken an existing directory's permissions.
                                try:
                                    os.mkdir(item,0o700,dir_fd=dst)
                                except FileExistsError:
                                    pass
                                else:
                                    with opened(item,DIRECTORY,dst) as new:
                                        os.fchown(new,info.st_uid,info.st_gid)
                                        os.fchmod(new,stat.S_IMODE(info.st_mode))
                                        metadata(child,new)
                                        os.fsync(new)
                                    os.fsync(dst)
                            with opened(item,DIRECTORY,dst) as dest:
                                meta=os.fstat(dest)
                                if (info.st_uid,info.st_gid,info.st_mode)!=(meta.st_uid,meta.st_gid,meta.st_mode) or any(
                                    k not in os.listxattr(dest) or os.getxattr(child,k)!=os.getxattr(dest,k)
                                    for k in os.listxattr(child)):
                                    counts['unsafe']+=1
                                    continue
                                walk(child,dest,parts+[item])
                    elif not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_mode & 0o7000:
                        counts['unsafe']+=1
                    elif item.startswith('._') or companion_exists(src,dst,item):
                        counts['unsafe']+=1
                    elif os.path.lexists(STATE/('incomplete-'+str(info.st_ino))):
                        counts['unsafe']+=1
                    elif settle and time.time()-max(info.st_mtime,info.st_ctime) < settle:
                        counts['recent']+=1
                    else:
                        try:
                            os.stat(item,dir_fd=dst,follow_symlinks=False)
                        except FileNotFoundError:
                            pass
                        else:
                            counts['conflict']+=1
                            continue
                        result=move_file(src,dst,item,check,settle,2**30,transaction=transaction,
                                         scratch=disk,pace=pace)
                        counts[result]+=1
                        if result=='moved':
                            counts['bytes']+=info.st_size
                except (Busy,BlockingIOError):
                    counts['busy']+=1
                except FileExistsError:
                    counts['conflict']+=1
                except (FileNotFoundError,NotADirectoryError):
                    check()
                    counts['changed']+=1
                except RuntimeError as e:
                    if str(e)=='source changed':
                        counts['changed']+=1
                    elif str(e)=='incomplete cache write' or str(e).startswith('unsupported metadata:'):
                        counts['unsafe']+=1
                    else:
                        raise
        with opened(name,DIRECTORY,cache) as src, opened(name,DIRECTORY,disk) as dst:
            walk(src,dst,[name])
    guard(bindings)
    return counts


def run(now=False):
    os.umask(0o077)
    plan=json.loads((POLICY/'shares.json').read_text())
    config=json.loads((POLICY/'bindings.json').read_text())
    require(config['approvedRevision']==plan['revision'],'unapproved plan')
    selected=os.getenv('NAS_VIEW')
    if selected:
        from provider import policy
        only,config,_,_,_=policy()
        plan=dict(plan,shares=[only])
    guard(config)
    pace=Pace(config.get('moveMiB',64))
    results={}
    settle=config.get("settleSeconds",600)
    require(type(settle) is int and 1<=settle<=86400,"invalid idle time")
    quarantine=Path('/run/samba/quarantine.json')
    excluded=set(json.loads(quarantine.read_text())) if quarantine.exists() else set()
    # An intentionally inactive export has no view. Never turn the loss
    # of a previously published FUSE mount into a silent skip.
    published=None
    if os.environ.get('STORAGE_PROFILE')=='approved':
        names=json.loads(Path('/run/samba/published.json').read_text())
        require(isinstance(names,list) and names and all(isinstance(n,str) for n in names),
                'missing published shares')
        published=set(names)
    with (STATE/'online.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        local=datetime.now(ZoneInfo(config['timeZone']))
        today=local.date().isoformat()
        ledger=STATE/'online-day.json'
        record=json.loads(ledger.read_text()) if ledger.exists() else {}
        if record.get('day')!=today or record.get('plan')!=config['planHash']:
            record=dict(day=today,plan=config['planHash'],completed=[])
        for row in plan['shares']:
            if row['mode']!='stage' or (not selected and
                    (row.get('dockerAccess') or not row['exportSMB'])):
                continue
            if not now and (local.hour<row['hour'] or
                (local.hour>row['hour'] and row['name'] in record['completed'])):
                continue
            if row['name'] in excluded:
                results[row['name']]=dict(unsafe=1,quarantined=True)
                continue
            if published is not None and row['name'] not in published:
                results[row['name']]=dict(unpublished=1)
                continue
            results[row['name']]=transfer(row,config,settle=settle,pace=pace)
            if not now and row['name'] not in record['completed']:
                record['completed'].append(row['name'])
                tmp=STATE/'online-day.tmp'
                tmp.write_text(json.dumps(record))
                os.replace(tmp,ledger)
    return results


if __name__=='__main__':
    require(sys.argv[1:] in (['now'],['tick']),'unknown action')
    print(json.dumps(run(sys.argv[1]=='now'),ensure_ascii=False))
