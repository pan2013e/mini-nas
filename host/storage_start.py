"""Opt-in recovery of explicitly started file shares. No implicit volume creation."""
import hashlib
import json
import os
import stat
import time
from pathlib import Path

from drive_state import atomic, bound


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def admission(cfg, binding, lease, now=None, probe=bound):
    now = time.time() if now is None else now
    require(type(lease.get('at')) is int and -5 <= now-lease['at'] <= 95, 'expired host lease')
    require(binding.get('planHash') and lease.get('planHash') == binding['planHash'], 'stale plan')
    ids = binding['uuids']
    require(ids and ids.keys() == binding['volumes'].keys() and len(set(ids.values())) == len(ids),
            'invalid volume set')
    active = probe(cfg['bindings'])
    for slot, uid in ids.items():
        info = cfg['bindings'][slot]
        require(active.get(slot, {}).get('online') and info['uuid'] == uid
                and lease['volumes'].get(slot) == uid, 'missing or replaced volume: '+slot)
        token = binding['volumes'][slot]
        require(info['token'] == token and len(token) == 32, 'wrong approved token')
        parent = Path(info['mount'])
        fd = os.open(parent/'MiniNAS', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            require(os.fstat(fd).st_dev == parent.stat().st_dev, 'different filesystem')
            marker = os.open('.mini-nas-volume', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                s = os.fstat(marker)
                require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_dev == os.fstat(fd).st_dev
                        and os.read(marker, 65) == token.encode(), 'missing or invalid volume marker')
            finally:
                os.close(marker)
        finally:
            os.close(fd)


def fingerprint(runtime):
    digest = hashlib.sha256()
    for item in ('policy/bindings.json', 'policy/shares.json', 'files.json'):
        digest.update(hashlib.sha256((runtime/item).read_bytes()).digest())
    return digest.hexdigest()


def remember(runtime, enabled):
    atomic(runtime/'desired.json', {'approval': fingerprint(runtime) if enabled else '',
                                    'attempts': 0, 'since': int(time.time())})


def resume(runtime, running, launch):
    desired = runtime/'desired.json'
    if not desired.exists():
        return False
    state = json.loads(desired.read_text())
    if not state.get('approval'):
        return False
    require(state['approval'] == fingerprint(runtime), 'automatic recovery needs a new manual start')
    if running:
        if state['attempts'] and time.time()-state['since'] >= 300:
            remember(runtime, True)
        return False
    require(type(state['attempts']) is int and 0 <= state['attempts'] < 3,
            'automatic recovery locked after three failed starts')
    # Claim before spawning so interruptions cannot bypass the retry bound.
    state.update(attempts=state['attempts']+1, since=int(time.time()))
    atomic(desired, state)
    launch()
    return True
