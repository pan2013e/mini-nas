"""Volume identity and physical-disk telemetry for the private host sampler."""
from pathlib import Path
import json
import os
import plistlib
import re
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
def valid_slot(value):
    return isinstance(value, str) and re.fullmatch(r'disk[1-9][0-9]*', value) is not None


def parse_slot(value):
    if not valid_slot(value):
        raise ValueError('expected disk followed by a positive number')
    return value


def atomic(path, obj):
    path.parent.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as stream:
        json.dump(obj, stream, ensure_ascii=False, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        os.replace(stream.name, path)
        fd=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    finally:
        Path(stream.name).unlink(missing_ok=True)


def info(path):
    return plistlib.loads(subprocess.check_output(
        ['/usr/sbin/diskutil', 'info', '-plist', str(path)],
        stderr=subprocess.DEVNULL, timeout=2))


def match(slot, identity, actual):
    path = Path(identity['mount'])
    if not (valid_slot(slot) and path.parent == Path('/Volumes') and
            path.name not in ('', '.', '..') and path.is_absolute() and
            actual.get('MountPoint') == str(path) and
            actual.get('FilesystemType') == 'apfs' and
            actual.get('Internal') is False and
            actual.get('WritableVolume') is True and
            uuid.UUID(identity['uuid']) == uuid.UUID(actual['VolumeUUID'])):
        raise ValueError('APFS volume missing or identity mismatch')
    stores = actual.get('APFSPhysicalStores', [])
    if len(stores) != 1 or not re.fullmatch(r'disk\d+s\d+',stores[0]['APFSPhysicalStore']):
        raise ValueError('expected a single physical store')
    return stores[0]['APFSPhysicalStore'].rsplit('s',1)[0]


def inspect(slot, identity):
    path = Path(identity['mount'])
    if path.resolve(strict=True) != path or not os.path.ismount(path):
        raise ValueError('not a mount point')
    dev = path.stat().st_dev
    physical = match(slot, identity, info(path))
    if path.stat().st_dev != dev:
        raise ValueError('mount changed')
    usage = os.statvfs(path)
    return dict(physical=physical, free=usage.f_bavail*usage.f_frsize,
                size=usage.f_blocks*usage.f_frsize, online=True)


def bound(identities):
    online, seen = {}, {}
    for slot, identity in identities.items():
        if not valid_slot(slot):
            raise ValueError('unknown slot')
        try:
            row = inspect(slot,identity)
            key = row['physical']
            if key in seen:
                online[seen[key]] = dict(online=False)
                raise ValueError('duplicate physical store')
            online[slot] = row
            seen[key] = slot
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError,
                plistlib.InvalidFileException):
            online[slot] = dict(online=False)
    return online


def evaluate(sample, warn=45, critical=52):
    problems = []
    hard = sample.get('failing') is True
    if hard:
        problems.append('SMART 失败')
    for key, label in [('5','重映射'),('197','待处理'),('198','不可修复'),('199','传输 CRC')]:
        if sample.get(key,0) > 0:
            problems.append(label)
            hard |= key in ('197','198')
    temp = sample.get('194')
    if temp is not None and temp >= warn:
        problems.append('盘温偏高')
        hard |= temp >= critical
    if any(sample.get(n) is None for n in ('194','5','197','198','failing')):
        problems.append('指标不完整')
    return dict(level='critical' if hard else 'warning' if problems else 'ok',
                issues=problems)


def busy_disks(root=ROOT):
    """Use kernel byte counters, never a read on the external disk, to gate SMART."""
    file=root/'stats/drive-activity.json'
    try: previous=json.loads(file.read_text())
    except (OSError,ValueError):previous={}
    now=int(time.time())
    records={}
    try:
        rows=plistlib.loads(subprocess.check_output(['/usr/sbin/ioreg','-rc','IOBlockStorageDriver','-a','-l'],timeout=2))
    except (OSError,ValueError,subprocess.SubprocessError,plistlib.InvalidFileException):
        return set()
    for row in rows:
        stats=row.get('Statistics',{})
        total=stats.get('Bytes (Read)',0)+stats.get('Bytes (Write)',0)
        for dev in row.get('IORegistryEntryChildren',[]):
            name=dev.get('BSD Name')
            if not name or not re.fullmatch('disk[0-9]+',name):continue
            last=previous.get(name,{})
            seen=last.get('active',0)
            if last.get('id')!=dev.get('IORegistryEntryID') or now-last.get('at',0)>90:
                seen=0
            elif total>last.get('bytes',total):
                seen=now
            records[name]=dict(id=dev.get('IORegistryEntryID'),bytes=total,active=seen,at=now)
    atomic(file,records)
    return {n for n,s in records.items() if 0<=now-s['active']<=60}


def health(disks, config, root=ROOT, active=None):
    now = int(time.time())
    state = root/'stats/drive-samples.json'
    helper = root/'bin/drive-smart'
    if not helper.is_file():
        return
    try:
        store = json.loads(state.read_text())
    except (ValueError, OSError):
        store = {}
    warning, critical = config.get('driveTemperature',[45,52])
    if not 20 <= warning < critical <= 80:
        raise ValueError('bad temperature thresholds')
    changed = False
    ids = set()
    raw = subprocess.check_output(['/usr/sbin/ioreg','-r','-c','IOMedia','-a'], timeout=2)
    registry = {i.get('BSD Name'): i.get('IORegistryEntryID') for i in plistlib.loads(raw)}
    for drive in disks:
        disk = drive['id']
        if not re.fullmatch(r'disk\d+',disk):
            continue
        ids.add(disk)
        # Do not attach earlier samples to a reused macOS disk number.
        current = registry.get(disk)
        if not current:
            continue
        recent = store.get('current',{}).get(disk,{})
        # Retry one missing SMART sample on the next normal host tick.
        # Persist the retry budget so unsupported bridges stay on the slow cadence.
        same = current == recent.get('registry')
        retry = same and recent.get('retry') is True
        if not same:recent={}
        due=not same or not 0 <= now-recent.get('at',0)<(30 if retry else 300)
        if due and active is not None and disk not in active:
            drive['smartDeferred']=True
        elif due:
            changed = True
            recent = dict(at=now,registry=current)
            try:
                point = json.loads(subprocess.check_output([str(helper),disk],timeout=3))
                key = point.pop('key')
                point['model'] = point['model'].strip()
                recent.update(key=key,smart=point)
                if '194' in point:
                    samples = store.setdefault('history',{}).setdefault(key,[])
                    samples.append([now, point['194']])
            except (OSError, ValueError, KeyError, subprocess.SubprocessError):
                recent['retry'] = not retry
            store.setdefault('current',{})[disk] = recent
        if 'smart' in recent:
            smart = recent['smart']
            drive['smart'] = dict(smart, at=recent['at'], **evaluate(smart, warning, critical),
                                  history=[p for p in store.get('history',{}).get(recent['key'],[])
                                           if now-86400 <= p[0] <= now][-288:])
    if changed or set(store.get('current',{})) != ids:
        store['current'] = {k:v for k,v in store.get('current',{}).items() if k in ids}
        store['history'] = {k:[v for v in vals if now-86400 <= v[0] <= now][-288:]
                            for k,vals in store.get('history',{}).items() if vals and vals[-1][0]>=now-86400}
        atomic(state,store)
