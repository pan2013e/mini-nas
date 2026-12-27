"""Production-profile exercise using only a private project, disposable TDB and scratch data."""
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import time
import uuid
import shutil
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'host'))
import storagectl as ctl
from drive_state import atomic
os.umask(0o077)
def run(*args,**opts):
    return sp.run(args,check=True,timeout=100,**opts)
def output(*args):
    return sp.check_output(args,text=True,timeout=30).strip()

def check(tmp):
    project='lab-'+secrets.token_hex(6)
    accounts=project+'_samba'
    ctl.RUN=tmp/'state'
    ctl.GUARD=tmp/'guard'
    ctl.POLICY=tmp/'policy'
    ctl.KEY=tmp/'key'
    ctl.KEY.write_text(secrets.token_hex(32))
    cfg=dict(bindings={},project=project,addresses=['127.0.0.1'])
    tokens={}
    ids={}
    for i in ctl.SLOTS:
        p=tmp/i/'MiniNAS'
        p.mkdir(parents=True)
        p.chmod(0o711)
        tokens[i]=secrets.token_hex(16)
        ids[i]=str(uuid.uuid4())
        (p/'.mini-nas-volume').write_text(tokens[i])
        cfg['bindings'][i]=dict(mount=str(p.parent))
    digest=secrets.token_hex(32)
    bindings=dict(volumes=tokens,uuids=ids,planHash=digest,timeZone='UTC',approvedRevision=1,cacheGiB=32)
    row=dict(name='Team',target='disk1',mode='stage',hour=0,size=4,exportSMB=True,ro='',rw='editor',replica=True,secondary='disk2')
    atomic(ctl.POLICY/'shares.json',dict(revision=1,shares=[row]))
    atomic(ctl.POLICY/'bindings.json',bindings)
    def signal(ok):
        atomic(ctl.GUARD/'check.json',dict(at=int(time.time()),volumes=ids if ok else {},planHash=digest))
    signal(True)
    spec=ctl.manifest(cfg,set(ctl.SLOTS),True,True)
    services=spec['services']
    # Ensure an internal network only and zero published host ports.
    del services['files']['ports']
    services['files']['healthcheck']['interval']='2s'
    assert not any(x.get('ports') for x in services.values())
    assert spec['networks']['files_only']['internal']
    atomic(ctl.RUN/'files.json',spec)
    def compose(*args,**kw):
        return run(*ctl.command(cfg,*args),**kw)
    def worker(*args):
        compose('run','--no-deps','--rm','maintenance',*args)
    def cid():
        return output(*ctl.command(cfg,'ps','-q','files'))
    def start():
        signal(True)
        compose('up','--no-build','-d','--force-recreate','--wait','--wait-timeout','40','files')
    password=secrets.token_hex(15)
    def smb(cmd):
        proc=sp.run(['docker','run','--rm','--network','container:'+cid(),'-e','PASSWD',
             'mini-nas-storage:integration','smbclient','//127.0.0.1/Team','-U','editor',
             '-p','445','-m','SMB3','-c',cmd],timeout=15,env=dict(os.environ,PASSWD=password),stdout=sp.PIPE)
        assert proc.returncode==0 and b'NT_STATUS_' not in proc.stdout,proc.stdout
    run('docker','volume','create',accounts)
    try:
        run('docker','run','--rm','--network','none','-i','-v',accounts+':/var/lib/samba',
            '--mount','type=bind,src='+str(root/'accounts/smb.conf')+',dst=/etc/samba/smb.conf,readonly',
            'mini-nas-storage:runtime','sh','-ec',"""
            mkdir -p /var/lib/samba/private
            echo 'editor:!:20000:100::/nonexistent:/sbin/nologin' >> /etc/passwd
            echo '{"users":[{"login":"editor","uid":20000}]}' >/var/lib/samba/identities.json
            smbpasswd -s -a editor
            """,input=(password+'\n'+password+'\n').encode())
        worker('prepare')
        start()
        smb('put /etc/hosts test')
        src=tmp/'cache/MiniNAS/Team/test'
        dst=tmp/'disk1/MiniNAS/Team/test'
        data=src.read_bytes()
        assert data and not dst.exists()
        compose('stop','-t','5','files')
        # Age the fixture on the same side of the Mac/Linux boundary that wrote it.
        run('docker','run','--rm','--network','none','--mount','type=bind,src='+str(src.parent)+',dst=/fixture',
             'mini-nas-storage:runtime','python3','-c','import os; os.utime("/fixture/test",(1000,1000))')
        signal(True)
        worker('maintain')
        assert dst.read_bytes()==data and not src.exists()
        start()
        smb('get test /tmp/read')
        signal(False)
        for i in range(15):
            if not cid():break
            time.sleep(1)
        assert not cid(),'service did not fail closed'
        start()
        smb('get test /tmp/read')
        print('PASS: fresh TDB, staged SMB write, maintenance backup + move, stable path, UUID mismatch and recovery')
    except Exception:
        if cid():
            sp.run(['docker','exec',cid(),'sh','-c','id editor; ls -ldn /volumes/* /volumes/*/Team /run/samba/union-*; cat /var/log/samba/log.smbd | tail -12; cat /run/samba/verified.conf|tail -15'])
        compose('logs' ,'--tail','20','files')
        raise
    finally:
        compose('down','-v','-t','4')
        run('docker','volume','rm',accounts)

with tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='.disposable-files-') as tmp:
    check(Path(tmp))
