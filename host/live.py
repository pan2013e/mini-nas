"""Small, independent network sampler and single-flight, read-only share scans."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess as sp
import time
from drive_state import atomic, ROOT, valid_slot
from storage_start import admission

STATS = ROOT/'stats'
RUN = ROOT/'storage-runtime'
REQUEST = ROOT/'data/size-request.json'
OUT = STATS/'usage.json'

def read(path):
    return json.loads(path.read_bytes())

def command(*args,timeout=4):
    return sp.check_output(args, text=True, stderr=sp.DEVNULL, timeout=timeout)

def counters(text):
    result={}
    for line in text.splitlines():
        fields=line.split()
        if len(fields)>=10 and re.fullmatch(r'(?:en|bond)\d+',fields[0]) and fields[2].startswith('<Link#'):
            try:result[fields[0]]=(int(fields[-5]),int(fields[-2]))
            except ValueError:pass
    return result

def interfaces():
    text=command('/sbin/ifconfig','-a')
    result={}
    for block in re.split(r'\n(?=\S)',text):
        m=re.match(r'((?:en|bond)\d+):',block)
        if not m or 'status: active' not in block:continue
        link=re.search(r'(\d+)(G?)base',block,re.I)
        result[m[1]]=int(link[1])*(1000 if link[2] else 1) if link else None
    return result

def rates(current,prior,elapsed,active):
    if not 0 < elapsed < 10:return []
    result=[]
    for name,mbps in active.items():
        if name not in current or name not in prior:continue
        rx,tx=(n-p for n,p in zip(current[name],prior[name]))
        if min(rx,tx)<0:continue
        result.append(dict(name=name,mbps=mbps,rx=round(rx/elapsed),tx=round(tx/elapsed)))
    return result

# Run against just one confirmed folder in a read-only, networkless worker.
SCAN="""
import os,stat,json
base=os.stat('/scan')
if not os.path.ismount('/scan') or not os.statvfs('/scan').f_flag & os.ST_RDONLY:raise ValueError()
seen=set()
result={'bytes':0,'files':0,'dirs':0,'skipped':0}
def error(e):result['skipped']+=1
for path,dirs,files,fd in os.fwalk('/scan',follow_symlinks=False,onerror=error):
    entries=set(dirs)
    for name in dirs.copy()+files:
        try:st=os.stat(name,dir_fd=fd,follow_symlinks=False)
        except OSError as e:
            error(e)
            if name in entries:dirs.remove(name)
            continue
        if st.st_dev!=base.st_dev or stat.S_ISLNK(st.st_mode):
            if name in entries:dirs.remove(name)
            result['skipped']+=1
        elif stat.S_ISDIR(st.st_mode):result['dirs']+=1
        elif stat.S_ISREG(st.st_mode):
            identity=(st.st_dev,st.st_ino)
            if st.st_nlink>1:
                if identity in seen:continue
                seen.add(identity)
            result['bytes']+=st.st_size
            result['files']+=1
print(json.dumps(result))
"""

def resolve(q):
    cfg=read(ROOT/'local/storage.json')
    plan=read(RUN/'policy/shares.json')
    approval=read(RUN/'policy/bindings.json')
    if not (q['revision']==plan['revision']==approval['approvedRevision'] and
            approval['planHash']==hashlib.sha256((ROOT/'data/shares.json').read_bytes()).hexdigest()):
        raise ValueError()
    row=next(r for r in plan['shares'] if r['name']==q['name'])
    slot=row['target']
    if not valid_slot(slot) or slot not in approval['volumes'] or not re.fullmatch(r'[^\W_][\w -]{0,47}',row['name']):raise ValueError()
    admission(cfg,approval,read(STATS/'guard/check.json'))
    root=Path(cfg['bindings'][slot]['mount'])
    path=root/'MiniNAS'/row['name']
    if path.resolve(strict=True)!=path or not path.is_dir() or ',' in str(path) or path.stat().st_dev!=root.stat().st_dev:raise ValueError()
    return str(path),path.stat().st_ino

def measure(q):
    state=dict(id=q['id'],revision=q['revision'],name=q['name'],at=int(time.time()),status='running')
    atomic(OUT,state)
    lock=None
    try:
        lock=(RUN/'measure.lock').open('a')
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if (RUN/'mount-pause.json').exists():raise ValueError()
        start=resolve(q)
        raw=command('docker','run','--rm','--network','none','--pull','never','--read-only',
                    '--cap-drop=ALL','--security-opt','no-new-privileges','--memory','192m','--pids-limit','12',
                    '--mount','type=bind,src='+start[0]+',dst=/scan,readonly',
                    'mini-nas-storage:direct','timeout','3600','python3','-IB','-c',SCAN,timeout=3620)
        if resolve(q)!=start:raise ValueError()
        state.update(json.loads(raw),status='done',at=int(time.time()))
        cache=STATS/'share-sizes.json'
        try: saved=read(cache)
        except (OSError,ValueError):saved={}
        rows=[r for r in saved.get('rows',[]) if r['revision']==q['revision'] and r['name']!=q['name']]
        atomic(cache,dict(rows=rows+[state]))
    except Exception:
        state['status']='failed'
    finally:
        if lock:lock.close()
    state['at']=int(time.time())
    atomic(OUT,state)

def main():
    os.umask(0o077)
    pool=ThreadPoolExecutor(1)
    prev={};last=0;active={};refresh=0;job=None;seen=None
    try:
        prior=read(OUT)
        if prior.get('status')=='running':atomic(OUT,dict(prior,status='failed'))
        seen=prior.get('id')
    except (ValueError,OSError):pass
    while True:
        start=time.monotonic()
        try:
            if start>=refresh:active=interfaces();refresh=start+20
            cur=counters(command('/usr/sbin/netstat','-ibn'))
            now=time.monotonic()
            links=rates(cur,prev,now-last,active)
            prev,last=cur,now
            # No fsync for transient telemetry on the system SSD.
            tmp=STATS/'.links.next'
            tmp.write_text(json.dumps(dict(at=time.time(),interfaces=links)))
            os.replace(tmp,STATS/'links.json')
        except (OSError,ValueError,sp.SubprocessError):pass
        if job is None or job.done():
            try:
                if REQUEST.is_file() and not REQUEST.is_symlink() and REQUEST.stat().st_size<1024:
                    q=read(REQUEST)
                    if (isinstance(q,dict) and q['id']!=seen and re.fullmatch('[a-f0-9]{32}',q['id']) and
                            type(q['revision']) is int and isinstance(q['name'],str) and -5<=time.time()-q['at']<90):
                        seen=q['id']; job=pool.submit(measure,q)
            except (ValueError,KeyError,TypeError,OSError):pass
        time.sleep(max(.2,2-(time.monotonic()-start)))

if __name__=='__main__':main()
