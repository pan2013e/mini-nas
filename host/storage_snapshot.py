"""Read-only physical disk inventory and optional local verification telemetry."""
from pathlib import Path
import hashlib
import json
import os
import stat
import plistlib
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
PROGRESS = re.compile(r'^(\d+) (PRECHECK|WRITE|READ_VERIFY|PASS) (\d+)/(\d+) ([0-9.]+) MB/s elapsed (\d+)s (START|RUNNING|COMPLETE|SMART_OK|STOPPED|ALL_BYTES_VERIFIED)$')


def progress(text, now):
    rows = [m for line in text.splitlines() if (m := PROGRESS.fullmatch(line))]
    if not rows:
        return None
    at, phase, done, size, speed, seconds, event = rows[-1].groups()
    at, done, size = int(at), int(done), int(size)
    if not 0 <= done <= size or size == 0 or at > now + 5:
        return None
    if phase == 'PASS' and (done != size or event != 'ALL_BYTES_VERIFIED'):
        return None
    state = ('stopped' if event == 'STOPPED' else 'passed' if phase == 'PASS'
             else 'stale' if now - at > 125 else 'running')
    verified = phase in ('READ_VERIFY', 'PASS')
    percent = (done / size + int(verified)) * 50
    temps = re.findall(r'\bSMART 194=(\d+)\b', text)
    return dict(at=at, phase=phase, state=state, done=done, total=size,
                percent=min(99.99, percent) if state != 'passed' else 100,
                speed=float(speed), seconds=int(seconds),
                temperature=int(temps[-1]) if temps else None)


def log_digest(stream):
    # Bound work in the sampler. Larger logs remain visible without a review badge.
    stream.seek(0)
    raw = stream.read(1024*1024+1)
    return hashlib.sha256(raw).hexdigest() if len(raw)<=1024*1024 else None


def reviewed(check, cfg, slots, hashes):
    """Local operator annotation only. Never changes the verifier's state."""
    note = cfg.get('verificationReview')
    if not isinstance(note,dict) or not check or check.get('state')!='review':
        return False
    slot = note.get('slot')
    return (isinstance(slot,str) and re.fullmatch(r'disk[1-9][0-9]*',slot) and slots.get(slot,{}).get('online') is True
            and note.get('uuid') == cfg['bindings'][slot]['uuid']
            and note.get('job') == cfg.get('verificationJob') == cfg.get('verificationResume')
            and note.get('completedAt') == check['at'] and note.get('bytes') == check['total']
            and len(hashes)==2 and all(hashes) and note.get('sha256')==hashes)


def continued(original, path, now, hashes=None):
    """Display-only telemetry. Never treat a user log as a trusted PASS."""
    if not original or original['state'] != 'stopped' or original['phase'] != 'READ_VERIFY':
        return original
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
            return original
        head = stream.read(4096).decode('ascii', 'replace')
        if 'SENTINELS_OK start/checkpoint/end' not in head:
            return original
        stream.seek(max(0, st.st_size-32768))
        sample = progress(stream.read(32768).decode('ascii','replace'), now)
        if hashes is not None:
            hashes.append(log_digest(stream))
    if (not sample or sample['at'] <= original['at'] or sample['total'] != original['total']
            or sample['phase'] not in ('READ_VERIFY','PASS')
            or sample['done'] < original['done']-2**30):
        return original
    sample['resumed'] = True
    if sample['state'] == 'passed':
        sample['state'] = 'review'
    return sample


def inventory():
    disks = plistlib.loads(subprocess.check_output(
        ['/usr/sbin/diskutil', 'list', '-plist', 'external', 'physical'],
        timeout=2, stderr=subprocess.DEVNULL))
    return [dict(id=d['DeviceIdentifier'], size=int(d['Size']),
                 layout=d.get('Content') or '', partitions=len(d.get('Partitions', [])))
            for d in disks['AllDisksAndPartitions']
            if not d.get('OSInternal') and re.fullmatch(r'disk\d+', d['DeviceIdentifier'])]


def refresh_guard(root, volumes, slots):
    # Serialize the hash read with the write, including a concurrent sampler
    # that began before a policy switch. Never accept a hash from the browser.
    import fcntl
    from drive_state import atomic
    folder=root/'stats/guard'
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    with (folder/'sample.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        guard={'at':int(time.time()),'volumes':{
            k:volumes[k]['uuid'] for k,v in slots.items() if v['online']}}
        plan=root/'data/shares.json'
        if plan.exists():guard['planHash']=hashlib.sha256(plan.read_bytes()).hexdigest()
        atomic(folder/'check.json',guard)
        return guard


def snapshot():
    result = {'disks': None, 'check': None}
    try:
        result['disks'] = inventory()
    except (OSError, ValueError, KeyError, plistlib.InvalidFileException, subprocess.SubprocessError):
        pass
    cfg = {}
    hashes = []
    try:
        cfg = json.loads((ROOT / 'local/storage.json').read_text())
        job = cfg.get('verificationJob', '')
        if re.fullmatch(r'mini-burn-[a-zA-Z0-9-]{1,48}', job):
            log = Path('/private/var/tmp', job, 'progress.log')
            if log.is_file() and not log.is_symlink() and not log.parent.is_symlink() and log.stat().st_uid == 0:
                with log.open('rb') as src:
                    src.seek(max(0, log.stat().st_size - 32768))
                    result['check'] = progress(src.read().decode('ascii', 'replace'), time.time())
                    if cfg.get('verificationReview'):
                        hashes.append(log_digest(src))
                if cfg.get('verificationResume') == job:
                    result['check'] = continued(result['check'], ROOT/'storage-runtime'/(job+'.read.log'), time.time(), hashes if hashes else None)
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    try:
        from drive_state import bound, health, busy_disks
        volumes = cfg.get('bindings', {})
        slots = bound(volumes)
        result['slots'] = slots
        if volumes:
            guard=refresh_guard(ROOT,volumes,slots)
        if reviewed(result['check'], cfg, slots, hashes):
            result['check']['reviewed'] = True
        if result['disks']:
            health(result['disks'], cfg, active=busy_disks())
        if volumes:
            from storage_jobs import task_state
            result['tasks']=task_state(ROOT, guard)
            policy=ROOT/'storage-runtime/policy'
            b=json.loads((policy/'bindings.json').read_text())
            if b['planHash']==guard.get('planHash'):
                plan=json.loads((policy/'shares.json').read_text())
                if plan['revision']==b['approvedRevision']:
                    result['placement']={r['name']:r['target'] for r in plan['shares']}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ImportError, subprocess.SubprocessError, plistlib.InvalidFileException):
        pass
    return result
