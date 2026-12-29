"""Shared copy and publish path for quiesced and guarded SMB staging.

Run inside the isolated Linux storage container. Use directory-relative FDs,
never overwrite an existing file, and prefer a duplicate to losing a source.
"""
from contextlib import contextmanager, nullcontext
from datetime import datetime
import fcntl
import hashlib
from pathlib import Path
import os
import re
import secrets
import stat
import time
from zoneinfo import ZoneInfo

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
CHUNK = 1024 * 1024


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def temporary_upload(name, info, now):
    # A suffix is a reason to wait, never evidence of a short write.
    return (name.lower().endswith(('.part', '.partial', '.crdownload', '.download', '.tmp'))
            and now - max(info.st_mtime, info.st_ctime) < 86400)


def upload_hold(state, ino, now):
    try:
        item = (state / ('interrupted-0-' + str(ino))).lstat()
    except FileNotFoundError:
        return False
    require(stat.S_ISREG(item.st_mode) and item.st_nlink == 1, 'invalid upload notice')
    return now - item.st_mtime < 86400


def due(row, zone, last_success, now=None):
    if row['mode'] != 'stage':
        return False
    hour = row['hour']
    require(type(hour) is int and 0 <= hour <= 23, 'invalid hour')
    local = datetime.fromtimestamp(time.time() if now is None else now, ZoneInfo(zone))
    return local.hour >= hour and local.date().isoformat() != last_success


@contextmanager
def opened(path, flags=DIRECTORY, parent=None):
    fd = os.open(path, flags, 0o600, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def mounted(fd, token):
    require(re.fullmatch('[0-9a-f]{32}', token), 'invalid volume identity')
    with opened('.mini-nas-volume', READ, fd) as code:
        s = os.fstat(code)
        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_size <= 64 and
                os.read(code, 65).strip() == token.encode(), 'volume identity changed')


def snapshot(s):
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_nlink


def digest(fd, target=None, pace=None, limit=None):
    h = hashlib.sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        data = os.read(fd, CHUNK if limit is None else min(CHUNK,limit))
        if limit is not None: limit -= len(data)
        if not data:
            return h.digest()
        h.update(data)
        if pace:
            pace(len(data))
        if target is not None:
            buf = memoryview(data)
            while buf:
                n = os.write(target, buf)
                require(n > 0, 'short write')
                buf = buf[n:]


def metadata(src, dst):
    if not hasattr(os, "listxattr"):
        raise RuntimeError("Linux extended attribute support required")
    for key in os.listxattr(src):
        data = os.getxattr(src, key)
        if key in os.listxattr(dst) and os.getxattr(dst, key) == data:
            continue
        # Never discard security metadata. Only copy ordinary SMB streams and
        # Finder metadata, otherwise retain the source for manual review.
        require(key.startswith('user.') or key in ('com.apple.FinderInfo',
                'com.apple.ResourceFork', 'com.apple.metadata:_kMDItemUserTags',
                'com.apple.quarantine'), 'unsupported metadata: ' + key)
        os.setxattr(dst, key, data)
        require(os.getxattr(dst, key) == data, 'attribute verification failed')


def companion_exists(src,dst,name):
    for fd in (src,dst):
        try:os.stat('._'+name,dir_fd=fd,follow_symlinks=False)
        except FileNotFoundError:continue
        except OSError as e:
            import errno
            if e.errno==errno.ENAMETOOLONG:continue
            raise
        return True
    return False


