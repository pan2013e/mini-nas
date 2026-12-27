"""Exercise only two freshly-created scratch directories. Never mount an entire disk."""
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
assert len(sys.argv)==3, "pass cache mount and scratch parent"
cache, data = (Path(p).resolve(strict=True) for p in sys.argv[1:])
def inspect(p):
    return plistlib.loads(subprocess.check_output(['diskutil','info','-plist',str(p)]))
meta=inspect(cache)
if not (cache.parent==Path('/Volumes') and meta.get('MountPoint')==str(cache)
        and meta.get('FilesystemType')=='apfs' and meta.get('Internal')
        and data.stat().st_dev == root.stat().st_dev != cache.stat().st_dev):
    raise SystemExit('expected independent mounted internal APFS cache and workspace')
with tempfile.TemporaryDirectory(prefix='.storage-lab-',dir=data) as disk, tempfile.TemporaryDirectory(prefix='.storage-lab-',dir=cache) as inbox:
    if Path(inbox).stat().st_dev == Path(disk).stat().st_dev:
        raise SystemExit('cache mount changed')
    cmd=['docker','run','-i','--rm','--pull=never','--network','none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
         '--user',str(os.getuid())+':'+str(os.getgid()),'--workdir','/storage']
    for src,dst in [(inbox,'/lab/cache'),(disk,'/lab/disk2')]:
        cmd+=['--mount','type=bind,src='+src+',dst='+dst]
    cmd+=['--mount','type=bind,src='+str(root/'storage')+',dst=/storage,readonly','mini-nas-storage:mover-test','python3','-B','-c']
    payload=os.urandom(3*1024*1024+17)
    for key,path in [('a',Path(inbox)),('b',Path(disk))]:
        (path/'.mini-nas-volume').write_text(key*32)
        (path/'照片').mkdir()
    src=Path(inbox)/'照片/测试文件'
    src.write_bytes(payload)
    os.utime(src,(1000,1000))
    probe="""
import os,mover
print(mover.move_offline('/lab',dict(name='照片',mode='stage',target='disk2'),dict(cache='a'*32,disk2='b'*32),quiesced=True))
"""
    dst=Path(disk)/'照片/测试文件'
    attempt=subprocess.run(cmd+[probe],capture_output=True,text=True)
    if attempt.returncode:
        if 'unsupported metadata: com.apple.provenance' not in attempt.stderr:
            raise RuntimeError(attempt.stderr)
        assert src.read_bytes()==payload and not dst.exists()
        print('Host provenance cannot be reproduced, source retained as expected')
        src.unlink()  # only this test’s random fixture
    else:
        assert dst.read_bytes()==payload and not src.exists()
        dst.unlink()
    # A second file originates on the Linux side, as with a Samba write.
    subprocess.run(cmd+["""
import sys,os
p='/lab/cache/照片/测试文件'
with open(p,'xb') as f:
    f.write(sys.stdin.buffer.read())
os.utime(p,(1000,1000))
print('Docker-created attributes', os.listxattr(p))
""" +probe],input=payload,check=True)
    assert not src.exists() and dst.read_bytes()==payload
    assert int(dst.stat().st_mtime)==1000 and dst.stat().st_uid==os.getuid()
    print('APFS transfer: content, mtime, uid and source cleanup verified by host')

with tempfile.TemporaryDirectory(prefix='.storage-lab-',dir=cache) as inbox:
    if Path(inbox).stat().st_dev == data.stat().st_dev:
        raise SystemExit('cache mount changed')
    token=os.urandom(16).hex()
    (Path(inbox)/'.fixture').write_text(token)
    os.chmod(inbox,0o711)
    subprocess.run([str(root/'scripts/check-smb.sh'),inbox],check=True,
                   env=dict(os.environ, APFS_FIXTURE=token, PREBUILT='1'))
