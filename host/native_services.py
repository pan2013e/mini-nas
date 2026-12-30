"""One-way projection of launchd and selected process state, never argv or env."""
from pathlib import Path
import json
import plistlib
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
CORE = [
    ('OrbStack','虚拟化与网络','OrbStack','Docker 虚拟化运行环境'),
    ('Tailscale','虚拟化与网络','io.tailscale.ipn.macsys.network-extension','Tailnet 网络扩展'),
    ('Surge','虚拟化与网络','Surge','本机代理'),
    ('Surge 网络扩展','虚拟化与网络','com.nssurge.surge-mac.ne','增强模式'),
    ('BetterDisplay','远程桌面','BetterDisplay','虚拟显示器'),
    ('Apple Remote Desktop','远程桌面','ARDAgent','远程管理代理'),
    ('Mini NAS 麦克风','远程桌面','Core Audio Driver (MiniMic.driver)','虚拟音频驱动加载状态'),
    ('Jump 音频','远程桌面','Core Audio Driver (JumpAudio.driver)','虚拟输出驱动'),
    ('Jump 麦克风','远程桌面','Core Audio Driver (JumpAudioMic.driver)','虚拟输入驱动'),
    ('Skydive','应用与维护','Skydive','语音输入'),
    ('Chrome 远程桌面进程','远程桌面','remoting_me2me_host','远程桌面工作进程'),
]
NAMED = {
    'dev.local.immich-accelerator-ml':('Immich · 机器学习','应用与维护','常驻','Apple Silicon 原生推理'),
    'dev.local.immich-accelerator-worker':('Immich · 媒体处理','应用与维护','常驻','缩略图与视频转码'),
    'dev.local.mini-nas-live':('网卡与目录统计','网络与监控','常驻','网卡速率与按需目录统计'),
    'com.apple.screensharing':('屏幕共享 / VNC','远程桌面','按需','TCP 5900'),
    'com.openssh.sshd':('SSH / SFTP','系统服务','按需','远程登录'),
    'com.apple.AEServer':('Remote Apple Events','系统服务','按需','远程 Apple 事件'),
    'com.apple.mDNSResponder.reloaded':('Bonjour','系统服务','按需','本地服务发现'),
    'com.apple.smbd':('macOS 文件共享','系统服务','可选','系统原生 smbd，与容器 Samba 分开'),
    'org.cups.cupsd':('CUPS','系统服务','按需','打印服务'),
    'com.openssh.ssh-agent':('SSH Agent','系统服务','按需','用户密钥代理'),
    'dev.local.mini-console-pasteboard':('Mini NAS Input','远程桌面','常驻','输入与剪贴板'),
    'dev.local.mini-nas-media':('Mini NAS Media','远程桌面','常驻','WebRTC 与音频'),
    'dev.local.tailnet-health':('主机健康采集','网络与监控','常驻','主机指标、外置盘与网络探测'),
    'dev.local.mini-nas-sample':('主机指标采样','网络与监控','定时','主机与存储指标'),
    'dev.local.mini-nas-health':('服务健康采集','网络与监控','定时','容器和网络检查'),
    'dev.local.surge-login':('Surge 登录启动','网络与监控','登录','登录自动启动'),
    'com.local.meta-harness-mihomo-sync':('Mihomo 配置同步','网络与监控','定时','代理配置同步'),
    'com.local.surge-profile-updater':('Surge 订阅更新','网络与监控','定时','订阅检查'),
    'io.mutagen.mutagen':('Mutagen','网络与监控','常驻','本机访问转发'),
    'com.p5sys.jump.connect.service':('Jump Desktop Connect','远程桌面','常驻','远程访问服务'),
    'org.chromium.chromoting':('Chrome 远程桌面','远程桌面','常驻','远程访问代理'),
    'dev.local.mini-nas-storage':('文件维护','存储','定时','共享策略、故障恢复与手动备份'),
}


def capture(*cmd):
    return subprocess.check_output(cmd,text=True,timeout=2,stderr=subprocess.DEVNULL)


def registered():
    jobs={}
    for domain,folder in (('系统','/Library/LaunchDaemons'),('用户','/Library/LaunchAgents'),
                          ('用户',Path.home()/'Library/LaunchAgents')):
        for p in Path(folder).glob('*.plist'):
            try:
                if p.is_symlink() or p.stat().st_size>256*1024:
                    continue
                cfg=plistlib.loads(p.read_bytes())
                label=cfg['Label']
                if not re.fullmatch('[a-zA-Z0-9._-]{1,128}',label) or label.startswith('com.apple.'):
                    continue
                mode='定时' if ('StartInterval' in cfg or 'StartCalendarInterval' in cfg) else '按需'
                jobs[(domain,label)]=mode
            except (OSError,KeyError,TypeError,ValueError,plistlib.InvalidFileException):
                continue
    return jobs


def parse(text):
    result={}
    for line in text.splitlines():
        m=re.fullmatch(r'\s*(-|\d+)\s+(-|-?\d+)\s+([\w.-]+)\s*',line)
        if m:
            pid,code,label=m.groups()
            result[label]=(pid not in ('0','-'),None if code=='-' else int(code))
    return result


def classify(entry,mode):
    if entry is None:return 'off' if mode=='可选' else 'unloaded'
    active,last=entry
    if active:return 'running'
    if last not in (0,None):return 'failed'
    return {'定时':'scheduled','常驻':'stopped','登录':'completed' if last==0 else 'waiting'}.get(mode,'waiting')


def snapshot():
    catalogs={'用户':parse(capture('/bin/launchctl','list')),
              '系统':parse(capture('/bin/launchctl','print','system'))}
    procs={Path(line.strip()).name for line in capture('/bin/ps','-A','-o','comm=').splitlines()}
    jobs=registered()
    names=NAMED.copy()
    custom=ROOT/'local/native-services.json'
    if custom.is_file():
        for item in json.loads(custom.read_text())[:80]:
            label=item['label']
            if re.fullmatch('[a-zA-Z0-9._-]{1,128}',label):
                names[label]=tuple(str(item[k])[:70] for k in ('name','group','mode','description'))
                jobs[(item['domain'],label)]=item['mode']
    for label in names:
        if label.startswith('com.apple.') or label in ('org.cups.cupsd','com.openssh.ssh-agent'):
            jobs[('用户' if label.endswith('ssh-agent') else '系统',label)]='按需'
        else:
            for domain,items in catalogs.items():
                if label in items:jobs.setdefault((domain,label),'按需')
    rows=[]
    def add(name,group,source,domain,kind,note,state,last=None):
        rows.append(dict(name=name,group=group,source=source,domain=domain,mode=kind,
                         description=note,state=state,last=last,protected=True))
    for name,group,process,note in CORE:
        installed={'OrbStack':'OrbStack','Tailscale':'Tailscale','Surge':'Surge',
                   'Surge 网络扩展':'Surge','BetterDisplay':'BetterDisplay'}.get(name)
        if process in procs or (installed and Path('/Applications',installed+'.app').is_dir()):
            add(name,group,process,'进程','进程',note,'running' if process in procs else 'stopped')
    if 'terminal-check' in procs:
        add('全盘验收','存储','terminal-check','进程','临时','写入和回读校验，详见存储与共享','running')
    for (domain,label),kind in sorted(jobs.items()):
        if domain not in catalogs:continue
        name,group,mode,note=names.get(label,(label,'应用与维护',kind,'第三方后台任务'))
        entry=catalogs[domain].get(label)
        add(name,group,label,domain,mode,note,classify(entry,mode),entry[1] if entry and not entry[0] else None)
    return rows
