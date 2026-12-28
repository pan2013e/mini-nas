"""Check the kernel mount in this namespace before the application gets control."""
import os
import sys
from pathlib import Path


def mounts(path):
    result = []
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        fields, fs = line.split(' - ', 1)
        fields = fields.split()
        if fields[4] == path:
            result.append((fields[2], fields[3], fields[5].split(','), fs.split()[:2]))
    return result


def verify(path, expected, mode):
    entries = mounts(path)
    if len(entries) != 1:
        raise RuntimeError('missing or stacked mount')
    dev, root, options, kind = entries[0]
    if (dev != expected or root != '/' or kind != ['fuse.tierfs', 'TierFS']
            or mode not in ('ro', 'rw') or mode not in options
            or not {'nosuid', 'nodev', 'noexec'}.issubset(options)):
        raise RuntimeError('mount identity or mode mismatch')
    stat = os.stat(path)
    if f'{os.major(stat.st_dev)}:{os.minor(stat.st_dev)}' != dev:
        raise RuntimeError('device changed')
    if bool(os.statvfs(path).f_flag & os.ST_RDONLY) != (mode == 'ro'):
        raise RuntimeError('unexpected access')
    if not os.access(path, os.R_OK | os.X_OK | (os.W_OK if mode == 'rw' else 0)):
        raise RuntimeError('directory permissions')


if __name__ == '__main__':
    try:
        verify('/data', os.environ['DEVICE'], os.environ['ACCESS'])
    except (OSError, RuntimeError) as exc:
        sys.exit(f'refusing application start: {exc}')
    os.umask(0o007)
    os.execvp(sys.argv[1], sys.argv[1:])
