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
    stamp=status.get('time') if state!='idle' else None
    if req.get('revision')==rev and req.get('id')!=status.get('id'):
        if request_id(req,rev,now):
            state,stamp='pending',req['time']
        elif type(req.get('time')) is int and now-req['time']>=600:
            state,stamp='expired',req['time']
        else:
            state,stamp='unknown',None
    if state=='running' and now-status.get('time',0)>86400:
        state='unknown'
    moved=read(root/'storage-runtime/last-move.json')
    sample=read(root/'storage-runtime/uploads.json')
    uploads=None
    if (sample.get('planHash')==policy['planHash'] and type(sample.get('at')) is int and
        -5<=now-sample['at']<=720 and isinstance(sample.get('alerts'),dict)):
        uploads=sample['alerts']
    return dict(revision=rev, ready=online and enabled, backup=state,
                uploads=uploads,uploadWatch=policy.get('stageDriver')=='tierfs',
                backupAt=stamp,moved=moved.get('result',{}) if moved.get('revision')==rev else {})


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
