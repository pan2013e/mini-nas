"""Read-only physical disk inventory and optional local verification telemetry."""
from pathlib import Path
import json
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


def inventory():
    disks = plistlib.loads(subprocess.check_output(
        ['/usr/sbin/diskutil', 'list', '-plist', 'external', 'physical'],
        timeout=2, stderr=subprocess.DEVNULL))
    return [dict(id=d['DeviceIdentifier'], size=int(d['Size']),
                 layout=d.get('Content') or '', partitions=len(d.get('Partitions', [])))
            for d in disks['AllDisksAndPartitions']
            if not d.get('OSInternal') and re.fullmatch(r'disk\d+', d['DeviceIdentifier'])]


def snapshot():
    result = {'disks': None, 'check': None}
    try:
        result['disks'] = inventory()
    except (OSError, ValueError, KeyError, plistlib.InvalidFileException, subprocess.SubprocessError):
        pass
    cfg = {}
    try:
        cfg = json.loads((ROOT / 'local/storage.json').read_text())
        job = cfg.get('verificationJob', '')
        if re.fullmatch(r'mini-burn-[a-zA-Z0-9-]{1,48}', job):
            log = Path('/private/var/tmp', job, 'progress.log')
            if log.is_file() and not log.is_symlink() and not log.parent.is_symlink() and log.stat().st_uid == 0:
                with log.open('rb') as src:
                    src.seek(max(0, log.stat().st_size - 32768))
                    result['check'] = progress(src.read().decode('ascii', 'replace'), time.time())
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    try:
        from drive_state import bound, health, atomic
        volumes = cfg.get('bindings', {})
        slots = bound(volumes)
        result['slots'] = slots
        if volumes:
            guard = {'at': int(time.time()), 'volumes': {
                k: volumes[k]['uuid'] for k,v in slots.items() if v['online']}}
            plan = ROOT/'data/shares.json'
            if plan.exists():
                import hashlib
                guard['planHash'] = hashlib.sha256(plan.read_bytes()).hexdigest()
            atomic(ROOT / 'stats/guard/check.json', guard)
        if result['disks']:
            health(result['disks'], cfg)
        if volumes:
            from storage_jobs import task_state
            result['tasks']=task_state(ROOT, guard)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ImportError, subprocess.SubprocessError, plistlib.InvalidFileException):
        pass
    return result
