"""Opt-in, host-only maintenance of the approved data-volume set.

The browser can request a preview, pause or resume. It never supplies device
names, paths, container names, restart policies or launchd labels.
"""
import fcntl
import hashlib
import json
import unicodedata
import os
from pathlib import Path
import plistlib
import re
import subprocess as sp
import time
import uuid

from drive_state import atomic, bound, info, valid_slot
from storage_apply import request, needed, busy_reason, IDLE_SECONDS
from storage_snapshot import refresh_guard
from storage_start import admission, fingerprint


class Blocked(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Blocked(message)


def command(*args, timeout=20):
    return sp.run(args, check=True, timeout=timeout, capture_output=True, text=True).stdout.strip()


def digest(obj):
    return hashlib.sha256(json.dumps(obj,sort_keys=True).encode()).hexdigest()


def within(src, mount):
    # Conservative comparisons on case-insensitive APFS volumes.
    src=unicodedata.normalize('NFC',src).casefold()
    mount=unicodedata.normalize('NFC',mount).casefold()
    return src == mount or src.startswith(mount.rstrip('/')+'/')


def inventory():
    ids=command('docker','ps','-aq','--no-trunc').split()
    if not ids:return []
    # Only project metadata, state and mounts. Never export application env.
    template='[{{json .Id}},{{json .Name}},{{json .Config.Labels}},{{json .Mounts}},{{json .State.Status}},{{json .HostConfig.RestartPolicy}},{{json .HostConfig.AutoRemove}}]'
    rows=[json.loads(line) for line in command('docker','inspect','--type','container','--format',template,*ids).splitlines()]
    volumes={m['Name'] for row in rows for m in row[3] if m['Type']=='volume'}
    options={}
    if volumes:
        for v in json.loads(command('docker','volume','inspect',*sorted(volumes))):
            options[v['Name']]=(v.get('Options') or {}).get('device','')
    items=[]
    for cid,name,labels,mounts,status,restart,auto in rows:
        labels=labels or {}
        sources=[]
        for m in mounts:
            src=m.get('Source','') if m['Type']=='bind' else options.get(m.get('Name'),'')
            if src.startswith('/'):
                source=os.path.normpath(src)
                sources.append(source)
                # macOS synthetic links can alias /Volumes. Only resolve root
                # aliases, never follow arbitrary trees inside a data volume.
                if not source.startswith('/Volumes/') and Path('/'+source.split('/')[1]).is_symlink():
                    sources.append(os.path.realpath(source))
        policy=restart['Name'] or 'no'
        if policy=='on-failure' and restart.get('MaximumRetryCount'):
            policy+=':'+str(restart['MaximumRetryCount'])
        items.append(dict(id=cid,name=name.lstrip('/'),project=labels.get('com.docker.compose.project',''),
                          service=labels.get('com.docker.compose.service',''),
                          deps=[x.split(':')[0] for x in labels.get('com.docker.compose.depends_on','').split(',') if x],
                          status=status,sources=sorted(sources),policy=policy,auto=auto))
    return items


def related(rows, cfg):
    mounts=[os.path.normpath(b['mount']) for b in cfg['bindings'].values()]
    nas=cfg['project']
    direct=set()
    for row in rows:
        for src in row['sources']:
            if any(within(src,m) for m in mounts):
                require(row['project']!=nas or row['service']=='files','有管理基础服务使用数据盘，不能安全暂停')
                direct.add(row['id'])
            elif any(within(m,src) for m in mounts) and row['status']=='running':
                raise Blocked('有容器挂载数据盘的上级目录，请先移除该映射')
    groups={r['project'] for r in rows if r['id'] in direct and r['project'] not in ('',nas)}
    selected=[r for r in rows if r['id'] in direct or r['project'] in groups]
    # Dependencies first on start, consumers first on shutdown.
    result=[]
    while selected:
        candidates=[r for r in selected if not any(r['project'] and r['project']==d['project']
                    and d['service'] in r['deps'] for d in selected)]
        require(candidates,'容器依赖存在循环，未能确定顺序')
        row=min(candidates,key=lambda r:(r['project']==nas,r['name']))
        result.append(row)
        selected.remove(row)
    return result


def agent_path(label):
    require(re.fullmatch(r'[A-Za-z0-9_.-]{1,128}',label),'无效的主机服务')
    return Path.home()/'Library/LaunchAgents'/(label+'.plist')


def target(label=''):
    return 'gui/'+str(os.getuid())+('/'+label if label else '')


def loaded(label):
    return sp.run(['/bin/launchctl','print',target(label)],capture_output=True,timeout=5).returncode==0


def agents(options):
    result=[]
    for entry in options.get('agents',[]):
        label=entry['label']
        p=agent_path(label)
        if not loaded(label):continue
        require(p.is_file() and not p.is_symlink() and plistlib.loads(p.read_bytes())['Label']==label,
                '主机服务配置已更改，请先核对')
        cfg=plistlib.loads(p.read_bytes())
        result.append(dict(label=label,name=entry['name'],hash=hashlib.sha256(p.read_bytes()).hexdigest(),
                           persistent=bool(cfg.get('KeepAlive'))))
    return result


def agent_action(agent,start):
    name=agent['label']
    job=target(name)
    path=agent_path(name)
    require(hashlib.sha256(path.read_bytes()).hexdigest()==agent['hash'],'主机服务配置已变化，请先核对')
    if start:
        command('/bin/launchctl','enable',job)
        if not loaded(name):command('/bin/launchctl','bootstrap',target(),str(path))
        require(loaded(name),'主机服务尚未恢复')
        if agent['persistent']:
            for _ in range(15):
                if 'state = running' in command('/bin/launchctl','print',job):break
                time.sleep(1)
            else:raise Blocked('主机服务启动失败，请检查运行日志')
    else:
        command('/bin/launchctl','disable',job)
        if loaded(name):command('/bin/launchctl','bootout',job,timeout=60)
        require(not loaded(name),'主机服务未能停止')


def volume(identity):
    try:
        ref=str(uuid.UUID(identity['uuid']))
        v=info(ref)
        require(uuid.UUID(v['VolumeUUID'])==uuid.UUID(ref) and v.get('Internal') is False
                and v.get('FilesystemType')=='apfs' and re.fullmatch(r'disk[0-9]+s[0-9]+',v['DeviceIdentifier'])
                and v.get('MountPoint','') in ('',identity['mount']),'数据卷身份或挂载位置不匹配')
        return v
    except (OSError,sp.SubprocessError,ValueError,KeyError,plistlib.InvalidFileException):
        raise Blocked('找不到原数据卷，请确认硬盘已连接并已解锁') from None


def switch_volume(identity,mount):
    v=volume(identity)
    if bool(v.get('MountPoint'))==mount:return
    try:
        command('/usr/sbin/diskutil','mount' if mount else 'unmount',v['DeviceIdentifier'],timeout=60)
    except (OSError,sp.SubprocessError):
        raise Blocked('挂载失败，请检查原卷及挂载位置' if mount else '无法卸载，可能有其他程序占用硬盘，未强制卸载') from None
    require(bool(volume(identity).get('MountPoint'))==mount,'数据卷状态未按预期改变')


def ready(cid):
    # Wait only for configured Docker health checks.
    until=time.monotonic()+150
    while True:
        state=command('docker','inspect','--type','container','-f',
            '{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}',cid)
        if state in ('running:','running:healthy'):return
        require(state=='running:starting' and time.monotonic()<until,'容器未通过启动检查')
        time.sleep(2)


def work_clear(root):
    now=time.time()
    for req,out,stamp,ttl in [('size-request.json','stats/usage.json','at',90),
                               ('files-request.json','storage-runtime/last-backup.json','time',600)]:
        q=request(root/'data'/req)
        state=request(root/out)
        if not q:continue
        if q.get('id')==state.get('id'):
            require(state.get('status',state.get('state'))!='running','目录统计或备份正在执行')
        else:require(now-q[stamp]>ttl,'还有未完成的目录统计或备份请求')


class Controller:
    def __init__(self,ctl,cfg,options,q):
        self.ctl,self.cfg,self.options,self.q=ctl,cfg,options,q
        self.root,self.run=ctl.ROOT,ctl.RUN
        self.journal=self.run/'mount-pause.json'
        self.out=self.root/'stats/mount-control.json'
        self.plan=None
        self.rows=[]
        self.jobs=[]

    def report(self,state,message,**more):
        atomic(self.out,dict(id=self.q['id'],state=state,message=message,at=int(time.time()),
               action=self.q['action'],held=self.journal.exists(),
               containers=[r['name'] for r in self.rows if r['status']=='running'],
               affected=[r['name'] for r in self.rows],
               agents=[a['name'] for a in self.jobs],**more))

    def checkpoint(self):
        atomic(self.journal,self.plan)

    def verify(self):
        cfg=self.cfg
        binding=request(self.run/'policy/bindings.json')
        require(binding['planHash']==hashlib.sha256((self.root/'data/shares.json').read_bytes()).hexdigest()
                and binding['approvedRevision']==self.q['revision'],'目录策略已变化，请刷新')
        require(binding['stateRef']==self.ctl.state_ref(cfg['project']),'文件服务状态卷不匹配')
        disks=bound(cfg['bindings'])
        require(all(d.get('online') for d in disks.values()),'原数据盘尚未全部上线')
        approved={k:cfg['bindings'][k] for k in binding['volumes']}
        require(set(approved)==set(cfg['bindings']),'存在尚未纳入共享策略的磁盘，请在主机核对')
        guard=refresh_guard(self.root,cfg['bindings'],disks)
        admission(cfg,binding,guard)
        actual=fingerprint(self.run)
        desired=request(self.run/'desired.json').get('approval')
        require(not desired or desired==actual,'共享目录标识变化，已保持停止')
        if self.plan:
            require(actual==self.plan['fingerprint'],'共享目录标识变化，已保持停止')
        return actual

    def discover(self):
        self.rows=related(inventory(),self.cfg)
        self.jobs=agents(self.options)
        for row in self.rows:
            require(row['status'] in ('running','exited','created') and not row['auto'],
                    '相关容器正在重启、暂停或为临时任务，请稍后重试')
            require(re.fullmatch(r'[0-9a-f]{64}',row['id']) and
                    re.fullmatch(r'no|always|unless-stopped|on-failure(:[0-9]+)?',row['policy']),'不支持的容器配置')
        return digest([self.cfg['bindings'],self.rows,self.jobs])

    def pause(self,token):
        require(self.q.get('token')==token,'服务列表已变化，请重新预览')
        require(not needed(self.root,self.run),'目录策略有未完成的操作')
        work_clear(self.root)
        job=request(self.root/'stats/host.json').get('storage',{}).get('check')
        require(not job or job.get('state') not in ('running','stale'),'验盘任务尚未结束')
        self.report('busy','正在核对磁盘身份和 SMB 活动')
        pin=self.verify()
        if any(r['project']==self.cfg['project'] and r['service']=='files' and r['status']=='running' for r in self.rows):
            reason=busy_reason(self.ctl,self.cfg)
            if reason and (self.run/'smb-idle.json').exists():
                time.sleep(IDLE_SECONDS)
                reason=busy_reason(self.ctl,self.cfg)
            require(not reason,'SMB 仍有打开的文件或传输活动，请结束占用后重试')
        require(self.discover()==token,'服务列表已变化，请重新预览')
        self.plan=dict(bindings=digest(self.cfg['bindings']),fingerprint=pin,rows=self.rows,
                       agents=self.jobs,stopped=[],disabled=[],changed=[],revision=self.q['revision'])
        self.checkpoint()
        try:
            for job in self.jobs:
                self.report('busy','停止主机服务 · '+job['name'])
                self.plan['disabled'].append(job['label']);self.checkpoint()
                agent_action(job,False)
            for row in reversed(self.rows):
                cid=row['id']
                if row['policy']=='always':
                    self.plan['changed'].append(cid);self.checkpoint()
                    command('docker','update','--restart=no',cid)
                if row['status']!='running':continue
                self.report('busy','正在正常停止 · '+row['name'])
                self.plan['stopped'].append(cid);self.checkpoint()
                # Never escalate a slow graceful stop to SIGKILL.
                command('docker','stop','--time','-1',cid,timeout=150)
            self.report('busy','正在检查占用并卸载数据卷')
            active=related(inventory(),self.cfg)
            require({r['id'] for r in active}=={r['id'] for r in self.rows} and
                    all(r['status'] in ('exited','created') for r in active),'相关容器在暂停期间发生变化')
            for device in self.cfg['bindings'].values():switch_volume(device,False)
            require(all(not volume(device).get('MountPoint') for device in self.cfg['bindings'].values()),
                    '有数据卷重新挂载，已中止暂停')
        except Exception as error:
            try:self.restore()
            except Exception:
                raise Blocked('暂停未完成，部分服务仍停止。请检查数据盘并重试恢复') from None
            raise Blocked((str(error) if isinstance(error,Blocked) else '暂停失败')+'，已恢复原状态') from None
        self.report('paused','已执行卸载，服务保持暂停。重新接入硬盘后请点恢复挂载。')

    def restore(self):
        self.plan=request(self.journal)
        require(self.plan.get('bindings')==digest(self.cfg['bindings']) and
                self.plan.get('revision')==self.q['revision'],'绑定或策略已变化，请在主机核对')
        self.rows,self.jobs=self.plan['rows'],self.plan['agents']
        self.report('busy','正在挂载并核对原数据卷')
        for device in self.cfg['bindings'].values():switch_volume(device,True)
        self.verify()
        current={r['id']:r for r in related(inventory(),self.cfg)}
        # Docker may otherwise silently recreate missing bind sources.
        for row in self.rows:
            if row['id'] not in self.plan['stopped']:continue
            for source in row['sources']:
                for device in self.cfg['bindings'].values():
                    if not within(source,device['mount']):continue
                    p=Path(source)
                    require(p.exists() and p.resolve(strict=True)==p and
                            p.stat().st_dev==Path(device['mount']).stat().st_dev,
                            '容器挂载目录缺失或被替换，已停止恢复')
        require(all(r['id'] in current and r['name']==current[r['id']]['name'] for r in self.rows),
                '容器已删除或被替换，请在主机核对')
        for row in self.rows:
            cid=row['id']
            if cid in self.plan['stopped']:
                self.report('busy','正在恢复 · '+row['name'])
                if current[cid]['status']!='running':
                    require(current[cid]['status']=='exited','容器状态异常，请在主机核对')
                    command('docker','start',cid,timeout=90)
                ready(cid)
            if cid in self.plan['changed']:
                command('docker','update','--restart='+row['policy'],cid)
        for job in reversed(self.jobs):
            if job['label'] in self.plan['disabled']:
                self.report('busy','正在恢复主机服务 · '+job['name'])
                agent_action(job,True)
        self.verify()
        self.journal.unlink()
        self.report('online','原数据卷和暂停前运行的服务已恢复')


def handle(ctl,cfg):
    """Called under the storage controller's launchd job, also on restart."""
    root,run=ctl.ROOT,ctl.RUN
    journal=run/'mount-pause.json'
    options=request(root/'local/mount-control.json')
    if options.get('enabled') is not True:return journal.exists()
    q=request(root/'data/share-apply/mount.json')
    if not q:return journal.exists()
    prior=request(root/'stats/mount-control.json')
    if prior.get('id')==q.get('id') and prior.get('state')!='busy':return journal.exists()
    if not (q.get('action') in ('preview','pause','resume') and
            isinstance(q.get('id'),str) and re.fullmatch('[a-f0-9]{32}',q['id'])):return journal.exists()
    worker=Controller(ctl,cfg,options,q)
    try:
        locks=[]
        for name in ('job.lock','controller.lock','measure.lock'):
            lock=(run/name).open('a');locks.append(lock)
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if prior.get('id')==q['id']:
            if journal.exists():
                saved=request(journal)
                worker.rows=saved['rows'];worker.jobs=saved['agents']
            raise Blocked('上次操作意外中断，请检查状态后重试')
        require(type(q.get('time')) is int and -5<=time.time()-q['time']<120,'请求已过期，未执行')
        require(type(q.get('revision')) is int and q['revision']==request(root/'data/shares.json')['revision'],
                '目录策略已变化，请刷新')
        require(cfg['bindings'] and all(valid_slot(k) for k in cfg['bindings']),'无已绑定的数据盘')
        if q['action']=='resume':
            worker.restore()
        else:
            require(not journal.exists(),'请先恢复挂载')
            token=worker.discover()
            if q['action']=='preview':worker.report('preview','请确认要暂停的服务',token=token)
            else:worker.pause(token)
    except Exception as e:
        worker.report('failed',str(e) if isinstance(e,Blocked) else '操作失败，请检查磁盘、Docker 及主机服务')
    finally:
        for lock in locks:lock.close()
    return True
