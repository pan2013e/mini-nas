"""Isolated SMB3 smoke test on localhost. Requires smbprotocol and the direct image."""
import pathlib,os,sys,json,subprocess as sp,time,tempfile,secrets
import smbclient
from smbprotocol.exceptions import SMBException
src=pathlib.Path(__file__).resolve().parents[1]
base=None
def docker(*args,**kw):return sp.check_output(['docker',*args],text=True,**kw).strip()
img='mini-nas-storage:direct'
pw=secrets.token_hex(18)
with tempfile.TemporaryDirectory(dir=base) as td:
 d=pathlib.Path(td)
 for p in ['guard','policy','disk1','disk1/Code','disk1/ReadOnly','disk1/AppData']: (d/p).mkdir()
 for p in ['Code','ReadOnly']:(d/'disk1'/p).chmod(0o770)
 (d/'disk1/ReadOnly/test').write_text('hello')
 (d/'disk1/Code/原有文件.txt').write_text('initial')
 (d/'disk1/Code/原有文件.txt').chmod(0o660)
 marker=secrets.token_hex(16)
 (d/'disk1/.mini-nas-volume').write_text(marker)
 def put(path,data):(d/path).write_text(json.dumps(data))
 put('guard/check.json',dict(planHash='test',at=int(time.time()),volumes=dict(disk1='uuid')))
 put('policy/bindings.json',dict(approvedRevision=1,planHash='test',driver='direct',uuids=dict(disk1='uuid'),volumes=dict(disk1=marker)))
 put('policy/shares.json',dict(revision=1,shares=[dict(name=name,mode='direct',target='disk1',exportSMB=name!='AppData',rw='editor' if name=='Code' else '',ro='editor' if name=='ReadOnly' else '') for name in ['Code','ReadOnly','AppData']]))
 init="""set -e
echo 'editor:!:20000:100::/nonexistent:/sbin/nologin' >>/etc/passwd
smbpasswd -s -a editor </tmp/lab-pass
rm /tmp/lab-pass
echo '{"users":[{"login":"editor","uid":20000}]}' > /var/lib/samba/identities.json
exec node /storage/storage.mjs
"""
 cid=docker('run','-d','--init','--security-opt','no-new-privileges','-e','STORAGE_PROFILE=approved','-v',f'{src}/app:/app:ro','-v',f'{src}/accounts/smb.conf:/etc/samba/smb.conf:ro','-v',f'{d}/guard:/guard:ro','-v',f'{d}/policy:/policy:ro','-v',f'{d}/disk1:/volumes/disk1','-p','127.0.0.1::445',img,'sh','-ec','while ! test -s /tmp/lab-pass; do sleep .1; done; '+init)
 try:
  docker('exec','-i',cid,'sh','-c','umask 077; cat >/tmp/secret && mv /tmp/secret /tmp/lab-pass',input=(pw+'\n')*2)
  port=int(docker('port',cid,'445/tcp').split(':')[-1])
  time.sleep(1)
  k=dict(port=port,username='editor',password=pw,connection_timeout=5)
  host='\\\\127.0.0.1\\'
  root=host+'Code'
  print(smbclient.listdir(root,**k))
  with smbclient.open_file(root+'\\原有文件.txt',mode='rb',**k) as f:assert f.read()==b'initial'
  for fn in ['测试文件.txt','.DS_Store','abc.TXT']:
   for payload in [b'',os.urandom(2**20)]:
    with smbclient.open_file(root+'\\'+fn,mode='wb',**k) as f:f.write(payload)
    assert (d/'disk1/Code'/fn).read_bytes()==payload
   smbclient.rename(root+'\\'+fn,root+'\\renamed',**k)
   smbclient.remove(root+'\\renamed',**k)
  smbclient.mkdir(root+'\\folder',**k);smbclient.rmdir(root+'\\folder',**k)
  print('write read rename overwrite delete OK')
  assert smbclient.listdir(host+'ReadOnly',**k)==['test']
  try:smbclient.mkdir(host+'ReadOnly\\deny',**k)
  except (OSError,SMBException) as e:print('read-only denied',type(e))
  else:raise AssertionError()
  try:smbclient.listdir(host+'AppData',**k)
  except (OSError,SMBException) as e:print('unshared denied',type(e))
  else:raise AssertionError()
  smbclient.reset_connection_cache()
  put('guard/check.json',dict(planHash='test',at=int(time.time()),volumes=dict(disk1='wrong')))
  time.sleep(4)
  assert docker('inspect','-f','{{.State.Running}}',cid)=='false'
  print('wrong UUID stopped service OK')
 finally:
  print(docker('logs','--tail','8',cid))
  docker('rm','-f',cid)
