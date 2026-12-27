"""Exclusive job for approved, quiesced storage. SMB and mover share a lock."""
import json
import os
import sys
import time
from pathlib import Path
import subprocess
from mover import require, cycle, mounted, opened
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
    if argv and argv[0] in ('maintain','backup','reconcile'):
        # Never let the legacy offline mover bypass an unresolved TierFS transaction.
        from tiercheck import pending
        for state in STATE.glob('tierfs-*'):
            issues=pending(state)
            if argv==['reconcile'] and bindings.get('stageDriver')=='tierfs':
                # Mount-time replay owns these records. No other job may touch them.
                require('incomplete write' not in issues,'incomplete write needs review')
            else:
                require(not issues,'resolve TierFS state first')
    if argv==['reconcile']:
        from recovery import reconcile
        for row in plan['shares']:
            if row['mode']=='stage':
                # Only the legacy/offline mover creates .mini-transfer-* aliases.
                # Leave shares with pending TierFS journals to daemon replay.
                from hashlib import sha256
                state=STATE/('tierfs-'+sha256(row['name'].encode()).hexdigest())
                if state.is_dir() and pending(state):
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
        print('Verified snapshots:',len(selected))
    elif argv==['maintain']:
        # All SMB clients have been disconnected and this container owns the lock.
        guard(bindings)
        offline=dict(plan,shares=[dict(r,exportSMB=False) for r in plan['shares']])
        print(cycle(ROOT,offline,bindings,STATE/'schedule.json',quiesced=True,
                    heartbeat=lambda:guard(bindings)))
    elif len(argv)==2 and argv[0]=='versions':
        print(versions().run(argv[1],'snapshots','--json'))
    elif len(argv)==3 and argv[0]=='restore':
        print(versions().restore(argv[1],argv[2],ROOT/argv[1]/('.restore-'+argv[2])))
    else:
        raise ValueError('invalid maintenance operation')


if __name__=='__main__':
    main(sys.argv[1:])
