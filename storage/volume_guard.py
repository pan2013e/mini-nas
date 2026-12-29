"""Validate pinned disk markers without following links."""
from contextlib import contextmanager
import os
import re
import stat

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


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
