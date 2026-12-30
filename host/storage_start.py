"""Opt-in recovery of explicitly started file shares. No implicit volume creation."""
import hashlib
import json
import os
import stat
import subprocess
import time
from pathlib import Path

from drive_state import atomic, bound, valid_slot


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


# Docker gets read-only bind mounts of the dedicated roots, not the volume
# parents or deployment settings. Never pass marker values on the command line.
_READ_ONLY = """
import hashlib,json,os,stat,sys
result={}
for slot,names in json.load(sys.stdin).items():
    path='/probe/'+slot
    if not os.path.ismount(path) or not os.statvfs(path).f_flag & os.ST_RDONLY:
        raise ValueError('read-only mount required')
    root=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        marker=os.open('.mini-nas-volume',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=root)
        with os.fdopen(marker,'rb') as f:
            s=os.fstat(marker)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_dev!=os.fstat(root).st_dev or s.st_size!=32:
                raise ValueError('invalid volume marker')
            result[slot]=hashlib.sha256(f.read(33)).hexdigest()
        for name in names:
            try:os.stat(name,dir_fd=root,follow_symlinks=False)
            except FileNotFoundError:continue
            sys.exit(42)
    finally:os.close(root)
print(json.dumps(result))
"""


def check_roots(cfg, slots, unused=None, probe=bound):
    """Check marker and new names using the selected deployment backend."""
    slots=sorted(slots)
    names={k:(unused or {}).get(k,[]) for k in slots}
    ids=cfg['bindings']
    require(slots and all(valid_slot(s) and s in ids for s in slots),'invalid slots')
    for k in slots:
        require(all(n and n not in ('.','..') and '/' not in n for n in names[k]),'bad folder')
    mode=cfg.get('volumeProbe','native')
    require(mode in ('native','container'),'invalid volumeProbe')
    if mode=='container':
        before=probe(ids)
        args=['docker','run','-i','--rm','--pull','never','--network','none',
              '--read-only','--cap-drop=ALL','--security-opt','no-new-privileges',
              '--pids-limit','16','--memory','64m']
        for k in slots:
            require(before.get(k,{}).get('online'),'offline or low space')
            base=Path(ids[k]['mount'])
            root=base/'MiniNAS'
            st=root.lstat()
            require(stat.S_ISDIR(st.st_mode) and st.st_dev==base.stat().st_dev and ',' not in str(root),
                    'unsafe marker root')
            args.extend(['--mount',f'type=bind,src={root},dst=/probe/{k},readonly'])
        from storage_apply import runtime_image
        image=runtime_image(cfg)
        r=subprocess.run(args+[image,'python3','-IB','-c',_READ_ONLY],input=json.dumps(names),
                         text=True,capture_output=True,timeout=25)
        require(r.returncode!=42,'untracked existing folder or volume alias')
        require(r.returncode==0,'container marker check failed')
        expected={k:hashlib.sha256(ids[k]['token'].encode()).hexdigest() for k in slots}
        require(json.loads(r.stdout)==expected,'wrong volume marker')
        after=probe(ids)
        for k in slots:
            require(after.get(k,{}).get('online') and
                    before[k].get('physical')==after[k].get('physical'),'volume changed during check')
        return
    for slot in slots:
        info=ids[slot]
        token=info['token']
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
            for name in names[slot]:
                try:os.stat(name,dir_fd=fd,follow_symlinks=False)
                except FileNotFoundError:continue
                raise ValueError('untracked existing folder or volume alias')
        finally:os.close(fd)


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
    check_roots(cfg,ids,probe=probe)


def fingerprint(runtime):
    digest = hashlib.sha256()
    for item in ('policy/bindings.json', 'policy/shares.json', 'files.json'):
        digest.update(hashlib.sha256((runtime/item).read_bytes()).digest())
    # The Mac sees stable APFS file IDs across guest cache evictions. Pin
    # these in the restart approval, never the transient Linux mount IDs.
    policy=json.loads((runtime/'policy/shares.json').read_bytes())
    spec=json.loads((runtime/'files.json').read_bytes())
    roots={m['target']:Path(m['source']) for m in
           spec.get('services',{}).get('files',{}).get('volumes',[])
           if m.get('type')=='bind' and m['target'].startswith('/volumes/')}
    for share in policy.get('shares',[]):
        if not share['exportSMB']:continue
        root=roots['/volumes/'+share['target']]
        name=share['name']
        require(name not in ('','.','..') and '/' not in name,'unsafe folder')
        for path in (root,root/name):
            st=path.lstat()
            require(stat.S_ISDIR(st.st_mode) and st.st_dev==root.parent.stat().st_dev,
                    'offline or replaced folder')
            digest.update(json.dumps([st.st_ino,getattr(st,'st_birthtime',None)]).encode())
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
    if running:
        if state['attempts'] and time.time()-state['since'] >= 300:
            require(state['approval'] == fingerprint(runtime), 'approval changed')
            remember(runtime, True)
        return False
    require(state['approval'] == fingerprint(runtime), 'automatic recovery needs a new manual start')
    require(type(state['attempts']) is int and 0 <= state['attempts'] < 3,
            'automatic recovery locked after three failed starts')
    # Claim before spawning so interruptions cannot bypass the retry bound.
    state.update(attempts=state['attempts']+1, since=int(time.time()))
    atomic(desired, state)
    launch()
    return True
