"""Runs inside a dedicated temporary files container. Never point at production."""
from pathlib import Path
import os,sys,time,threading,concurrent.futures,json,hashlib
sys.path.insert(0,'/storage')
from online import View,transfer

assert Path('/fixture-benchmark').is_dir()
row=json.loads(Path('/policy/shares.json').read_text())['shares'][0]
config=json.loads(Path('/policy/bindings.json').read_text())
v=View(row['name'])
view=Path(v.mount)
base=Path('/volumes/cache')/row['name']
cold=Path('/volumes/disk1')/row['name']
def later(p):
    with p.open('ab') as f:
        f.write(b'after')
def readhash(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

# Simulate an open racing the tiny final commit window. It waits for
# publication and then sees the new path, never the old, unlinked inode.
p=view/'publish'
p.write_bytes(b'before')
with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
    with v.lock():
        pending=pool.submit(later,p)
        time.sleep(.15)
        assert not pending.done()
        (cold.parent/'scratch').write_bytes((base/'publish').read_bytes())
        os.link(cold.parent/'scratch',cold/'publish')
        (cold.parent/'scratch').unlink()
        (base/'publish').unlink()
    pending.result(timeout=4)
assert p.read_bytes()==b'beforeafter'
files={}
for i in range(128):
    name='stress-%03d'%i
    p=view/name
    p.write_bytes(os.urandom(1024+17*i))
    os.utime(base/name,(1000,1000))
    files[name]=readhash(p)
handles=[(view/name).open('rb') for name in list(files)[::4]]
stats=transfer(row,config,settle=0)
assert stats['busy']==32 and stats['moved']==96,stats
for f in handles:f.close()
time.sleep(.1)
stats=transfer(row,config,settle=0)
assert stats['moved']==32,stats
for name,value in files.items():
    assert readhash(view/name)==readhash(cold/name)==value and not (base/name).exists()
print('Race at publication and 128 SHA-256 checks including 32 busy files passed')
