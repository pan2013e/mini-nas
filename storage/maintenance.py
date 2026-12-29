"""Exclusive job for approved, quiesced storage. SMB and mover share a lock."""
import json
import os
import sys
import hashlib
import stat
import re
from contextlib import ExitStack
import time
from pathlib import Path
import subprocess
from mover import require, cycle, mounted, opened, digest, snapshot, READ, DIRECTORY
from replicas import Replicas

ROOT=Path('/volumes')
STATE=Path('/work')
POLICY=Path('/policy')


def read_guard():
    # No cached approvals. Give the bind mount a bounded opportunity to
    # finish replacing check.json, never retry a bad UUID, token or lease.
    for attempt in range(4):
        try:
            return json.loads(Path('/guard/check.json').read_text())
        except FileNotFoundError:
            if attempt == 3:
                raise
            time.sleep(.02)


def guard(bindings):
    check=read_guard()
    require(-5<=time.time()-check['at']<=95 and check['planHash']==bindings['planHash'],
            'missing, stale or changed host approval')
    for slot,token in bindings['volumes'].items():
        require(check['volumes'].get(slot)==bindings['uuids'][slot], 'unexpected device')
        with opened(ROOT/slot) as handle:
            mounted(handle,token)


def prepare(plan, create=True):
    for row in plan['shares']:
        for slot in set([row['target']]+(['cache'] if row['mode']=='stage' else [])):
            p=ROOT/slot/row['name']
            if create and not p.exists():
                p.mkdir(mode=0o700)
                os.chown(p,0,100)
                os.chmod(p,0o770)
            require(p.is_dir() and not p.is_symlink(),'invalid folder')


