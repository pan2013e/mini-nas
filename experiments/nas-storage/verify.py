"""Destructive tests only against freshly generated, labelled lab resources."""
import argparse
import hashlib
import json
import os
import secrets
import signal
import subprocess as sp
import sys
import time
from pathlib import Path

from controller import Lab, HERE, INITIAL, LABEL, SHARES, atomic, docker, read


def ensure(value, why):
    if not value:
        raise AssertionError(why)


class Exercise:
    def __init__(self, lab, out):
        self.lab, self.out = lab, out
        self.path = lab.root/'photos'
        self.log = (out/'controller.log').open('a')
        self.processes = {}
        self.events = []

    def record(self, case, t=None):
        elapsed = None if t is None else round(time.monotonic()-t, 3)
        print('PASS', case, elapsed if elapsed else '', flush=True)
        self.events.append(dict(case=case, seconds=elapsed))
        atomic(self.out/'checks.json', self.events)

    def name(self, role, share='photos'):
        return self.lab.name(share, role)

    def execute(self, role, cmd, share='photos', timeout=10):
        return docker('exec', self.name(role, share), 'sh', '-ec', cmd, timeout=timeout)

    def start(self):
        for share in SHARES:
            self.processes[share] = sp.Popen(
                [sys.executable,'-Bu',str(HERE/'controller.py'),'supervise',self.lab.tag,share],
                stdout=self.log,stderr=sp.STDOUT)

    def stop(self):
        for process in self.processes.values():
            if process.poll() is None:
                process.terminate()
        for process in self.processes.values():
            process.wait(timeout=45)

    def wait(self, condition, timeout=24):
        until = time.monotonic()+timeout
        while time.monotonic() < until:
            rows = self.lab.inventory()
            if condition(rows):
                return rows
            time.sleep(.12)
        raise AssertionError(('timeout', rows))

    def ready(self, old=None, role='storage', grants=None):
        names = [self.name(k) for k in ['storage', *(INITIAL['photos'] if grants is None else grants)]]
        names += [self.name(k, 'docs') for k in ['storage', 'indexer']]
        def complete(rows):
            if set(rows) != set(names) or any(v[1] != 'running' for v in rows.values()):
                return False
            if old and rows[self.name(role)][0] == old:
                return False
            for s in SHARES:
                view = read(self.lab.root/s/'report/status')
                if view['phase'] != 'ready' or view['generation'] != rows[self.name('storage', s)][2]:
                    return False
            try:
                for k in names:
                    if k.endswith('-storage'):
                        continue
                    if rows[k][2] != rows[k.rsplit('-',1)[0]+'-storage'][2]:
                        return False
                    if k.endswith('-samba'):
                        docker('exec', k, 'pidof', 'smbd')
                    else:
                        docker('exec', k, 'pidof', 'sleep')
                        docker('exec', k, 'cat', '/data/current', '/data/archive')
            except RuntimeError:
                return False
            return True
        return self.wait(complete)

    def smb(self, cmd):
        return docker('exec', self.name('samba'), 'sh', '-ec',
                      'export PASSWD=$(cat /run/key); smbclient //127.0.0.1/lab -U nobody -m SMB3 -c "$1" 2>&1 || echo "SMB request denied"',
                      '-', cmd, timeout=50)

    def other_ok(self, before):
        current = self.lab.inventory()
        for k in ('storage', 'indexer'):
            n = self.name(k, 'docs')
            ensure(current[n] == before[n], 'unrelated share restarted')
        ensure(self.execute('indexer', 'cat /data/archive', 'docs') == 'docs', 'docs offline')

    def check_ro(self, role='indexer'):
        result = self.execute(role, """python3 -Bc '
import errno,os
from pathlib import Path
p=Path("/data")
for op in (lambda:(p/"forbidden").touch(), lambda:open(p/"current","ab"),
           lambda:(p/"current").rename(p/"moved"), lambda:(p/"current").unlink()):
 try:op()
 except OSError as e:assert e.errno==errno.EROFS
 else:raise AssertionError("write accepted")
assert not any(Path(n).exists() for n in ("/state","/hot","/cold","/var/run/docker.sock","/dev/fuse"))
print("ro")
'""")
        ensure(result == 'ro', 'read-only failed')

    def permissions(self):
        before = self.ready()
        self.check_ro()
        self.execute('writer', """grep -q 'Umask:.*0007' /proc/2/status
umask 007
printf a >/data/edit
printf b >>/data/edit
test "$(cat /data/edit)" = ab
test "$(stat -c '%a' /data/edit)" = 660
sync /data/edit""")
        ensure(self.execute('indexer', 'cat /data/edit') == 'ab', 'reader mismatch')
        # Fail closed if an application is accidentally bound to the placeholder.
        result = self.execute('writer', 'DEVICE=0:1 ACCESS=rw python3 /lab/guard.py true 2>&1 || true')
        ensure('refusing' in result, 'wrong mount accepted')
        self.record('access modes, edit after reopen, reject incorrect device')
        acl = read(self.path/'acl.json')
        for new in ['ro', None, 'rw']:
            t = time.monotonic()
            rows = self.lab.inventory()
            old = rows.get(self.name('writer'), [None])[0]
            if new:
                acl['writer'] = new
            else:
                del acl['writer']
            atomic(self.path/'acl.json', acl)
            current = self.ready(old if new else None, 'writer', acl)
            if new == 'ro':
                self.check_ro('writer')
            if new == 'rw':
                self.execute('writer', 'echo ok >>/data/edit')
            for k in ('storage','indexer','samba'):
                ensure(current[self.name(k)] == before[self.name(k)], 'unrelated consumer changed')
            self.other_ok(before)
            self.record('writer grant '+str(new), t)

    def restarts(self):
        for role in ('writer', 'samba'):
            before = self.ready()
            t = time.monotonic()
            docker('kill', before[self.name(role)][0])
            after = self.ready(before[self.name(role)][0], role)
            ensure(all(before[k]==v for k,v in after.items() if k!=self.name(role)), 'blast radius')
            self.record('kill only '+role, t)
        for inject in ['stop','kill-child','freeze','kill']:
            before = self.ready()
            t = time.monotonic()
            cid = before[self.name('storage')][0]
            if inject in ('stop','kill'):
                docker(inject, cid, timeout=15)
            else:
                self.execute('storage','kill -'+('STOP' if inject=='freeze' else 'KILL')+' $(pidof tierfs)')
            self.ready(cid)
            self.other_ok(before)
            self.check_ro()
            ensure(self.execute('writer','cat /data/edit').startswith('ab'),'acknowledged write lost')
            ensure(not list((self.path/'publish/view').iterdir()), 'placeholder written')
            self.record('provider '+inject, t)

    def media(self):
        for side in ('hot','cold'):
            before = self.ready()
            marker = self.path/side/'.mini-nas-volume'
            original = marker.read_text()
            t = time.monotonic()
            marker.write_text('e'*32)
            try:
                self.wait(lambda rows: all('-photos-' not in n for n in rows))
                time.sleep(1)
                ensure(all('-photos-' not in n for n in self.lab.inventory()), 'reopened on wrong medium')
                self.other_ok(before)
                self.record('hold wrong '+side+' identity', t)
            finally:
                marker.write_text(original)
            t = time.monotonic()
            self.ready(before[self.name('storage')][0])
            self.other_ok(before)
            self.record('return '+side, t)
        for side in ('cold','hot'):
            before = self.ready()
            t = time.monotonic()
            # Private disposable bind only. Never unmount a host volume.
            self.execute('storage', f"""grep -F ' /{side} ' /proc/self/mountinfo |grep -F '{self.lab.tag}/photos/{side} ' |grep -vE 'shared:|master:'
umount -l /{side}""")
            self.ready(before[self.name('storage')][0])
            self.other_ok(before)
            self.record('lost container mapping '+side, t)

    def crashcopy(self):
        before = self.ready()
        digest = self.execute('writer', '''umask 007
dd if=/dev/urandom of=/data/transfer bs=1M count=48 2>/dev/null
sync /data/transfer
sha256sum /data/transfer''').split()[0]
        move = ['docker','exec',self.name('storage'),'tierfs','--move','/state/tier','/transfer']
        proc = sp.Popen(move, stdout=sp.PIPE, stderr=sp.STDOUT)
        for _ in range(200):
            tmp = list((self.path/'cold/share').glob('.tierfs-*'))
            if tmp and tmp[0].stat().st_blocks > 2048:
                break
            time.sleep(.004)
        else:
            raise AssertionError(proc.communicate(timeout=4))
        t = time.monotonic()
        cid = before[self.name('storage')][0]
        docker('kill', cid)
        ensure(proc.wait(timeout=6)!=0, 'missed transfer')
        self.ready(cid)
        self.other_ok(before)
        ensure((self.path/'hot/share/transfer').is_file() and
               not list((self.path/'cold/share').glob('.tierfs-*')), 'replay failed')
        ensure(self.execute('indexer','sha256sum /data/transfer').split()[0]==digest,'lost content')
        self.record('SIGKILL during 48 MiB copy and automatic journal recovery', t)
        sp.run(move,check=True,timeout=10)
        ensure((self.path/'cold/share/transfer').is_file() and not
               (self.path/'hot/share/transfer').exists(), 'retry failed')
        ensure(self.execute('writer','sha256sum /data/transfer').split()[0]==digest, 'hash')
        self.record('retry and verify SHA-256')

    def smbtest(self):
        self.smb('get current /tmp/h;get archive /tmp/c;put /etc/hosts submitted;get edit /tmp/edit')
        self.execute('samba','test "$(cat /tmp/h /tmp/c)" = photosphotos;cmp /data/edit /tmp/edit')
        ensure(self.execute('indexer','sha256sum /data/submitted').split()[0] ==
               self.execute('samba','sha256sum /etc/hosts').split()[0], 'SMB hash')
        self.record('isolated SMB3 two-way read and write')
        before = self.ready()
        acl = read(self.path/'acl.json')
        acl['samba'] = 'ro'
        atomic(self.path/'acl.json',acl)
        name = self.name('samba')
        updated = self.ready(before[name][0],'samba')
        ensure(all(v==updated[k] for k,v in before.items() if k!=name),'SMB affected peer')
        self.smb('get edit /tmp/reread')
        self.execute('samba', 'cmp /tmp/reread /data/edit')
        try:
            result = self.smb('put /etc/hosts notallowed')
        except RuntimeError as exc:
            result = str(exc)
        ensure('NT_STATUS_ACCESS_DENIED' in result or 'NT_STATUS_MEDIA_WRITE_PROTECTED' in result,
               result)
        self.execute('indexer', 'test ! -e /data/notallowed')
        self.record('read-only SMB3 after live policy change')
        del acl['samba']
        atomic(self.path/'acl.json', acl)
        after = self.ready(grants=acl)
        ensure(all(v==before[k] for k,v in after.items()),'unexport affected apps')
        self.record('withdraw SMB while applications stay online')

    def lease(self):
        before = self.ready()
        t = time.monotonic()
        def child():
            info = read(self.path/'controller.json')
            ensure(info['parent']==self.processes['photos'].pid, 'controller parent')
            pid = info['pid']
            parent = sp.check_output(['ps','-p',str(pid),'-o','ppid='],text=True)
            ensure(int(parent)==self.processes['photos'].pid, 'unexpected process')
            return pid
        old = child()
        os.kill(old,signal.SIGKILL)
        self.wait(lambda _: read(self.path/'controller.json')['pid'] != old)
        ensure(self.ready()==before,'healthy views interrupted')
        self.record('controller crash, automatic restart without remount',t)
        old = child()
        t = time.monotonic()
        os.kill(old,signal.SIGSTOP)
        self.wait(lambda _: read(self.path/'controller.json')['pid'] != old)
        ensure(self.ready()==before,'stalled controller caused remount')
        self.record('stalled photos controller replaced before expiry',t)
        # Disable both levels of ONE control plane. Other shares must survive.
        parent = self.processes['photos'].pid
        pid = child()
        t = time.monotonic()
        os.kill(parent,signal.SIGSTOP)
        try:
            os.kill(pid,signal.SIGSTOP)
            self.wait(lambda rows: rows[self.name('storage')][1]=='exited')
            result = self.execute('indexer','cat /data/current 2>&1 || true')
            ensure('not connected' in result.lower() or 'i/o error' in result.lower(),result)
            self.other_ok(before)
        finally:
            os.kill(pid,signal.SIGCONT)
            os.kill(parent,signal.SIGCONT)
        self.record('only photos lease expired, docs online',t)
        t = time.monotonic()
        self.ready(before[self.name('storage')][0])
        self.other_ok(before)
        self.check_ro()
        self.record('photos recovered independently',t)

    def run(self):
        self.start()
        try:
            import benchmark
            self.permissions()
            benchmark.run(self)
            self.restarts()
            self.media()
            self.crashcopy()
            self.lease()
            self.smbtest()
        finally:
            self.stop()


