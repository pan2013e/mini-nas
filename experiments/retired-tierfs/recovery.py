"""Offline, evidence-based rollback of a linked but uncommitted publication.

Never choose between different data. The temporary alias remains private;
single-link items, unexpected metadata, and unproven conflicts require review.
"""
from contextlib import ExitStack
import os
import re
import stat

from mover import DIRECTORY, READ, opened, snapshot, digest, require


def _attrs(fd):
    return {k:os.getxattr(fd,k) for k in os.listxattr(fd)}


def reconcile(base,row,guard):
    require(row['mode']=='stage' and row['target'] in ('disk1','disk2'), 'invalid placement')
    name=row['name']
    require(name not in ('','.','..') and '/' not in name, 'invalid directory')
    guard()
    result=dict(rolled_back=0,unlinked_alias=0)
    with opened(base/'cache') as cache, opened(base/row['target']) as disk:
        links={}
        for item in os.listdir(disk):
            if not re.fullmatch(r'\.mini-transfer-[a-f0-9]{32}',item):
                continue
            info=os.stat(item,dir_fd=disk,follow_symlinks=False)
            if info.st_nlink==2 and stat.S_ISREG(info.st_mode):
                links[(info.st_dev,info.st_ino)]=item
        if not links:
            return result
        def walk(src,dst,depth):
            require(depth<65,'depth limit')
            for entry in os.listdir(dst):
                if not links:
                    return
                b=os.stat(entry,dir_fd=dst,follow_symlinks=False)
                try:
                    a=os.stat(entry,dir_fd=src,follow_symlinks=False) if src is not None else None
                except FileNotFoundError:
                    a=None
                if stat.S_ISDIR(b.st_mode):
                    require(b.st_dev==os.fstat(disk).st_dev and (not a or
                            (stat.S_ISDIR(a.st_mode) and a.st_dev==os.fstat(cache).st_dev)),
                            'directory conflict')
                    with ExitStack() as stack:
                        sub=stack.enter_context(opened(entry,DIRECTORY,src)) if a else None
                        walk(sub,stack.enter_context(opened(entry,DIRECTORY,dst)),depth+1)
                    continue
                key=(b.st_dev,b.st_ino)
                marker=links.get(key)
                if not marker or b.st_nlink!=2:
                    continue
                with ExitStack() as stack:
                    copy=stack.enter_context(opened(entry,READ,dst))
                    require(snapshot(os.fstat(copy))==snapshot(b),'copy changed')
                    if a:
                        require(stat.S_ISREG(a.st_mode) and a.st_nlink==1,'source conflict')
                        original=stack.enter_context(opened(entry,READ,src))
                        require((a.st_mode,a.st_uid,a.st_gid,a.st_size,a.st_mtime_ns)==
                                (b.st_mode,b.st_uid,b.st_gid,b.st_size,b.st_mtime_ns) and
                                _attrs(original)==_attrs(copy) and digest(original)==digest(copy),
                                'ambiguous copies; manual review required')
                        require(snapshot(os.fstat(original))==snapshot(a) and
                                snapshot(os.stat(entry,dir_fd=src,follow_symlinks=False))==snapshot(a),
                                'source changed')
                    guard()
                    for folder,leaf in ((disk,marker),(dst,entry)):
                        require(snapshot(os.stat(leaf,dir_fd=folder,follow_symlinks=False))==snapshot(b),
                                'publication changed')
                    os.fsync(copy)
                    if a:
                        # Roll back the extra visible alias. Both the original
                        # and a verified private copy remain on their own disks.
                        os.fsync(disk)
                        os.unlink(entry,dir_fd=dst)
                        os.fsync(dst)
                        result['rolled_back']+=1
                    else:
                        # The cold path is now the only visible instance.
                        os.fsync(dst)
                        os.unlink(marker,dir_fd=disk)
                        os.fsync(disk)
                        result['unlinked_alias']+=1
                    del links[key]
        with opened(name,DIRECTORY,cache) as src, opened(name,DIRECTORY,disk) as dst:
            walk(src,dst,0)
    return result
