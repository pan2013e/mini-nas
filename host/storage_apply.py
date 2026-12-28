"""Single-purpose user LaunchAgent for confirmed share policies. No web shell."""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time

from drive_state import atomic
from storage_start import remember

PENDING={'checking','waiting','switching','restoring','interrupted'}
TERMINAL={'done','failed','cancelled','expired','partial'}


def request(path):
    try:fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    except FileNotFoundError:return {}
    with os.fdopen(fd,'rb') as stream:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size>262144:
            raise ValueError('invalid request file')
        obj=json.loads(stream.read(262145))
    if not isinstance(obj,dict):raise ValueError('invalid request')
    return obj


def paths(root):
    return root/'data/share-apply/request.json',root/'stats/share-apply.json'


def needed(root,run):
    if (run/'web-switch.json').exists():return True
    inbox,out=paths(root)
    q=request(inbox)
    if not q:return False
    previous=request(out)
    return q.get('id')!=previous.get('id') or previous.get('state') not in TERMINAL


def serve(root,run):
    """One login job for request events plus the original five-minute maintenance."""
    def call(action):
        subprocess.run([sys.executable,'-B',str(root/'host/storagectl.py'),action],check=True)
    if needed(root,run):
        inbox,out=paths(root)
        before=request(inbox)
        try:
            call('apply-web')
        except (subprocess.CalledProcessError,OSError):
            # A child may fail before reaching process(). Don't leave a
            # permanently queued request or overwrite a cutover's journal.
            if not (run/'web-switch.json').exists() and request(inbox)==before:
                previous=request(out)
                if previous.get('id')!=before.get('id') or previous.get('state') not in TERMINAL:
                    atomic(out,dict(id=before.get('id'),at=int(time.time()),state='failed',
                                    message='存储任务未能启动，请检查本机服务后重试。'))
            raise
        if needed(root,run) and request(paths(root)[1]).get('state')!='waiting':return
    if not (run/'files.json').is_file():return
    marker=run/'web-tick.json'
    now=int(time.time())
    if 0<=now-request(marker).get('at',0)<300:return
    atomic(marker,dict(at=now))
    call('tick')


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def contents(path):
    return path.read_bytes() if path.exists() else b''


def put(path,raw):
    # Restore the exact bytes, since the active lease is bound to their hash.
    if raw:
        path.parent.mkdir(mode=0o700,exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as tmp:
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name,path)
    else:
        path.unlink(missing_ok=True)
    if path.parent.exists():
        fd=os.open(path.parent,os.O_DIRECTORY|os.O_RDONLY)
        try:os.fsync(fd)
        finally:os.close(fd)


def validate(ctl,q,old):
    # Re-run the canonical schema before using any field for path placement.
    obj=q['plan']
    prior=json.loads(old) if old else dict(revision=0,shares=[])
    ctl.require(q['base']==digest(old) and type(obj['revision']) is int and
                obj['revision']==prior['revision']+1,'stale request')
    ctl.require(set(obj)=={'revision','shares'} and isinstance(obj['shares'],list),'bad proposal')
    code="""
import { validate } from './app/shares.mjs';
import fs from 'node:fs';
const plan=JSON.parse(fs.readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(validate(plan.shares,Number(process.argv[1]))));
"""
    settings=ctl.read(ctl.ROOT/'local/console.json')
    if (ctl.ROOT/'data/settings.json').is_file():
        settings.update(ctl.read(ctl.ROOT/'data/settings.json'))
    rows=subprocess.check_output(['node','--input-type=module','-e',code,str(settings['cacheGiB'])],
        input=json.dumps(obj).encode(),cwd=ctl.ROOT,stderr=subprocess.DEVNULL,timeout=10)
    ctl.require(json.loads(rows)==obj['shares'],'bad proposal')
    return json.dumps(dict(revision=obj['revision'],shares=json.loads(rows)),ensure_ascii=False).encode()


def verify(ctl,cfg,binding):
    ctl.require(binding['stateRef']==ctl.state_ref(cfg['project']),'state volume replaced')
    ctl.require(digest(contents(ctl.PLAN))==binding['planHash'],'stale request')
    # Recheck the actual volumes and regenerate the lease for this exact
    # revision now. The normal host sampler continues refreshing it.
    from storage_snapshot import refresh_guard
    guard=refresh_guard(ctl.ROOT,cfg['bindings'],ctl.bound(cfg['bindings']))
    ctl.admission(cfg,binding,guard)


