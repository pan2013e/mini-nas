"""Prepare approved directories and run explicit secondary backups."""
import json
import os
import sys
import time
import re
from pathlib import Path
import subprocess
from volume_guard import require, mounted, opened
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
        require(row['mode']=='direct' and re.fullmatch(r'disk[1-9][0-9]*',row['target']),'invalid placement')
        p=ROOT/row['target']/row['name']
        if create and not os.path.lexists(p):
            p.mkdir(mode=0o700)
            with opened(p) as fd:
                os.fchown(fd,0,100)
                os.fchmod(fd,0o770)
                os.fsync(fd)
            with opened(p.parent) as fd:os.fsync(fd)
        require(p.is_dir() and not p.is_symlink(),'invalid folder')


def prepare_local(row):
    """Only an unused sibling directory, under the host controller's job lock."""
    binding=json.loads((POLICY/'bindings.json').read_text())
    plan=json.loads((POLICY/'shares.json').read_text())
    guard(binding)
    require(binding.get('driver')=='direct' and not row.get('dockerAccess') and
            row['mode']=='direct' and not row.get('replica') and
            row['target'] in binding['volumes'] and
            row['name'].casefold() not in binding['pins'], 'not a new local directory')
    subprocess.run(['node','--input-type=module','-e',"""
      import { validate } from '/app/shares.mjs';
      import fs from 'node:fs';
      const {rows}=JSON.parse(fs.readFileSync(0,'utf8'));
      const checked=validate(rows).at(-1), row=rows.at(-1);
      if(checked.name!==row.name || checked.target!==row.target || checked.exportSMB!==row.exportSMB)
        process.exit(2);
    """],input=json.dumps(dict(rows=plan['shares']+[row])).encode(),check=True)
    path=ROOT/row['target']/row['name']
    require(not os.path.lexists(path),'name already in use')
    guard(binding)
    prepare(dict(shares=[row]))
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
      const normalized=validate(rows);
      if(normalized.some((r,i)=>r.name!==rows[i].name || r.target!==rows[i].target || r.target==='auto')) process.exit(2);
    """],check=True)
    require(bindings.get('driver')=='direct','wrong storage driver')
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
    elif len(argv)==2 and argv[0]=='versions':
        print(versions().run(argv[1],'snapshots','--json'))
    elif len(argv)==3 and argv[0]=='restore':
        print(versions().restore(argv[1],argv[2],ROOT/argv[1]/('.restore-'+argv[2])))
    else:
        raise ValueError('invalid maintenance operation')


if __name__=='__main__':
    main(sys.argv[1:])
