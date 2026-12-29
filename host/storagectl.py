#!/usr/bin/env python3
"""Explicit local deployment, never a web-exposed host-command endpoint."""
import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import time
from storage_start import admission, check_roots, remember, resume
import subprocess
import sys
import uuid
from drive_state import ROOT, SLOTS, atomic, info, inspect, bound

CONFIG = ROOT/'local/storage.json'
PLAN = ROOT/'data/shares.json'
RUN = ROOT/'storage-runtime'
POLICY = RUN/'policy'
GUARD = ROOT/'stats/guard'
KEY = ROOT/'secrets/replica.key'


def require(value, msg):
    if not value:
        raise ValueError(msg)


def read(file):
    return json.loads(file.read_text())


def bind(config, slot, path, expected):
    path = Path(path)
    actual = info(path)
    require(str(uuid.UUID(actual['VolumeUUID'])).upper() == expected.upper(), 'verify the volume UUID')
    mapping = dict(mount=str(path), uuid=actual['VolumeUUID'])
    inspect(slot,mapping)
    known=config.setdefault('bindings',{})
    if slot in known:
        require(known[slot]['uuid']==mapping['uuid'],'existing slot belongs to another volume')
    require(all(v['online'] for v in bound({**known,slot:mapping}).values()),'offline or duplicate physical device')
    # No fallback directory on the host. Pin the open mount during creation.
    fd=os.open(path,os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        require(os.fstat(fd).st_dev != path.parent.stat().st_dev, 'missing mount')
        inspect(slot,mapping)
        require(os.fstat(fd).st_dev==path.stat().st_dev,'changed mount')
        if slot not in known:
            os.mkdir('MiniNAS',0o711,dir_fd=fd)
        directory=os.open('MiniNAS',os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
        try:
            require(os.fstat(directory).st_dev==os.fstat(fd).st_dev,'nested mount')
            if slot not in known:
                os.fchmod(directory,0o711)
                mapping['token']=secrets.token_hex(16)
                marker=os.open('.mini-nas-volume',os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600,dir_fd=directory)
                with os.fdopen(marker,'w') as f:
                    f.write(mapping['token'])
                    f.flush()
                    os.fsync(f.fileno())
                os.fsync(directory)
                os.fsync(fd)
            else:
                mapping['token']=known[slot]['token']
                marker=os.open('.mini-nas-volume',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=directory)
                with os.fdopen(marker) as f:
                    require(f.read(64)==mapping['token'],'marker mismatch')
        finally:
            os.close(directory)
    finally:
        os.close(fd)
    known[slot]=mapping
    atomic(CONFIG,config)


def place(rows, available, pinned):
    """Allocate a directory once. A missing pin must never cause rebalancing."""
    result=[]
    reserve=2**30
    seen=set()
    for source in rows:
        row=dict(source)
        name=row['name']
        require(isinstance(name,str) and re.fullmatch(r'[^\W_][\w -]{0,47}',name) and
                len(name.encode())<=80,'invalid name')
        key=name.casefold()
        require(key not in seen,'ambiguous share spelling')
        seen.add(key)
        if key in pinned:
            require(pinned[key].get('name')==name,'share spelling changed or unverified')
        target='cache' if row['mode']=='ssd' else row.get('target','disk1')
        if target=='auto':
            target=pinned.get(key,{}).get('target')
            if target is None:
                candidates=[k for k in ('disk1','disk2') if available.get(k,{}).get('online')]
                require(candidates,'no data volume')
                target=max(candidates,key=lambda k:available[k]['free'])
            require(target!='cache','manual migration required')
        require(target in SLOTS,'invalid slot')
        row['target']=target
        second=None
        if row.get('replica'):
            choices=[k for k in ('disk1','disk2') if k!=target and available.get(k,{}).get('online')]
            require(choices,'independent backup disk required')
            second=pinned.get(key,{}).get('secondary') or max(choices,key=lambda k:available[k]['free'])
            require(second in choices,'secondary unavailable')
            row['secondary']=second
        for k in {target,second,'cache' if row['mode']=='stage' else None}-{None}:
            require(available.get(k,{}).get('online') and available[k]['free']>reserve,'offline or low space: '+k)
        entry=dict(name=name,target=target,mode=row['mode'],secondary=second or pinned.get(key,{}).get('secondary'))
        if key in pinned:
            old=pinned[key]
            require(all(old[k]==entry[k] for k in ('mode','target')),'existing layout requires explicit data migration')
        pinned[key]=entry
        result.append(row)
    return result


def command(config, action, *args):
    return ['docker','compose','-p',config['project'],'-f',str(RUN/'files.json'),action,*args]


def manifest(cfg, slots, use_view, replicas, *, isolated=False):
    def mount(source,target,ro=False):
        source=str(source)
        require('$' not in source,'unsupported path')
        return dict(type='bind',source=source,target=target,read_only=ro,bind={'create_host_path':False})
    common=[mount(POLICY,'/policy',True),mount(GUARD,'/guard',True),
            mount(ROOT/'app'/ 'shares.mjs','/app/shares.mjs',True),
            mount(ROOT/'app'/ 'state.mjs','/app/state.mjs',True),
            mount(ROOT/'app'/ 'policy.mjs','/app/policy.mjs',True),
            dict(type='volume',source='file_state',target='/work')]
    for k in sorted(slots):
        common.append(mount(Path(cfg['bindings'][k]['mount'])/'MiniNAS','/volumes/'+k))
    names=cfg.get('tierNameHints',False)
    require(type(names) is bool,'invalid tierNameHints')
    target='runtime-names' if names else 'runtime'
    base=dict(image='mini-nas-storage:'+target,build=dict(context=str(ROOT/'storage'),target=target),
              init=True,mem_limit='768m',pids_limit=180,security_opt=['no-new-privileges:true'],
              labels={'mini-nas.protected':'true','dev.orbstack.domains':''},restart='no',
              tmpfs=['/run/samba','/tmp'])
    ports=[]
    for raw in cfg['addresses']:
        ip=ipaddress.IPv4Address(raw)
        require(any(ip in ipaddress.ip_network(n) for n in
                    ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','100.64.0.0/10','127.0.0.0/8')),'local addresses only')
        ports.append(str(ip)+':445:445/tcp')
    require(ports and len(set(ports))==len(ports),'invalid local bindings')
    smb=dict(base,volumes=common+[dict(type='volume',source='credentials',target='/var/lib/samba'),
             mount(ROOT/'accounts/smb.conf','/etc/samba/smb.conf',True)],ports=ports,
             command=['sh','-ec','exec 9>/work/write.lock; flock -n 9; exec node /storage/storage.mjs'],
             stop_grace_period='45s',
             environment={'STORAGE_PROFILE':'approved','UNIFIED_VIEW':'1' if use_view else '0'},
             networks=['files_only'],healthcheck={'test':['CMD','smbcontrol','smbd','ping'],'interval':'15s','timeout':'5s','retries':3,'start_period':'240s'})
    views=int(cfg.get('_viewCount',0))
    if views:
        smb.update(pids_limit=180+12*views,mem_limit=str(768+16*views)+'m')
    if slots:
        smb.update(devices=['/dev/fuse'],cap_add=['SYS_ADMIN'])
    worker=dict(base,network_mode='none',read_only=True,
                volumes=common+([mount(KEY,'/key/password',True)] if replicas else []),
                entrypoint=['flock','-n','/work/write.lock','python3','-B','/storage/maintenance.py'],
                profiles=['maintenance'])
    if isolated:
        smb.pop('ports')
        network={'internal':True}
    else:
        # Internal Docker networks suppress host port forwarding. Use a
        # dedicated bridge without outbound IP masquerading for SMB only.
        network={'name':cfg['project']+'_smb_access','driver':'bridge',
                 'driver_opts':{'com.docker.network.bridge.enable_ip_masquerade':'false'}}
    return dict(services={'files':smb,'maintenance':worker},networks={'files_only':network},
                volumes={'credentials':{'external':True,'name':cfg['project']+'_samba'},'file_state':{'external':True,'name':cfg['project']+'_file_state'}})


def verify_ports(cfg):
    spec=read(RUN/'files.json')
    if spec['networks']['files_only'].get('internal') and not spec['services']['files'].get('ports'):
        return  # Offline fixtures have no published endpoints.
    container=subprocess.check_output(command(cfg,'ps','-q','files'),timeout=10,text=True).strip()
    require(container,'SMB port unavailable')
    bound=json.loads(subprocess.check_output(['docker','inspect','--format','{{json .NetworkSettings.Ports}}',container],
                                             timeout=10)) or {}
    endpoints={(p.get('HostIp'),p.get('HostPort')) for p in bound.get('445/tcp') or []}
    require(endpoints=={(ip,'445') for ip in cfg['addresses']},'SMB port mapping mismatch')
    for attempt in range(5):
        try:
            for ip in cfg['addresses']:
                with socket.create_connection((ip,445),timeout=2):pass
            return
        except OSError:
            if attempt==4:raise ValueError('SMB port unavailable')
            time.sleep(1)


def state_ref(project, fresh=False):
    """Compose must never recreate a lost journal volume during recovery."""
    name=project+'_file_state'
    if fresh:
        # A fresh installation cannot inherit a previous project's state.
        nonce=secrets.token_hex(32)
        subprocess.run(['docker','volume','create','--label','mini-nas.state='+nonce,name],
                       stdout=subprocess.DEVNULL,check=True)
    meta=json.loads(subprocess.check_output(['docker','volume','inspect',name]))[0]
    label=(meta.get('Labels') or {}).get('mini-nas.state')
    require(meta['Name']==name and meta.get('CreatedAt'),'unidentified file_state volume')
    if fresh:
        require(label==nonce,'pre-existing state volume; restore its approved policy')
    return hashlib.sha256(json.dumps([name,meta['CreatedAt'],label]).encode()).hexdigest()


def build_approval(cfg, revision, raw, *, web=False):
    plan=json.loads(raw)
    require(plan['revision']==revision,'policy changed')
    ids=cfg['bindings']
    current=bound(ids)
    previous=read(POLICY/'bindings.json') if (POLICY/'bindings.json').exists() else {}
    pins=previous.get('pins',{})
    if previous:
        for old in read(POLICY/'shares.json')['shares']:
            key=old['name'].casefold()
            require(key in pins,'incomplete placement history')
            pins[key].setdefault('name',old['name'])
    else:
        require(not (RUN/'files.json').exists() and not (POLICY/'shares.json').exists(),
                'missing prior approval')
    # Preserve the identity and placement of directories initialized by an
    # unsuccessful web change. A retry must not adopt an unrelated folder.
    reserved=read(RUN/'web-reserved.json') if (RUN/'web-reserved.json').exists() else {}
    for key,pin in reserved.get('pins',{}).items():
        pins.setdefault(key,pin)
    known=set(pins)
    plan['shares']=place(plan['shares'],current,pins)
    require(plan['shares'] or (web and previous),'empty plan')
    unused={}
    slots=set() if plan['shares'] else set(previous['uuids'])
    for r in plan['shares']:
        slots.add(r['target'])
        if r['mode']=='stage': slots.add('cache')
        if r.get('replica'): slots.add(r['secondary'])
        if r['name'].casefold() not in known:
            for k in ([r['target'],'cache'] if r['mode']=='stage' else [r['target']]):
                unused.setdefault(k,[]).append(r['name'])
    check_roots(cfg,slots,unused,probe=bound)
    settings=read(ROOT/'local/console.json')
    if (ROOT/'data/settings.json').is_file():
        settings.update(read(ROOT/'data/settings.json'))
    from zoneinfo import ZoneInfo
    ZoneInfo(settings['timeZone'])
    cap=settings['cacheGiB']
    require(type(cap) is int and 0<cap<=read(ROOT/'local/console.json')['cacheGiB'],'invalid cache limit')
    require(sum(row['size'] for row in plan['shares'])<=cap,'invalid cache limit')
    binding=dict(approvedRevision=revision,pins=pins,planHash=hashlib.sha256(raw).hexdigest(),
                 cacheGiB=cap,timeZone=settings['timeZone'],volumes={k:ids[k]['token'] for k in slots},
                 uuids={k:ids[k]['uuid'] for k in slots})
    rate=cfg.get('moveMiB',64)
    require(type(rate) is int and 1<=rate<=1024,'invalid moveMiB')
    binding['moveMiB']=rate
    default_driver=previous.get('stageDriver','unionfs') if previous else 'tierfs'
    driver=cfg.get('stageDriver',default_driver)
    require(driver in ('tierfs','unionfs'),'invalid stageDriver')
    telemetry=cfg.get('tierTelemetry',True)
    require(type(telemetry) is bool,'invalid tierTelemetry')
    idle=cfg.get('settleSeconds',600)
    require(type(idle) is int and 1<=idle<=86400,'invalid online idle time')
    binding.update(stageDriver=driver,tierTelemetry=telemetry,settleSeconds=idle)
    replica=any(r.get('replica') for r in plan['shares'])
    if replica:
        require(KEY.is_file() and not KEY.is_symlink() and not KEY.stat().st_mode & 0o077 and
                KEY.stat().st_size>=32,'provide private secrets/replica.key and keep another copy offline')
    spec=manifest(dict(cfg,_viewCount=sum(bool(r['exportSMB']) for r in plan['shares'])),slots,any(r['mode']=='stage' and r['exportSMB'] for r in plan['shares']),replica)
    ref=state_ref(cfg['project'],fresh=not previous and not reserved)
    require(previous.get('stateRef',ref)==ref and reserved.get('stateRef',ref)==ref,
            'state volume replaced')
    binding['stateRef']=ref
    from app_views import extend
    extend(ROOT,plan,binding,spec)
    return plan,binding,spec


def publish(plan,binding,spec):
    remember(RUN, False)
    atomic(POLICY/'shares.json',plan)
    atomic(POLICY/'bindings.json',binding)
    atomic(RUN/'files.json',spec)


def approve(cfg, revision):
    plan,binding,spec=build_approval(cfg,revision,PLAN.read_bytes())
    publish(plan,binding,spec)
    print('Approved',revision,{r['name']:(r['target'],r.get('secondary')) for r in plan['shares']})


def metrics(cfg):
    """Read the last snapshot in the approved running container. No mount or flush."""
    if not (RUN/'files.json').is_file():
        return {'status':'not-approved'}
    if not read(POLICY/'bindings.json').get('tierTelemetry'):
        return {'status':'disabled'}
    if not subprocess.check_output(command(cfg,'ps','-q','files'),timeout=10).strip():
        return {'status':'stopped'}
    raw=subprocess.check_output(command(cfg,'exec','-T','files','python3','-B','-c',"""
import hashlib,json,os,stat
from pathlib import Path
results={}
for name in json.loads(Path('/run/samba/published.json').read_text()):
    key=hashlib.sha256(name.encode()).hexdigest()
    if not Path('/run/samba/tier-'+key).is_mount():continue
    path=Path('/work/tierfs-'+key)/'metrics.json'
    try:
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    except FileNotFoundError:
        results[name]=None
        continue
    with os.fdopen(fd,'rb') as f:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size>=768:
            raise ValueError('invalid snapshot')
        sample=json.loads(f.read(768))
    fields='version at reads writes written attributes lists open direct moves moved skipped errors sealed'
    results[name]={k:v for k,v in sample.items() if k in fields.split() and type(v) is int}
print(json.dumps(results))
"""),timeout=15)
    return {'status':'running','snapshots':json.loads(raw)}


def cli():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    sub=parser.add_subparsers(dest='action',required=True)
    bindcmd=sub.add_parser('bind')
    bindcmd.add_argument('slot',choices=SLOTS)
    bindcmd.add_argument('path')
    bindcmd.add_argument('uuid')
    for k in ['status','metrics','start','stop','maintain','recover','tick','apply-web','serve-web']:sub.add_parser(k)
    sub.add_parser('approve').add_argument('revision',type=int)
    sub.add_parser('backup').add_argument('--name')
    for action in ('verify-write','verify-upload'):
        check=sub.add_parser(action)
        for field in ['name','slot','relative','sha256']:check.add_argument(field)
        if action=='verify-upload':check.add_argument('bytes',type=int)
    sub.add_parser('move-online')
    for k in ['versions','restore']:
        cmd=sub.add_parser(k)
        cmd.add_argument('slot',choices=SLOTS[:2])
        if k=='restore':cmd.add_argument('snapshot')
    args=parser.parse_args()
    cfg=read(CONFIG) if CONFIG.exists() else {}
    action=args.action
    if action=='metrics':
        print(json.dumps(metrics(cfg),indent=2,ensure_ascii=False))
        return
    if action=='status':
        print(json.dumps(bound(cfg.get('bindings',{})),indent=2))
        return
    if action=='serve-web':
        if cfg.get('webApply') is not True:return
        from storage_apply import serve
        serve(ROOT,RUN)
        return
    if action=='apply-web':
        if cfg.get('webApply') is not True:return
        from storage_apply import needed, process
        if not needed(ROOT,RUN):return
    if action=='tick' and cfg.get('webApply') is True and not (RUN/'files.json').exists():
        return
    RUN.mkdir(exist_ok=True,mode=0o700)
    # Only stop may interrupt the long online phase. Keep all other jobs,
    # especially approval and offline maintenance, serialized throughout.
    if action!='stop':
        job_lock=(RUN/'job.lock').open('a')
        try:
            fcntl.flock(job_lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            if action=='apply-web':return
            raise
    lock=(RUN/'controller.lock').open('a')
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    if action=='bind':
        bind(cfg,args.slot,args.path,args.uuid)
        return
    require(re.fullmatch('[a-z0-9][a-z0-9_-]{0,60}',cfg['project']),'invalid project')
    if action=='apply-web':
        process(sys.modules[__name__],cfg)
        return
    require(action=='stop' or not ((RUN/'web-switch.json').exists() or
            (POLICY/'local-add.json').exists()),'unresolved share change')
    def run(*cmd, capture=False):
        a=command(cfg,*cmd)
        if capture:return subprocess.check_output(a,text=True).strip()
        subprocess.run(a,check=True)
    def worker(*cmd):run('run','--no-deps','--rm','maintenance',*cmd)
    from app_views import active,start_views,stop_views,service
    ctl=sys.modules[__name__]
    if action=='stop':
        remember(RUN, False)
        run('stop','files')
        stop_views(ctl,cfg)
        return
    if action=='approve':
        if (RUN/'files.json').exists():
            require(not run('ps','-q','files',*active(ctl),capture=True),'stop file service before approving')
        approve(cfg,args.revision)
        return
    binding=read(POLICY/'bindings.json')
    require(binding.get('stateRef'),'re-approve storage to pin the original state volume')
    require(binding['stateRef']==state_ref(cfg['project']),'state volume replaced')
    require(binding['planHash']==hashlib.sha256(PLAN.read_bytes()).hexdigest(),'plan changed')
    current=bound(cfg['bindings'])
    for k,identity in binding['uuids'].items():
        require(cfg['bindings'][k]['uuid']==identity and current[k]['online'],'missing volume: '+k)
    if action in ('verify-write','verify-upload'):
        require(not run('ps','-q','files',*active(ctl),capture=True),'stop SMB and storage views first')
        extra=[str(args.bytes)] if action=='verify-upload' else []
        worker(action,args.name,args.slot,args.relative,args.sha256,*extra)
        return
    if action in ('versions','restore'):
        require(not run('ps','-q','files',capture=True),'stop SMB before version maintenance')
        worker(action,args.slot,*([args.snapshot] if action=='restore' else []))
        return
    def verify():
        require(binding['planHash']==hashlib.sha256(PLAN.read_bytes()).hexdigest(),'plan changed during operation')
        admission(cfg,binding,read(GUARD/'check.json'))
    def start():
        verify()
        try:
            run('up','--no-build','--pull','never','-d','--wait','--wait-timeout','300','--no-deps','--force-recreate','files')
            verify()
            verify_ports(cfg)
        except Exception:
            run('stop','files')
            raise
    if action in ('start','recover'):
        require(not run('ps','-q','files',capture=True),'already running')
        remember(RUN, False)
        if action=='start':
            run('build','files')
            verify()
        else:
            verify()
            worker('reconcile')
        worker('prepare' if action=='start' else 'verify-ready')
        start_views(ctl,cfg)
        if any(r['exportSMB'] for r in read(POLICY/'shares.json')['shares']):
            start()
        remember(RUN, cfg.get('autoRecover') is True)
        return
    running=run('ps','-q','files',capture=True)
    rows=read(POLICY/'shares.json')['shares']
    views=active(ctl)
    published=bool(views and run('ps','-q',*views,capture=True))
    def backup(name=None):
        require(any(r.get('replica') and (not name or r['name']==name) for r in rows),
                'no approved backup selection')
        if running:
            from storage_apply import busy_reason, IDLE_SECONDS
            reason=busy_reason(ctl,cfg)
            if reason and (RUN/'smb-idle.json').exists():
                time.sleep(IDLE_SECONDS)
                reason=busy_reason(ctl,cfg)
            require(not reason, reason)
            run('stop','files')
        if published:stop_views(ctl,cfg)
        try:
            worker('backup',*([name] if name else []))
        finally:
            if published:start_views(ctl,cfg)
            if running:start()
    if action=='backup':
        backup(args.name)
        return
    if action=='tick':
        if cfg.get('autoRecover') is True and any(r['exportSMB'] for r in rows):
            verify()
            def guarded_start():
                # Do not create vanished folders or erase ambiguous copies.
                if not published:
                    worker('verify-ready')
                start_views(ctl,cfg)
                start()
            if resume(RUN, bool(running), guarded_start):
                return
        from storage_jobs import execute_request
        if execute_request(ROOT,binding['approvedRevision'],backup):
            return
    if action in ('tick','move-online'):
        from datetime import datetime
        from zoneinfo import ZoneInfo
        # One bounded, aggregate-only sample from the shared state volume.
        # Never open the contents of a data volume to paint the dashboard.
        if binding.get('stageDriver')=='tierfs' and (running or published):
            try:
                owner='files' if running else next(v for v in views if run('ps','-q',v,capture=True))
                data=subprocess.check_output(command(cfg,'exec','-T',owner,'python3','-B',
                    '/storage/upload_state.py'),timeout=12,text=True,stderr=subprocess.DEVNULL)
                alerts=json.loads(data)
                require(isinstance(alerts,dict),'invalid upload status')
                atomic(RUN/'uploads.json',dict(at=int(time.time()),planHash=binding['planHash'],alerts=alerts))
            except (ValueError,RuntimeError,OSError,StopIteration,subprocess.SubprocessError):
                print('Upload status unavailable',file=sys.stderr)
        now=datetime.now(ZoneInfo(binding['timeZone']))
        eligible=[r for r in rows if r['mode']=='stage' and (r['exportSMB'] or r.get('dockerAccess'))]
        if not eligible or (action=='tick' and not any(r['hour']<=now.hour for r in eligible)):
            return
        workers={service(r['name']) if r.get('dockerAccess') else 'files' for r in eligible}
        fcntl.flock(lock,fcntl.LOCK_UN)
        result={}
        for name in sorted(workers):
            raw=run('exec','-T',name,'python3','-B','/storage/online.py',
                    'tick' if action=='tick' else 'now',capture=True)
            result.update(json.loads(raw))
        if not result:return
        atomic(RUN/'last-move.json',dict(at=int(now.timestamp()),revision=binding["approvedRevision"],result=result))
        print(json.dumps(result,ensure_ascii=False))
        return
    require(action=='maintain','unknown action')
    if running:run('stop','files')
    if published:stop_views(ctl,cfg)
    try:
        worker('maintain')
    finally:
        if running or published:
            verify()
            worker('reconcile')
            if published:start_views(ctl,cfg)
            if running:start()


if __name__=='__main__':
    cli()
