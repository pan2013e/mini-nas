"""Host controller for disposable experiments only. Never accepts host storage paths."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess as sp
import sys
import tempfile
import time
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
PARENT = Path(tempfile.gettempdir()).resolve()
LABEL = 'dev.mininas.prototype'
SHARES = {'photos': 100, 'docs': 1000}
INITIAL = {'photos': {'writer': 'rw', 'indexer': 'ro', 'samba': 'rw'},
           'docs': {'indexer': 'ro'}}
APPS = {'writer': 1501, 'indexer': 1502, 'samba': 0}


def docker(*args, timeout=10):
    result = sp.run(['docker', *args], stdout=sp.PIPE, stderr=sp.PIPE,
                    text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr.strip()[-600:] or 'docker command failed')
    return result.stdout.strip()


def atomic(path, data):
    t = path.with_suffix('.tmp')
    t.write_text(json.dumps(data))
    t.replace(path)


def read(p):
    return json.loads(p.read_text())


def policy(p):
    roles = read(p)
    if (type(roles) is not dict or not roles.keys() <= APPS.keys() or
            any(v not in ('rw', 'ro') for v in roles.values())):
        raise ValueError('unknown grant')
    return roles


def bind(source, dest, mode='rprivate', ro=False):
    return ['--mount', f'type=bind,src={source},dst={dest},bind-propagation={mode}'
            + (',readonly' if ro else '')]


class Lab:
    def __init__(self, tag):
        if os.environ.get('DOCKER_HOST') or docker('context', 'show') != 'orbstack':
            raise RuntimeError('requires local OrbStack')
        if not re.fullmatch(r'nst-[0-9a-f]{16}', tag):
            raise ValueError('invalid lab name')
        self.tag = tag
        self.root = PARENT/tag
        self.label = LABEL+'='+tag
        self.until = {}
        self.failures = {}
        self.stable = {}
        self.modes = {}
    def name(self, share, role):
        return f'{self.tag}-{share}-{role}'

    def identity(self, share):
        return read(self.root/share/'identity.json')

    def volume(self, share):
        return self.name(share, 'journal')

    def volopt(self, share):
        return ['--mount', f'type=volume,src={self.volume(share)},dst=/state,volume-nocopy']

    def init(self, gallery=False):
        self.root.mkdir(mode=0o700)
        for share in SHARES:
            base = self.root/share
            base.mkdir()
            dedicated = gallery and share == 'photos'
            atomic(base/'acl.json', ({} if dedicated else INITIAL[share]))
            if dedicated:
                (base/'dedicated').touch()
            for path in ['publish/view', 'report', 'heartbeat']:
                (base/path).mkdir(parents=True)
            markers = {}
            for layer, filename in [('hot', 'current'), ('cold', 'archive')]:
                media = base/layer
                (media/'share').mkdir(parents=True)
                (media/'share').chmod(0o770)
                (media/'share'/filename).write_text(share)
                (media/'share'/filename).chmod(0o660)
                markers[layer] = secrets.token_hex(16)
                (media/'.mini-nas-volume').write_text(markers[layer])
            key = hashlib.sha256((self.tag+share+json.dumps(markers)).encode()).hexdigest()
            atomic(base/'identity.json', dict(markers, binding=key))
            (base/'heartbeat/tick').write_text(key)
            if self.volume(share) in docker('volume', 'ls', '-q').splitlines():
                raise RuntimeError('volume collision')
            docker('volume', 'create', '--label', self.label, self.volume(share))
            docker('run', '--rm', '--network', 'none', '--label', self.label,
                   *self.volopt(share), self.tag+':storage', 'sh', '-ec',
                   'mkdir -m700 /state/tier; printf %s "$1" >/state/tier/binding', '-', key)
        (self.root/'.lab').write_text(self.tag)

    def inventory(self):
        rows = docker('ps', '-a', '--no-trunc', '--filter', 'label='+self.label,
                      '--format', '{{.Names}} {{.ID}} {{.State}} {{.Label "epoch"}} {{.Label "grant"}}')
        return {r[0]: r[1:] for r in map(str.split, rows.splitlines()) if len(r) == 5}

    def validate(self):
        if (self.root.resolve() != self.root or (self.root/'.lab').read_text() != self.tag
                or self.root.stat().st_uid != os.getuid()):
            raise RuntimeError('not this experiment')

    def launch(self, share, app, epoch, grant, args, image, cmd):
        docker('run', '-d', '--init', '--name', self.name(share, app), '--label', self.label,
               '--label', 'epoch='+epoch, '--label', 'grant='+grant,
               '--network', 'none', '--pull', 'never', '--security-opt', 'no-new-privileges', '--read-only',
               '--memory=384m', '--cpus=2', '--pids-limit=96', *args, self.tag+':'+image, *cmd)
        print(f'start {share} {app} {epoch} {grant}', flush=True)

    def provider(self, share, ids):
        base = self.root/share
        if docker('volume', 'inspect', '-f', '{{index .Labels "'+LABEL+'"}}',
                  self.volume(share)) != self.tag:
            raise RuntimeError('missing original state')
        epoch = secrets.token_hex(10)
        args = ['--device', '/dev/fuse', '--cap-add', 'SYS_ADMIN', '--tmpfs', '/run:mode=755',
                *self.volopt(share), *bind(base/'publish', '/publish', 'rshared'),
                *bind(base/'report', '/report'), *bind(base/'heartbeat', '/heartbeat', ro=True),
                *bind(base/'hot', '/hot'), *bind(base/'cold', '/cold')]
        for k, v in dict(ids, group=SHARES[share], generation=epoch, settle=0).items():
            args += ['-e', f'{k.upper()}={v}']
        if (base/'dedicated').exists():
            args += ['-e','TIER_VIEW_UID=1000']
        self.launch(share, 'storage', epoch, 'owner', args, 'storage', [])

    def consumer(self, share, app, mode, epoch, device):
        opts = [*bind(self.root/share/'publish/view', '/data', ro=mode == 'ro'),
                '-e', 'DEVICE='+device, '-e', 'ACCESS='+mode]
        if app == 'samba':
            opts += ['-e', 'GROUP='+str(SHARES[share]), *bind(HERE/'guard.py', '/guard.py', ro=True),
                     *bind(HERE/'loopback.conf', '/etc/resolv.conf', ro=True),
                     *bind(HERE/'samba.sh', '/samba.sh', ro=True)]
            for d in ['/var/lib/samba', '/var/cache/samba', '/var/log/samba', '/run', '/tmp', '/etc/samba']:
                opts += ['--tmpfs', d+':size=16m']
            self.launch(share, app, epoch, mode, opts, 'samba',
                        ['python3', '-B', '/guard.py', 'sh', '/samba.sh'])
        else:
            opts += ['--user', f'{APPS[app]}:{SHARES[share]}', '--cap-drop=ALL']
            self.launch(share, app, epoch, mode, opts, 'storage',
                        ['python3', '/lab/guard.py', 'sleep', 'infinity'])

    def remove(self, rows, share, role):
        name = self.name(share, role)
        if name not in rows:
            return
        cid = rows[name][0]  # immutable ID from the project-scoped listing
        docker('stop', '-t', '3' if role == 'storage' else '1', cid)
        docker('rm', cid)
        del rows[name]
        print(f'retire {share} {role}', flush=True)

    def offline(self, rows, share):
        for role in [*APPS, 'storage']:
            self.remove(rows, share, role)

    def retry(self, name):
        failures = self.failures.get(name, 0)+1
        self.failures[name] = failures
        self.until[name] = time.monotonic() + min(5, .3*2**min(failures, 5))
        self.stable.pop(name, None)

    def healthy(self, name):
        now = time.monotonic()
        if now-self.stable.setdefault(name, now) > 10:
            self.failures.pop(name, None)

    def reconcile(self, rows, share, grants):
        base = self.root/share
        if (base/'dedicated').exists():
            grants = {}
        ids = self.identity(share)
        for layer in ['hot', 'cold']:
            mark = base/layer/'.mini-nas-volume'
            folder = base/layer/'share'
            if (not mark.is_file() or mark.resolve() != mark or mark.read_text() != ids[layer]
                    or not folder.is_dir() or folder.resolve() != folder):
                self.offline(rows, share)
                return 'media unavailable'
        beat = base/'heartbeat/tick'
        if time.time()-beat.stat().st_mtime > 1:
            beat.touch()
        name = self.name(share, 'storage')
        if name not in rows:
            self.offline(rows, share)
            if self.until.get(name, 0) <= time.monotonic():
                self.provider(share, ids)
                self.stable[name] = time.monotonic()
            return 'starting'
        _, state, epoch, _ = rows[name]
        status = base/'report/status'
        info = read(status) if status.is_file() else {}
        same = info.get('generation') == epoch
        ready = same and info.get('phase') == 'ready'
        timeout = 3 if ready else 65
        age = (time.time()-status.stat().st_mtime if same else
               time.monotonic()-self.stable.setdefault(name, time.monotonic()))
        if state != 'running' or age > timeout or age < -2:
            self.offline(rows, share)
            self.retry(name)
            return 'unhealthy'
        if not ready:
            for app in APPS:
                self.remove(rows, share, app)
            return 'checking'
        self.healthy(name)
        for app in APPS:
            client = self.name(share, app)
            mode = grants.get(app)
            if client in rows:
                _, running, old, access = rows[client]
                if old != epoch or mode != access or running != 'running':
                    self.remove(rows, share, app)
                    if running != 'running' and mode == access and old == epoch:
                        self.retry(client)
                else:
                    self.healthy(client)
            if mode and client not in rows and self.until.get(client, 0) <= time.monotonic():
                try:
                    self.consumer(share, app, mode, epoch, info['device'])
                except (RuntimeError, sp.TimeoutExpired) as exc:
                    print('application hold', share, app, exc, flush=True)
                    self.retry(client)
        return 'ready'

    def supervise(self, share):
        """Foreground parent, not installed as a login item."""
        self.validate()
        lock = (self.root/share/'parent.lock').open('a')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        stop = threading.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: stop.set())
        backoff = .5
        while not stop.is_set():
            start = time.monotonic()
            child = sp.Popen([sys.executable, '-Bu', str(HERE/'controller.py'), 'watch', self.tag, share])
            while child.poll() is None and not stop.wait(.15):
                # A stopped controller cannot refresh its own liveness. Replace
                # only this child, before the independent worker lease expires.
                if time.monotonic()-start > 4:
                    try:
                        status = self.root/share/'controller.json'
                        hung = (read(status).get('pid') == child.pid and
                                time.time()-status.stat().st_mtime > 4)
                    except (OSError, ValueError):
                        hung = False
                    if hung:
                        child.kill()
                        child.wait()
                        break
            if stop.is_set():
                if child.poll() is None:
                    child.terminate()
                    child.wait(timeout=40)
                break
            if time.monotonic()-start > 10:
                backoff = .5
            stop.wait(backoff)
            backoff = min(5, backoff*2)
        self.down(share)

    def watch(self, share):
        self.validate()
        lock = (self.root/share/'controller.lock').open('a')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        atomic(self.root/share/'controller.json',dict(pid=os.getpid(), parent=os.getppid()))
        done = threading.Event()

        def stop(*_):
            done.set()

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        self.monitor(share, done)
        self.down(share)

    def monitor(self, share, done):
        while not done.is_set():
            os.utime(self.root/share/'controller.json', None)
            try:
                try:
                    grants = policy(self.root/share/'acl.json')
                except (ValueError, OSError):
                    grants = {}  # invalid policy revokes consumers
                phase = self.reconcile(self.inventory(), share, grants)
            except (OSError, RuntimeError, sp.TimeoutExpired, ValueError, KeyError) as exc:
                phase = 'hold '+str(exc)
                self.retry(self.name(share, 'storage'))
                try:
                    self.offline(self.inventory(), share)
                except (RuntimeError, sp.TimeoutExpired):
                    pass  # No new pulse. The worker expires independently.
            if phase != self.modes.get(share):
                self.modes[share] = phase
                print(f'{share} {phase}', flush=True)
            done.wait(.6)

    def down(self, only=None):
        self.validate()
        rows = self.inventory()
        for share in ([only] if only else SHARES):
            self.offline(rows, share)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['init', 'supervise', 'watch', 'status', 'down'])
    parser.add_argument('tag')
    parser.add_argument('share', nargs='?', choices=SHARES)
    args = parser.parse_args()
    if args.action in ('watch', 'supervise') and not args.share:
        parser.error('select one share per supervisor')
    lab = Lab(args.tag)
    if args.action in ('watch', 'supervise', 'down'):
        getattr(lab,args.action)(args.share)
    elif args.action == 'status':
        print(json.dumps(lab.inventory(), indent=2))
    else:
        getattr(lab, args.action)()