def move_file(src, dst, name, guard, settle, reserve, *, transaction=None, scratch=None, pace=None):
    # For live SMB, never create a temporary file in a visible branch.
    require(transaction is None or scratch is not None, 'private scratch required')
    scratch = dst if scratch is None else scratch
    original = os.stat(name, dir_fd=src, follow_symlinks=False)
    require(stat.S_ISREG(original.st_mode) and original.st_nlink == 1, 'unsafe source')
    require(not original.st_mode & 0o7000, 'unsupported file mode')
    failed='/work/incomplete-'+str(original.st_ino)
    require(not os.path.lexists(failed), 'incomplete cache write')
    if settle and time.time() - max(original.st_mtime,original.st_ctime) < settle:
        return 'recent'
    with opened(name, READ, src) as source:
        fcntl.flock(source, fcntl.LOCK_EX | fcntl.LOCK_NB)
        def stable(full=True):
            if full:
                guard()
                require(not os.path.lexists(failed), 'incomplete cache write')
            require(not name.startswith('._') and not companion_exists(src,dst,name),'source changed')
            require(snapshot(original) == snapshot(os.fstat(source)) ==
                    snapshot(os.stat(name, dir_fd=src, follow_symlinks=False)), 'source changed')
        if not transaction: stable()
        if transaction:
            with transaction(original):
                stable()
        free = os.fstatvfs(dst)
        require(free.f_frsize * free.f_bavail >= reserve + original.st_size, 'low space')
        tmp = '.mini-transfer-' + secrets.token_hex(16)
        keep=False
        with opened(tmp, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, scratch) as out:
            try:
                expected = digest(source,out,pace,original.st_size) if transaction else digest(source,out)
                # A writer may have grown/truncated the source while we copied.
                # Separate this ordinary retry from actual target corruption.
                stable(full=not transaction)
                dest_info = os.fstat(out)
                if (dest_info.st_uid, dest_info.st_gid) != (original.st_uid, original.st_gid):
                    os.fchown(out, original.st_uid, original.st_gid)
                os.fchmod(out, stat.S_IMODE(original.st_mode))
                metadata(source, out)
                os.utime(out, ns=(original.st_atime_ns, original.st_mtime_ns))
                os.fsync(out)
                require(os.fstat(out).st_size == original.st_size and (digest(out, pace=pace) if pace else digest(out)) == expected,
                        'copy verification failed')
                with (transaction(original) if transaction else nullcontext()) as latch:
                    stable()
                    require(os.path.samestat(os.fstat(out),os.stat(tmp,dir_fd=scratch,follow_symlinks=False)),
                            'temporary changed')
                    os.fsync(scratch)
                    if latch:
                        latch(True)
                    try:
                        os.link(tmp,name,src_dir_fd=scratch,dst_dir_fd=dst,follow_symlinks=False)
                    except OSError:
                        if latch and os.fstat(out).st_nlink==1:
                            latch(False)
                        raise
                    # Keep the hidden alias on a post-link error. Only that
                    # exact inode may be reconciled during explicit recovery.
                    keep=True
                    os.fsync(dst)
                    stable()
                    require(os.path.samestat(os.fstat(out),os.stat(name,dir_fd=dst,follow_symlinks=False)),
                            'destination changed')
                    os.unlink(name,dir_fd=src)
                    os.fsync(src)
                    if latch:
                        latch(False)
                    keep=False
            finally:
                if not keep:
                    os.unlink(tmp,dir_fd=scratch)
                    os.fsync(scratch)
    return 'moved'


