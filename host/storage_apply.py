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
    if (run/'web-switch.json').exists() or (run/'policy/local-add.json').exists():return True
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
            if not (run/'web-switch.json').exists() and not (run/'policy/local-add.json').exists() and request(inbox)==before:
                previous=request(out)
                if previous.get('id')!=before.get('id') or previous.get('state') not in TERMINAL:
                    atomic(out,dict(id=before.get('id'),at=int(time.time()),state='failed',
                                    message='存储任务未能启动，请检查本机服务后重试。'))
            raise
        if needed(root,run) and request(paths(root)[1]).get('state')!='waiting':return
    if not (run/'files.json').is_file():return
    marker=run/'web-tick.json'
    now=int(time.time())
    if 0<=now-request(marker).get('at',0)<300:
        # A cheap state check on the regular launchd pulse. Expensive volume
        # admission remains mandatory on every actual recovery attempt.
        if not request(run/'desired.json').get('approval'):return
        cfg=request(root/'local/storage.json')
        if cfg.get('autoRecover') is not True:return
        project=cfg.get('project','')
        if not re.fullmatch('[a-z0-9][a-z0-9_-]{0,60}',project):return
        status=subprocess.run(['docker','inspect','--type','container','-f','{{.State.Running}}',
                               project+'-files-1'],capture_output=True,text=True,timeout=8)
        if status.returncode==0 and status.stdout.strip()=='true':return
        call('tick')
        return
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
process.stdout.write(JSON.stringify(validate(plan.shares)));
"""
    rows=subprocess.check_output(['node','--input-type=module','-e',code],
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


IDLE_SECONDS=10


def traffic(text):
    # smbd replies to file operations. Count TCP segments containing new
    # data in its dedicated namespace. ARP and TCP keepalives never count.
    lines=text.splitlines()
    tcp=[line.split() for line in lines if line.startswith('TcpExt:')]
    if len(tcp)!=2 or len(tcp[0])!=len(tcp[1]):
        raise ValueError('invalid TCP counters')
    count=int(tcp[1][tcp[0].index('TCPOrigDataSent')])
    sockets=[]
    listening=False
    for line in lines:
        if 'local_address' in line or not line.lstrip()[:1].isdigit():continue
        fields=line.split()
        if len(fields)<10:raise ValueError('invalid socket status')
        if not fields[1].endswith(':01BD'):continue  # SMB port 445
        if fields[3]=='0A':
            listening=True
        # Refuse to switch with data queued, even on a stable connection.
        if fields[4]!='00000000:00000000':return None
        sockets.append((fields[3],int(fields[9])))
    if count<0 or not listening:raise ValueError('missing SMB counters')
    return count,sorted(sockets)


def busy_reason(ctl,cfg):
    status=json.loads(run(ctl,cfg,'exec','-T','files','smbstatus',
                          '-s','/run/samba/verified.conf','--json',timeout=12))
    stamp=ctl.RUN/'smb-idle.json'
    if any(type(status.get(k)) is not dict for k in ('sessions','open_files','tcons')):
        stamp.unlink(missing_ok=True)
        return '暂时无法确认 SMB 占用情况，稍后自动重试。'
    sessions,files,trees=(len(status[k]) for k in ('sessions','open_files','tcons'))
    if not (sessions or files or trees):
        stamp.unlink(missing_ok=True)
        return ''
    if files:
        stamp.unlink(missing_ok=True)
        return f'SMB 仍有 {sessions} 个会话、{trees} 个共享连接、{files} 个打开的文件。文件关闭后自动复核。'
    try:
        net=traffic(run(ctl,cfg,'exec','-T','files','cat','/proc/net/netstat',
                        '/proc/net/tcp','/proc/net/tcp6',timeout=5))
        if net is None:
            stamp.unlink(missing_ok=True)
            return 'SMB 仍有待收发的数据，稍后自动复核。'
        sample=digest(json.dumps([status['sessions'],status['tcons'],net],sort_keys=True).encode())
        last=request(stamp)
        now=time.time()
        if last.get('sample')!=sample or not 0<=now-last.get('last',0)<=90:
            last={'sample':sample,'since':now}
        last['last']=now
        atomic(stamp,last)
        if now-last['since']>=IDLE_SECONDS:return ''
    except (ValueError,KeyError,TypeError,subprocess.SubprocessError,OSError):
        stamp.unlink(missing_ok=True)
        return '暂时无法核实 SMB 活动，保持原服务。'
    return f'SMB 有 {sessions} 个会话，没有打开的文件。连续 {IDLE_SECONDS} 秒无数据传输后自动复核，应用时连接将短暂断开。'


def occupied(ctl,cfg):
    return bool(busy_reason(ctl,cfg))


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
    return 'mini-nas-storage:direct'


def local_candidate(old, new):
    rows=json.loads(old)['shares'] if old else []
    updated=new.get('shares',[])
    if not rows or len(updated)!=len(rows)+1 or updated[:-1]!=rows:
        return False
    item=updated[-1]
    return not item.get('dockerAccess') and type(item.get('exportSMB')) is bool and item.get('mode')=='direct' and not item.get('replica')


def prepare_addition(ctl,cfg,plan,binding,spec):
    current=ctl.read(ctl.POLICY/'bindings.json')
    prior=ctl.read(ctl.POLICY/'shares.json')
    def fixed(b):
        return {k:v for k,v in b.items() if k not in ('approvedRevision','planHash','pins')}
    key=plan['shares'][-1]['name'].casefold()
    if (not local_candidate(json.dumps(prior),plan) or fixed(current)!=fixed(binding) or
            current.get('driver')!='direct' or ctl.read(ctl.RUN/'files.json')!=spec or
            key in current['pins'] or binding['pins']!={**current['pins'],key:binding['pins'][key]}):
        return None
    verify(ctl,cfg,current)
    # Older workers cannot coordinate the live approval change.
    try:
        if run(ctl,cfg,'exec','-T','files','cat','/run/samba/local-add-v2')!='2':
            return None
    except subprocess.CalledProcessError:
        return None
    published=json.loads(run(ctl,cfg,'exec','-T','files','cat','/run/samba/published.json'))
    if set(published)!={x['name'] for x in prior['shares'] if x['exportSMB']}:
        return None
    return dict(versions=[dict(b=current,plan=prior),dict(b=binding,plan=plan)],published=published)


def finish_local(ctl,cfg,record):
    # Both approvals stay available until the live worker acknowledges the addition.
    previous,next_version=record['versions']
    b=next_version['b']
    raw=record['raw'].encode()
    ctl.require(digest(raw)==b['planHash'] and digest(contents(ctl.PLAN)) in
                (previous['b']['planHash'],b['planHash']),'stale local transaction')
    ctl.require(ctl.state_ref(cfg['project'])==b['stateRef'],'state volume replaced')
    atomic(ctl.POLICY/'shares.json',next_version['plan'])
    atomic(ctl.POLICY/'bindings.json',b)
    put(ctl.PLAN,raw)
    verify(ctl,cfg,b)
    online=running(ctl,cfg)
    if online:
        expected=[x['name'] for x in next_version['plan']['shares'] if x['exportSMB']]
        if expected!=record['published']:
            # Do not report success merely because the desired policy was written.
            for _ in range(30):
                live=json.loads(run(ctl,cfg,'exec','-T','files','cat','/run/samba/published.json'))
                if live==expected:
                    record['published']=live
                    break
                time.sleep(.2)
            else: raise RuntimeError('Samba did not acknowledge new share')
        remember(ctl.RUN,cfg.get('autoRecover') is True)
    return online


def process(ctl,cfg):
    inbox,out=paths(ctl.ROOT)
    txn=ctl.RUN/'web-switch.json'
    config=[ctl.PLAN,ctl.POLICY/'shares.json',ctl.POLICY/'bindings.json',
            ctl.RUN/'files.json',ctl.RUN/'desired.json']
    local=ctl.POLICY/'local-add.json'
    q=(ctl.read(local)['request'] if local.exists() else
       ctl.read(txn)['request'] if txn.exists() else request(inbox))
    key=q.get('id')
    if not isinstance(key,str) or not re.fullmatch('[0-9a-f]{32}',key):return
    old_status=request(out)
    signature=digest(json.dumps(q,sort_keys=True).encode())
    def mark(state,text,published=None):
        atomic(out,dict(id=key,at=int(time.time()),state=state,message=text,published=published or [],signature=signature))
    def commit_local(record):
        try:
            if finish_local(ctl,cfg,record):
                mark('done','已创建目录，现有 SMB 连接保持在线。',record['published'])
            else:
                mark('partial','本机目录已创建，SMB 当前已停止。')
            put(local,b'')
        except Exception:
            mark('interrupted','目录已准备，正在核实共享状态。')
    if local.exists():
        commit_local(ctl.read(local))
        return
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
        old=contents(ctl.PLAN)
        raw=validate(ctl,q,old)
        candidate=had and local_candidate(old,q['plan'])
        if had and not candidate and (reason:=busy_reason(ctl,cfg)):
            mark('waiting',reason)
            return
        mark('checking','正在核对目录、卷身份和运行环境。')
        heartbeat=ctl.read(ctl.GUARD/'check.json')
        ctl.require(-5<=time.time()-heartbeat['at']<=95,'not ready')
        image=runtime_image(cfg)
        available=subprocess.run(['docker','image','inspect',image],stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL,timeout=10)
        ctl.require(not available.returncode,'image unavailable')
        plan,binding,spec=ctl.build_approval(cfg,q['plan']['revision'],raw,web=True)
        if candidate:
            record=prepare_addition(ctl,cfg,plan,binding,spec)
            if record:
                if cancelled():
                    mark('cancelled','已取消，当前策略未更改。')
                    return
                ctl.require(request(inbox)==q and old==contents(ctl.PLAN),'stale request')
                mark('switching','正在创建目录并更新共享，现有连接保持在线。')
                command=ctl.command(cfg,'exec','-T','files','python3','-B','-c',
                    'import sys,json,maintenance;maintenance.prepare_local(json.load(sys.stdin))')
                subprocess.run(command,input=json.dumps(plan['shares'][-1]).encode(),check=True,timeout=30)
                record.update(request=q,raw=raw.decode())
                atomic(local,record)
                commit_local(record)
                return
        reserved=ctl.RUN/'web-reserved.json'
        if not reserved.exists() and not (ctl.POLICY/'bindings.json').exists():
            atomic(reserved,dict(stateRef=binding['stateRef'],pins={}))
        if had and (reason:=busy_reason(ctl,cfg)):
            mark('waiting',reason)
            return
        if cancelled():
            mark('cancelled','已取消，当前策略未更改。')
            return
        ctl.require(request(inbox)==q and old==contents(ctl.PLAN),'stale request')
        mark('switching','正在应用策略并检查文件服务。')
        atomic(txn,dict(request=q,running=had,original=[contents(f).decode() for f in config]))
        if had:
            if reason:=busy_reason(ctl,cfg):
                put(txn,b'')
                mark('waiting',reason)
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
