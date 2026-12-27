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


def guard(bindings):
    check=json.loads(Path('/guard/check.json').read_text())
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


def verify_write(row,bindings,slot,relative,expected):
    """Called only under the offline write lock. Require an independent digest."""
    parts=relative.split('/')
    require(all(x not in ('','.','..') for x in parts) and len(parts)<=65,'invalid relative path')
    require(re.fullmatch('[0-9a-f]{64}',expected),'supply original SHA-256')
    name=row['name']
    slots=(['cache'] if row['mode']=='stage' else [])+[row['target']]
    require(slot in slots,'wrong layer')
    state=STATE/('tierfs-'+hashlib.sha256(name.encode()).hexdigest())
    roots=[str(ROOT/s/name) for s in slots]
    key=[name,roots[0],roots[1] if len(roots)>1 else None,[bindings['volumes'][s] for s in slots]]
    expected_id=hashlib.sha256(json.dumps(key,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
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
        marker=state/('incomplete-'+str(slots.index(slot))+'-'+str(info.st_ino))
        require(stat.S_ISREG(marker.lstat().st_mode),'invalid marker')
        require(digest(fd).hex()==expected,'content mismatch; retaining marker')
        guard(bindings)
        require(snapshot(info)==snapshot(os.fstat(fd))==
                snapshot(os.stat(parts[-1],dir_fd=directory,follow_symlinks=False)),'file changed')
        os.fsync(fd)
        marker.unlink()
        with opened(state) as d:
            os.fsync(d)
        print('Original checksum matched; cleared one write marker')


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
    if argv and argv[0] in ('maintain','backup','reconcile','verify-write'):
        from tiercheck import pending
        for state in STATE.glob('tierfs-*'):
            issues=pending(state)
            if 'incomplete write' in issues:
                print('Warning: partial-write markers retained; copies may be incomplete',file=sys.stderr)
            if argv!=['reconcile'] or bindings.get('stageDriver')!='tierfs':
                require(all(i=='incomplete write' for i in issues),'resolve TierFS journal first')
    if len(argv)==5 and argv[0]=='verify-write':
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
        print(cycle(ROOT,offline,bindings,STATE/'schedule.json',quiesced=True,manual=True,
                    heartbeat=lambda:guard(bindings)))
    elif len(argv)==2 and argv[0]=='versions':
        print(versions().run(argv[1],'snapshots','--json'))
    elif len(argv)==3 and argv[0]=='restore':
        print(versions().restore(argv[1],argv[2],ROOT/argv[1]/('.restore-'+argv[2])))
    else:
        raise ValueError('invalid maintenance operation')


if __name__=='__main__':
    main(sys.argv[1:])