def run(ctl,cfg,*args,timeout=60):
    return subprocess.check_output(ctl.command(cfg,*args),text=True,timeout=timeout,
                                   stderr=subprocess.DEVNULL).strip()


def running(ctl,cfg):
    return (ctl.RUN/'files.json').exists() and bool(run(ctl,cfg,'ps','-q','files'))


def occupied(ctl,cfg):
    status=json.loads(run(ctl,cfg,'exec','-T','files','smbstatus',
                          '-s','/run/samba/verified.conf','--json',timeout=12))
    # Unknown formats never constitute an idle service.
    return any(status.get(k)!={} for k in ('sessions','open_files','tcons'))


def start(ctl,cfg,plan,binding,prepare):
    verify(ctl,cfg,binding)
    if not plan['shares']:return []
    run(ctl,cfg,'run','--rm','-T','--no-deps','--pull','never','maintenance',
        'prepare' if prepare else 'verify-ready',timeout=180)
    if not any(r['exportSMB'] for r in plan['shares']):return []
    verify(ctl,cfg,binding)
    run(ctl,cfg,'up','--no-build','--pull','never','-d','--wait','--wait-timeout','300',
        '--no-deps','--force-recreate','files',timeout=340)
    verify(ctl,cfg,binding)
    ctl.verify_ports(cfg)
    result=json.loads(run(ctl,cfg,'exec','-T','files','cat','/run/samba/published.json'))
    ctl.require(isinstance(result,list) and result and all(isinstance(n,str) for n in result),
                'publication unavailable')
    return result


def message(error):
    if isinstance(error,PermissionError):
        return 'Mac 拒绝访问存储目录，请检查可移动宗卷权限。'
    reason=str(error) if isinstance(error,ValueError) else ''
    for text,note in [
        ('stale request','当前版本已改变，请刷新后重试。'),
        ('offline or low space','目标卷离线或可用空间不足，请检查磁盘。'),
        ('no data volume','没有可用的数据盘。'),
        ('independent backup','需要另一块在线数据盘才能启用目录备份。'),
        ('replica.key','缺少有效的本机目录备份密钥。'),
        ('spelling','不能只改变目录名的大小写。'),
        ('existing layout','已固定的存储模式或磁盘需要独立迁移。'),
        ('untracked existing','磁盘上已有同名目录，未自动接管。'),
        ('state volume','文件状态卷身份异常，已停止应用。'),
        ('container marker','OrbStack 无法核对存储目录，请检查磁盘和卷访问权限。'),
        ('marker','卷标记核验失败，请检查原卷。'),
        ('SMB port','SMB 端口未就绪，检查绑定地址和端口占用。'),
        ('not ready','主机采样未就绪，请稍后重试。'),
        ('image unavailable','本机缺少已部署的文件服务镜像。')]:
        if text in reason:return note
    return '未通过本机策略、存储或文件服务检查。请检查绑定、空间和有效账号后重试。'


def runtime_image(cfg):
    return 'mini-nas-storage:runtime'+('-names' if cfg.get('tierNameHints') else '')