def move_offline(base, row, bindings, *, quiesced=False, settle=600, reserve=2**30, heartbeat=None, pair=None):
    require(quiesced and row['mode']=='stage' and row['target'] in ('disk1','disk2'),
            'exclusive maintenance window required')
    name = row['name']
    require(isinstance(name,str) and re.fullmatch(r'[^\W_][\w -]{0,47}', name) and
            len(name.encode()) <= 80, 'invalid name')
    token = bindings['cache']
    target = bindings[row['target']]
    require(token != target, 'duplicate identity')
    state = Path('/work')/('tierfs-'+hashlib.sha256(name.encode()).hexdigest())
    counts = dict(moved=0,recent=0)
    with opened(base) as root, opened('cache',DIRECTORY,root) as cache, opened(row['target'],DIRECTORY,root) as disk:
        def guard():
            if heartbeat:
                heartbeat()
            for label, fd, key in [('cache',cache,token),(row['target'],disk,target)]:
                require(os.path.samestat(os.fstat(fd),os.stat(label,dir_fd=root,follow_symlinks=False)),
                        'mount replaced')
                mounted(fd,key)
        guard()
        def walk(src, dst, depth,parts):
            require(depth <= 64, 'depth limit')
            require(os.fstat(src).st_dev==os.fstat(cache).st_dev and
                    os.fstat(dst).st_dev==os.fstat(disk).st_dev, 'nested mount')
            require(not os.path.samestat(os.fstat(src),os.fstat(dst)), 'same directory')
            names=set(os.listdir(src))
            for item in sorted(names):
                if item.startswith('._'):
                    if item[2:] not in names:counts['unpaired']=counts.get('unpaired',0)+1
                    continue
                guard()
                info = os.stat(item,dir_fd=src,follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    require(not info.st_mode & 0o7000, 'unsupported directory mode')
                    with opened(item,DIRECTORY,src) as child:
                        try:
                            os.mkdir(item,0o700,dir_fd=dst)
                        except FileExistsError:
                            created = False
                        else:
                            created = True
                        with opened(item,DIRECTORY,dst) as dest:
                            if created:
                                os.fchown(dest,info.st_uid,info.st_gid)
                                os.fchmod(dest,stat.S_IMODE(info.st_mode))
                                metadata(child, dest)
                                os.fsync(dest)
                                os.fsync(dst)
                            if not created:
                                require(all(k in os.listxattr(dest) and os.getxattr(child,k)==os.getxattr(dest,k) for k in os.listxattr(child)), 'directory metadata differs')
                            meta=os.fstat(dest)
                            require((info.st_uid,info.st_gid,info.st_mode)==
                                    (meta.st_uid,meta.st_gid,meta.st_mode),'directory permissions differ')
                            walk(child,dest,depth+1,parts+[item])
                else:
                    if any(os.path.lexists(p) for p in (
                        state/('incomplete-0-'+str(info.st_ino)),
                        state/('incomplete-'+str(info.st_ino)),
                        state.parent/('incomplete-'+str(info.st_ino)))):
                        counts['unsafe'] = counts.get('unsafe',0)+1
                        continue
                    if upload_hold(state,info.st_ino,time.time()):
                        counts['interrupted']=counts.get('interrupted',0)+1
                        continue
                    if temporary_upload(item,info,time.time()):
                        counts['temporary']=counts.get('temporary',0)+1
                        continue
                    if companion_exists(src,dst,item):
                        result=pair(row,'/'+'/'.join(parts+[item]),settle) if pair else 'unpaired'
                        counts[result]=counts.get(result,0)+1
                        if result=='moved':counts['pairs']=counts.get('pairs',0)+1
                        continue
                    result = move_file(src,dst,item,guard,settle,reserve,scratch=disk)
                    counts[result]+=1
        with opened(name,DIRECTORY,cache) as src, opened(name,DIRECTORY,disk) as dst:
            fcntl.flock(src,fcntl.LOCK_EX|fcntl.LOCK_NB)
            walk(src,dst,0,[])
    return counts


def cycle(base, plan, bindings, state_path, *, quiesced=False, now=None, heartbeat=None, manual=False, pair=None):
    """One offline schedule tick. Never run while the source is exported."""
    import json
    from pathlib import Path
    state_path = Path(state_path)
    require(quiesced and type(plan['revision']) is int and
            plan['revision'] == bindings['approvedRevision'], 'unapproved policy')
    zone = bindings['timeZone']
    now = time.time() if now is None else now
    today = datetime.fromtimestamp(now, ZoneInfo(zone)).date().isoformat()
    results = {}
    with opened(state_path.parent) as parent:
        with opened('.mover-lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, parent) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = json.loads(state_path.read_text()) if state_path.exists() else {}
            for row in plan['shares']:
                if row['mode'] != 'stage':
                    continue
                require(row.get('exportSMB') is False, 'stage export not enabled')
                key = json.dumps([plan['revision'], row['target'], row['name']])
                if not manual and not due(row, zone, state.get(key), now):
                    continue
                results[row['name']] = move_offline(base, row, bindings["volumes"], quiesced=True, heartbeat=heartbeat,pair=pair)
                state[key] = today
                tmp = state_path.parent / ('.mover-state-' + secrets.token_hex(16))
                with tmp.open('x') as f:
                    json.dump(state, f)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, state_path)
                os.fsync(parent)
    return results