def cleanup(lab):
    """Destroy only the self-test's labelled volumes and random scratch tree."""
    import shutil
    lab.validate()
    ensure(not lab.inventory(), 'containers still active')
    for s in SHARES:
        bus = lab.root/s/'publish'
        ensure(bus.resolve() == bus, 'publication path changed')
        docker('run', '--rm', '--network', 'none', '--pull', 'never', '--label', lab.label,
               '--mount', f'type=bind,src={bus},dst=/check,readonly,bind-propagation=rslave',
               lab.tag+':storage', 'sh', '-ec',
               'test -d /check/view && ! grep -q " /check/view " /proc/self/mountinfo')
        ensure(not list((bus/'view').iterdir()), 'placeholder contaminated')
        ensure(docker('volume','inspect','-f','{{index .Labels "'+LABEL+'"}}',
                      lab.volume(s)) == lab.tag, 'volume label mismatch')
    for s in SHARES:
        docker('volume', 'rm', lab.volume(s))
    docker('image','rm',lab.tag+':storage',lab.tag+':samba')
    shutil.rmtree(lab.root)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('results', type=Path, help='new directory for logs and measurements')
    args = parser.parse_args()
    if docker('context','show') != 'orbstack' or os.getenv('DOCKER_HOST'):
        raise SystemExit('Only run in the local orbstack Docker context')
    tag = 'nst-'+secrets.token_hex(8)
    args.results.mkdir(mode=0o700, parents=True, exist_ok=False)
    (args.results/'id').write_text(tag)
    lab = Lab(tag)
    print('Isolated experiment', tag, 'at', lab.root, flush=True)
    with (args.results/'build.log').open('w') as log:
        sp.run(['sh',str(HERE/'build.sh'),tag],check=True,stdout=log,stderr=sp.STDOUT)
    lab.init()
    test = Exercise(lab,args.results)
    test.run()
    cleanup(lab)
    print('PASS lab cleanup',flush=True)


if __name__ == '__main__':
    main()