def process(ctl,cfg):
    inbox,out=paths(ctl.ROOT)
    txn=ctl.RUN/'web-switch.json'
    config=[ctl.PLAN,ctl.POLICY/'shares.json',ctl.POLICY/'bindings.json',
            ctl.RUN/'files.json',ctl.RUN/'desired.json']
    q=ctl.read(txn)['request'] if txn.exists() else request(inbox)
    key=q.get('id')
    if not isinstance(key,str) or not re.fullmatch('[0-9a-f]{32}',key):return
    old_status=request(out)
    signature=digest(json.dumps(q,sort_keys=True).encode())
    def mark(state,text,published=None):
        atomic(out,dict(id=key,at=int(time.time()),state=state,message=text,published=published or [],signature=signature))
    def cancelled():
        return request(inbox.with_name('cancel.json')).get('id')==key
    def rollback(reason):
        mark('restoring','正在恢复上一次配置。')
        try:
            saved=ctl.read(txn)
            original=saved['original']
            if running(ctl,cfg):
                if contents(ctl.PLAN).decode()==original[0] and saved['running']:
                    mark('failed',reason+' 原服务仍在运行。')
                    put(txn,b'')
                    return
                if occupied(ctl,cfg):
                    mark('interrupted','切换中断，等待连接空闲后恢复。')
                    return
                run(ctl,cfg,'stop','files',timeout=65)
            for f,raw in zip(config,original):put(f,raw.encode())
            if saved['running']:
                start(ctl,cfg,ctl.read(config[1]),ctl.read(config[2]),False)
            mark('failed',reason+(' 已恢复原服务。' if saved['running'] else ' 未启用新的共享。'))
            put(txn,b'')
        except Exception:
            mark('interrupted','未能确认恢复，已保留现场。请检查原卷与文件服务，系统将重试。')
    if txn.exists():
        if old_status.get('id')==key and old_status.get('state') in ('done','partial'):
            put(txn,b'')
            return
        rollback('上次切换被中断。')
        return
    same=old_status.get('id')==key
    if same and old_status.get('state') in TERMINAL:return
    if same and old_status.get('signature')!=signature:
        mark('failed','排队中的策略已改变，请重新确认。')
        return
    try:
        if cancelled():
            mark('cancelled','已取消，当前策略未更改。')
            return
        age=time.time()-q['at']
        if age < -5 or (age>300 and not (same and old_status.get('state') in PENDING)):
            mark('expired','请求未及时领取，未执行。请重新确认。')
            return
        had=running(ctl,cfg)
        if had and occupied(ctl,cfg):
            mark('waiting','仍有 SMB 连接或打开的文件。当前权限继续有效，空闲后自动应用。')
            return
        mark('checking','正在核对目录、卷身份和运行环境。')
        old=contents(ctl.PLAN)
        raw=validate(ctl,q,old)
        heartbeat=ctl.read(ctl.GUARD/'check.json')
        ctl.require(-5<=time.time()-heartbeat['at']<=95,'not ready')
        image=runtime_image(cfg)
        available=subprocess.run(['docker','image','inspect',image],stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL,timeout=10)
        ctl.require(not available.returncode,'image unavailable')
        plan,binding,spec=ctl.build_approval(cfg,q['plan']['revision'],raw,web=True)
        reserved=ctl.RUN/'web-reserved.json'
        if not reserved.exists() and not (ctl.POLICY/'bindings.json').exists():
            atomic(reserved,dict(stateRef=binding['stateRef'],pins={}))
        if had and occupied(ctl,cfg):
            mark('waiting','仍有 SMB 连接或打开的文件，空闲后自动应用。')
            return
        if cancelled():
            mark('cancelled','已取消，当前策略未更改。')
            return
        ctl.require(request(inbox)==q and old==contents(ctl.PLAN),'stale request')
        mark('switching','正在应用策略并检查文件服务。')
        atomic(txn,dict(request=q,running=had,original=[contents(f).decode() for f in config]))
        if had:
            if occupied(ctl,cfg):
                put(txn,b'')
                mark('waiting','仍有 SMB 连接或打开的文件，空闲后自动应用。')
                return
            run(ctl,cfg,'stop','files',timeout=65)
        atomic(reserved,dict(stateRef=binding['stateRef'],pins=binding['pins']))
        ctl.publish(plan,binding,spec)
        put(ctl.PLAN,raw)
        published=start(ctl,cfg,plan,binding,True)
        expected={r['name'] for r in plan['shares'] if r['exportSMB']}
        remember(ctl.RUN,bool(published) and cfg.get('autoRecover') is True)
        if set(published)==expected:
            mark('done',('已应用，SMB 共享已就绪。' if published else '已应用，未开放 SMB。'),published)
        else:
            mark('partial','部分目录未发布，请检查启用账号和目录冲突。',published)
        put(txn,b'')
        try:reserved.unlink(missing_ok=True)
        except OSError:pass  # confirmed pins already include these entries
    except Exception as error:
        if txn.exists():rollback(message(error))
        else:mark('failed',message(error))
