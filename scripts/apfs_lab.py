"""Test-only APFS roots. Never mount a real volume wholesale in an SMB test."""
from contextlib import contextmanager
import os
from pathlib import Path
import secrets
import shutil
import uuid
from drive_state import inspect


@contextmanager
def scratch(slot,path,expected_uuid,occupied):
    root=Path(path)
    identity=dict(mount=str(root),uuid=str(uuid.UUID(expected_uuid)))
    def valid():
        entry=inspect(slot,identity)
        if entry['free'] < 8*1024**3 or root.stat().st_dev in occupied:
            raise RuntimeError('test drive space or isolation check failed')
        return root.stat().st_dev
    dev=valid()
    parent=os.open(root,os.O_DIRECTORY|os.O_NOFOLLOW)
    name='.disposable-files-'+secrets.token_hex(16)
    target=root/name
    try:
        if os.fstat(parent).st_dev!=dev:
            raise RuntimeError('mount changed')
        os.mkdir(name,0o700,dir_fd=parent)
        created=os.stat(name,dir_fd=parent,follow_symlinks=False)
        def recheck():
            if (valid()!=dev or target.is_symlink() or not target.is_dir() or
                not os.path.samestat(target.lstat(),created) or created.st_uid!=os.getuid()):
                raise RuntimeError('scratch identity changed, leaving evidence')
        recheck()
        if any(target.iterdir()):
            raise RuntimeError('scratch is not empty')
        yield target
        recheck()
        shutil.rmtree(target)
    finally:
        os.close(parent)
