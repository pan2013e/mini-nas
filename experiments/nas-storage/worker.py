"""Single-share foreground supervisor. State lives outside both data branches."""
import errno
import fcntl
import json
import os
import signal
import subprocess as sp
import time
from pathlib import Path
from guard import mounts, verify

VIEW = '/publish/view'
LIVE = '/run/live'
STATE = Path('/state/tier')
OWNER = Path('/state/owner')
STATUS = Path('/report/status')
BINDING = os.environ['BINDING']
GEN = os.environ['GENERATION']
stopping = False


def write(path, obj, durable=False):
    temp = path.with_suffix('.new')
    with temp.open('w') as stream:
        json.dump(obj, stream)
        stream.flush()
        if durable:
            os.fsync(stream.fileno())
    temp.replace(path)
    if durable:
        fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def report(phase, device=''):
    write(STATUS, dict(phase=phase, device=device, generation=GEN, at=time.time()))


def check(cond, reason):
    if not cond:
        raise RuntimeError(reason)


def owned(device):
    return OWNER.exists() and json.loads(OWNER.read_text()) == [BINDING, device]


def detach(stale):
    refs = mounts(VIEW)
    if not refs:
        return
    check(len(refs) == 1, 'stacked publication')
    dev, root, _, kind = refs[0]
    check(root == '/' and kind == ['fuse.tierfs', 'TierFS'] and owned(dev),
          'unknown publication, leaving it untouched')
    if stale:
        try:
            os.statvfs(VIEW)
        except OSError as exc:
            if exc.errno != errno.ENOTCONN:
                raise
        else:
            raise RuntimeError('publication still live')
    sp.run(['umount', '-l', VIEW], check=True, timeout=3)
    check(not mounts(VIEW), 'detach failed')


def check_pulse():
    beat = Path('/heartbeat/tick')
    check(beat.read_text() == BINDING and -2 <= time.time()-beat.stat().st_mtime <= 8,
          'controller lease expired')


def request_stop(*_):
    global stopping
    stopping = True


def serve():
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    lock = Path('/state/lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    report('starting')
    check_pulse()
    check((STATE/'binding').read_text() == BINDING, 'state lost or replaced')
    detach(stale=True)
    check(not any(Path(VIEW).iterdir()), 'nonempty placeholder')
    Path(LIVE).mkdir(mode=0o700)
    env = dict(PATH='/usr/bin:/bin', TIER_PASSTHROUGH='read',
               TIER_CACHE_ID=os.environ['HOT'], TIER_DATA_ID=os.environ['COLD'],
               TIER_REQUIRE_BINDING='1', TIER_TELEMETRY='1')
    if 'TIER_VIEW_UID' in os.environ:
        env['TIER_VIEW_UID'] = os.environ['TIER_VIEW_UID']
    roots = ['/hot/share', '/cold/share']
    cmd = ['tierfs', *roots, str(STATE), LIVE, BINDING, '64', os.environ['SETTLE'],
           '0', '96', os.environ['GROUP']]
    # Use native journal replay before scanning. No daemon competes for the state.
    sp.run(cmd, env=dict(env, TIER_RECOVER_ONLY='1'), check=True, timeout=30)
    sp.run(['python3', '/lab/tiercheck.py', *roots, '--state', str(STATE)],
           check=True, timeout=30)
    check_pulse()
    lease = Path('/run/live-lease')
    lease.touch()
    proc = sp.Popen(cmd, env=dict(env, TIER_HOST_LEASE=str(lease)))
    published = False
    try:
        for _ in range(150):
            check(not stopping and proc.poll() is None, 'mount failed')
            if mounts(LIVE):
                break
            time.sleep(.02)
        dev = mounts(LIVE)[0][0]
        verify(LIVE, dev, 'rw')
        # Persist ownership before exposing a path that can outlive this process.
        write(OWNER, [BINDING, dev], durable=True)
        check(not mounts(VIEW), 'unexpected existing mount')
        sp.run(['mount', '--bind', LIVE, VIEW], check=True, timeout=3)
        published = True
        sent = False
        while not stopping:
            check(proc.poll() is None, 'TierFS exited')
            check_pulse()
            verify(VIEW, dev, 'rw')
            lease.touch()
            if not STATUS.exists() or not sent:
                report('ready', dev)
                sent = True
            else:
                os.utime(STATUS, None)
            time.sleep(.65)
    finally:
        try:
            report('stopping')
            if published:
                detach(stale=False)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(2)
                except sp.TimeoutExpired:
                    proc.kill()
                    proc.wait()


if __name__ == '__main__':
    serve()
