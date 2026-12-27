"""Initramfs payload. The two ext4 volumes contain synthetic data only."""
import sys,os,hashlib,time
from pathlib import Path
sys.path.insert(0,'/')
from mover import opened,move_file
from recovery import reconcile
mode=next(v[5:] for v in Path('/proc/cmdline').read_text().split() if v.startswith('test='))
base=Path('/volumes')
hot=base/'cache/Folder'
cold=base/'disk1/Folder'
data=bytes(range(256))*8192
digest=hashlib.sha256(data).hexdigest()
paths=[hot/'data',cold/'data']
def verify():
    subset=[p for p in paths if p.exists()]
    assert subset
    for p in subset:
        assert hashlib.sha256(p.read_bytes()).hexdigest()==digest
    print('INTACT',','.join(str(p) for p in subset),flush=True)
    return len(subset)
def guard():
    assert Path('/sys/block/sda').is_dir()
    assert (base/'disk1/token').read_bytes()==b'original'
if mode=='verify':
    guard()
    verify()
    print(reconcile(base,dict(name='Folder',mode='stage',target='disk1'),guard),flush=True)
    assert verify()==1
else:
    hot.mkdir()
    cold.mkdir()
    paths[0].write_bytes(data)
    (base/'disk1/token').write_bytes(b'original')
    os.sync()
    def cut(label):
        if label==mode:
            print('CUT_HERE',mode,flush=True)
            while True:time.sleep(1)
    write,link,unlink,sync=os.write,os.link,os.unlink,os.fsync
    def w(fd,b):
        n=write(fd,b)
        cut('partial')
        if mode=='usb' and not getattr(w,'gone',False):
            print('PULL_USB',flush=True)
            w.gone=True
            for _ in range(150):
                if not Path('/sys/block/sda').exists():break
                time.sleep(.1)
            assert not Path('/sys/block/sda').exists()
        return n
    def publish(*args,**kw):
        cut('verified')
        link(*args,**kw)
        cut('published')
    def flush(fd):
        sync(fd)
        if os.path.samestat(os.fstat(fd),cold.stat()):cut('durable')
    def remove(n,**kw):
        unlink(n,**kw)
        if n=='data':cut('unlinked')
    with opened(hot) as src,opened(cold) as dst,opened(cold.parent) as scratch:
        os.write,os.link,os.unlink,os.fsync=w,publish,remove,flush
        try:
            move_file(src,dst,'data',guard,0,0,scratch=scratch)
        except (OSError,AssertionError):
            assert mode=='usb' and w.gone and not Path('/sys/block/sda').exists()
            assert paths[0].read_bytes()==data
            print('USB_GONE_SOURCE_OK',flush=True)
        else:raise AssertionError('expected injected failure')
