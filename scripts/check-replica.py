import sys,json,os
from pathlib import Path
sys.path.insert(0,'/storage')
from replicas import Replicas
root=Path('/fixture')
slots={'disk1':'1'*32,'disk2':'2'*32,'cache':'3'*32}
for slot,token in slots.items():
    (root/slot/'照片').mkdir(parents=True)
    (root/slot/'.mini-nas-volume').write_text(token)
key=root/'key'
key.write_text(os.urandom(32).hex())
versions=Replicas(root,slots,key)
row=dict(name='照片',target='disk1',mode='stage',secondary='disk2',replica=True)
original=root/'disk1/照片/a.jpg'
pending=root/'cache/照片/b.jpg'
original.write_bytes(os.urandom(200003))
expected=original.read_bytes()
pending.write_text('in cache')
versions.save(row)
first=json.loads(versions.run('disk2','snapshots','--json'))[0]['id']
pending.unlink()
original.write_bytes(b'new')
versions.save(row)
assert len(json.loads(versions.run('disk2','snapshots','--json')))==2
versions.restore('disk2',first,root/'review')
assert (root/'review/fixture/disk1/照片/a.jpg').read_bytes()==expected
assert (root/'review/fixture/cache/照片/b.jpg').read_text()=='in cache'
assert original.read_bytes()==b'new'
try:
    versions.save(dict(row,secondary='disk1'))
except RuntimeError:pass
else:raise AssertionError('same volume')
print('Encrypted snapshots, cache and disk recovery, alternate volume guard passed')