def state_binding(row,bindings):
    name=row['name']
    slots=(['cache'] if row['mode']=='stage' else [])+[row['target']]
    roots=[str(ROOT/s/name) for s in slots]
    key=[name,roots[0],roots[1] if len(roots)>1 else None,[bindings['volumes'][s] for s in slots]]
    expected=hashlib.sha256(json.dumps(key,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
    return STATE/('tierfs-'+hashlib.sha256(name.encode()).hexdigest()),expected,slots


def check_state(plan,bindings,initialize=False):
    if bindings.get('stageDriver')!='tierfs':
        return
    for row in plan['shares']:
        state,expected,slots=state_binding(row,bindings)
        paths=[ROOT/s/row['name'] for s in slots]
        if initialize and not os.path.lexists(state):
            # Only create a binding before the first data directory exists.
            # Existing trees may have had outstanding transactions or short writes.
            require(not any(os.path.lexists(p) for p in paths),
                    'missing original TierFS state for existing data')
            state.mkdir(mode=0o700)
            with (state/'binding').open('xb') as f:
                f.write(expected.encode())
                f.flush()
                os.fsync(f.fileno())
            for path in (state,STATE):
                with opened(path) as d:os.fsync(d)
        else:
            require(all(p.is_dir() and not p.is_symlink() for p in paths),
                    'missing original folder; restore before resuming')
        require(state.is_dir() and not state.is_symlink(),'missing TierFS state')
        with opened(state/'binding',READ) as fd:
            info=os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink==1 and
                    os.read(fd,65)==expected.encode(),'wrong TierFS binding')


def verify_write(row,bindings,slot,relative,expected,size=None):
    """Called only under the offline write lock. Require an independent digest."""
    parts=relative.split('/')
    require(all(x not in ('','.','..') for x in parts) and len(parts)<=65,'invalid relative path')
    require(re.fullmatch('[0-9a-f]{64}',expected),'supply original SHA-256')
    name=row['name']
    state,expected_id,slots=state_binding(row,bindings)
    require(slot in slots,'wrong layer')
    require((state/'binding').read_text()==expected_id,'wrong TierFS binding')
    guard(bindings)
    with ExitStack() as stack:
        directory=stack.enter_context(opened(ROOT/slot))
        dev=os.fstat(directory).st_dev
        for part in [name,*parts[:-1]]:
            directory=stack.enter_context(opened(part,DIRECTORY,directory))
            require(os.fstat(directory).st_dev==dev,'nested mount')
        fd=stack.enter_context(opened(parts[-1],READ,directory))
        info=os.fstat(fd)
        require(info.st_dev==dev and stat.S_ISREG(info.st_mode) and info.st_nlink==1,'not a regular file')
        suffix=str(slots.index(slot))+'-'+str(info.st_ino)
        markers=[]
        for prefix in ('incomplete-', 'interrupted-'):
            marker=state/(prefix+suffix)
            try:record=marker.lstat()
            except FileNotFoundError:continue
            require(stat.S_ISREG(record.st_mode) and record.st_nlink==1,'invalid marker')
            markers.append((marker,snapshot(record)))
        if size is None:
            require(any(m.name.startswith('incomplete-') for m,_ in markers),'no write marker')
        else:
            require(re.fullmatch('[0-9]{1,20}',size) and int(size)==info.st_size,'size mismatch')
        require(digest(fd).hex()==expected,'content mismatch; retaining marker')
        guard(bindings)
        require(snapshot(info)==snapshot(os.fstat(fd))==
                snapshot(os.stat(parts[-1],dir_fd=directory,follow_symlinks=False)),'file changed')
        os.fsync(fd)
        for marker,identity in markers:
            require(snapshot(marker.lstat())==identity,'marker changed')
        for marker,_ in markers:marker.unlink()
        with opened(state) as d:
            os.fsync(d)
        print('Original checksum matched. Cleared markers:',len(markers))


def offline_pair(bindings,row,path,settle):
    # Only called with SMB stopped, the global maintenance lock and a
    # previously approved state directory. The native worker also locks it.
    import errno
    state,key,slots=state_binding(row,bindings)
    guard(bindings)
    env=dict(PATH='/usr/bin:/bin',TIER_REQUIRE_BINDING='1',
             TIER_CACHE_ID=bindings['volumes'][slots[0]],TIER_DATA_ID=bindings['volumes'][slots[1]])
    if path is None:env['TIER_RECOVER_ONLY']='1'
    else:env['TIER_OFFLINE_PAIR']=path
    args=['/usr/bin/tierfs',*[str(ROOT/s/row['name']) for s in slots],
          str(state),'/tmp',key,'0',str(settle),'0',str(bindings.get('moveMiB',64))]
    result=subprocess.check_output(args,env=env,text=True)
    guard(bindings)
    if path is None:return
    code=int(result.strip())
    if code==0:return 'moved'
    if -code in (errno.EMLINK,errno.ENOENT):return 'unpaired'
    if -code==errno.EINPROGRESS:return 'interrupted'
    if -code==errno.EAGAIN:return 'recent'
    if -code==errno.EEXIST:return 'conflict'
    if -code in (errno.EPERM,errno.EACCES,errno.EBUSY,errno.EOPNOTSUPP,errno.ENODATA,errno.E2BIG,errno.ERANGE):
        return 'unsafe'
    raise OSError(-code,'offline pair transfer stopped')


def prepare_local(row):
    """Only an unused sibling directory, under the host controller's job lock."""
    binding=json.loads((POLICY/'bindings.json').read_text())
    plan=json.loads((POLICY/'shares.json').read_text())
    guard(binding)
    require(binding['stageDriver']=='tierfs' and row['exportSMB'] is False and
            row['mode'] in ('ssd','direct') and not row.get('replica') and
            row['target'] in binding['volumes'] and
            row['name'].casefold() not in binding['pins'], 'not a new local directory')
    subprocess.run(['node','--input-type=module','-e',"""
      import { validate } from '/app/shares.mjs';
      import fs from 'node:fs';
      const {rows,cap}=JSON.parse(fs.readFileSync(0,'utf8'));
      const checked=validate(rows,cap).at(-1), row=rows.at(-1);
      if(checked.name!==row.name || checked.target!==row.target || checked.exportSMB)
        process.exit(2);
    """],input=json.dumps(dict(rows=plan['shares']+[row],cap=binding['cacheGiB'])).encode(),check=True)
    path=ROOT/row['target']/row['name']
    state,_,_=state_binding(row,binding)
    require(not os.path.lexists(path) and not os.path.lexists(state),'name already in use')
    addition=dict(shares=[row])
    check_state(addition,binding,initialize=True)
    guard(binding)
    path.mkdir(mode=0o700)
    with opened(path) as fd:
        os.fchown(fd,0,100)
        os.fchmod(fd,0o770)
        os.fsync(fd)
    with opened(path.parent) as fd:
        os.fsync(fd)
    check_state(addition,binding)
    guard(binding)


def main(argv):
    plan=json.loads((POLICY/'shares.json').read_text())
    bindings=json.loads((POLICY/'bindings.json').read_text())
    guard(bindings)
    require(plan['revision']==bindings['approvedRevision'],'revision mismatch')
    # Run the same allowlist as the API before passing any path to the filesystem.
    subprocess.run(['node','--input-type=module','-e',"""
      import {validate} from '/app/shares.mjs';
      import fs from 'node:fs';
      const rows=JSON.parse(fs.readFileSync('/policy/shares.json')).shares;
      const normalized=validate(rows,JSON.parse(fs.readFileSync('/policy/bindings.json')).cacheGiB);
      if(normalized.some((r,i)=>r.name!==rows[i].name || r.target!==rows[i].target || r.target==='auto')) process.exit(2);
    """],check=True)
    check_state(plan,bindings,initialize=argv==['prepare'])
    if argv and argv[0] in ('maintain','backup','reconcile','verify-write','verify-upload'):
        from tiercheck import pending
        for state in STATE.glob('tierfs-*'):
            issues=pending(state)
            if 'incomplete write' in issues:
                print('Warning: partial-write markers retained; copies may be incomplete',file=sys.stderr)
            if argv!=['reconcile'] or bindings.get('stageDriver')!='tierfs':
                require(all(i=='incomplete write' for i in issues),'resolve TierFS journal first')
    if (len(argv)==5 and argv[0]=='verify-write') or (len(argv)==6 and argv[0]=='verify-upload'):
        row=next(r for r in plan['shares'] if r['name']==argv[1])
        verify_write(row,bindings,*argv[2:])
        return
    if argv==['reconcile']:
        from recovery import reconcile
        for row in plan['shares']:
            if row['mode']=='stage':
                # Only the legacy/offline mover creates .mini-transfer-* aliases.
                # Leave shares with pending TierFS journals to daemon replay.
                from hashlib import sha256
                state=STATE/('tierfs-'+sha256(row['name'].encode()).hexdigest())
                if bindings.get('stageDriver')=='tierfs' and (state/'publish').is_file():
                    # Explicit recovery must also service unexported directories.
                    offline_pair(bindings,row,None,0)
                if state.is_dir() and any(i!='incomplete write' for i in pending(state)):
                    continue
                print(reconcile(ROOT,row,lambda:guard(bindings)))
        return
    if argv==['verify-ready']:
        prepare(plan,create=False)
        guard(bindings)
        return
    if argv==['prepare']:
        prepare(plan)
        return
    def versions():
        return Replicas(ROOT,bindings['volumes'],'/key/password')
    if len(argv) in (1,2) and argv[0]=='backup':
        selected=[r for r in plan['shares'] if r.get('replica') and
                  (len(argv)==1 or r['name']==argv[1])]
        require(selected, 'no approved backup selection')
        for row in selected:
            guard(bindings)
            versions().save(row)
        print('Snapshots created, repository structure checked (data blocks not reread):',len(selected))
    elif argv==['maintain']:
        # All SMB clients have been disconnected and this container owns the lock.
        guard(bindings)
        offline=dict(plan,shares=[dict(r,exportSMB=False) for r in plan['shares']])
        pair=None
        if bindings.get('stageDriver')=='tierfs':
            pair=lambda row,path,idle:offline_pair(bindings,row,path,idle)
        print(cycle(ROOT,offline,bindings,STATE/'schedule.json',quiesced=True,manual=True,pair=pair,
                    heartbeat=lambda:guard(bindings)))
    elif len(argv)==2 and argv[0]=='versions':
        print(versions().run(argv[1],'snapshots','--json'))
    elif len(argv)==3 and argv[0]=='restore':
        print(versions().restore(argv[1],argv[2],ROOT/argv[1]/('.restore-'+argv[2])))
    else:
        raise ValueError('invalid maintenance operation')


if __name__=='__main__':
    main(sys.argv[1:])
