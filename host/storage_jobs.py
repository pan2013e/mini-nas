"""Single-use manual requests. No host command, path or credentials in a request."""
import json
import os
import re
import subprocess
import time
from drive_state import atomic


def request_id(item, revision, now):
    if (not isinstance(item,dict) or item.get('revision')!=revision or
            not isinstance(item.get('time'),int) or not -5 <= now-item['time'] < 600 or
            not isinstance(item.get('id'),str) or not re.fullmatch(r'[a-f0-9]{32}',item['id'])):
        return None
    return item['id']


def read(path):
    try:
        value=json.loads(path.read_text())
        return value if isinstance(value,dict) else {}
    except (OSError, ValueError):
        return {}


def task_state(root, guard):
    policy=read(root/'storage-runtime/policy/bindings.json')
    if not policy.get('planHash') or policy['planHash']!=guard.get('planHash'):
        return {}
    rev=policy['approvedRevision']
    now=int(time.time())
    online=all(guard['volumes'].get(k)==v for k,v in policy['uuids'].items())
    enabled=subprocess.run(['/bin/launchctl','print',f'gui/{os.getuid()}/dev.local.mini-nas-storage'],
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=2).returncode==0
    status=read(root/'storage-runtime/last-backup.json')
    req=read(root/'data/files-request.json')
    state=status.get('state','idle') if status.get('revision')==rev else 'idle'
    if request_id(req,rev,now) and req['id']!=status.get('id'):
        state='pending'
    if state=='running' and now-status.get('time',0)>86400:
        state='unknown'
    moved=read(root/'storage-runtime/last-move.json')
    return dict(revision=rev, ready=online and enabled, backup=state,
                backupAt=status.get('time'),moved=moved.get('result',{}) if moved.get('revision')==rev else {})


def execute_request(root, revision, backup):
    request=root/'data/files-request.json'
    outcome=root/'storage-runtime/last-backup.json'
    ticket=request_id(read(request),revision,int(time.time()))
    if not ticket or read(outcome).get('id')==ticket:
        return False
    def mark(state):
        atomic(outcome,dict(id=ticket,revision=revision,state=state,time=int(time.time())))
    # Claim first. Never replay a failed or interrupted job automatically.
    mark('running')
    try:
        backup()
    except Exception:
        mark('failed')
        raise
    mark('done')
    return True
