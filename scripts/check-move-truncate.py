"""Run inside the disposable check-files.py project only."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time

assert __debug__ and os.environ.get('TRUNCATE_FIXTURE') == 'private-team'
cache=Path('/volumes/cache/Team')
disk=Path('/volumes/disk1/Team')
view=Path('/run/samba/tier-'+hashlib.sha256(b'Team').hexdigest())
assert view.is_mount() and cache.is_dir() and disk.is_dir()
test=view/'truncate-race'
test.mkdir()
expected={}
for name in ('one.bin','two.bin'):
    data=os.urandom(4096)
    expected[name]=hashlib.sha256(data).digest()
    with (test/name).open('xb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
hot=cache/test.name
cold=disk/test.name
# Use the walker's actual directory order. The unmodified sibling
# must still be waiting when the first file is truncated.
first,second=os.listdir(hot)
assert {first,second}==set(expected)
data=os.urandom(16*1024*1024)
with (test/first).open('wb') as f:
    f.write(data)
    f.flush()
    os.fsync(f.fileno())
assert os.listdir(hot)==[first,second]

def wait_idle(names):
    settle=json.loads(Path('/policy/bindings.json').read_text())['settleSeconds']
    for _ in range(300):
        now=time.time()
        stamps=[(hot/name).stat() for name in names]
        if all(now-max(st.st_mtime,st.st_ctime)>settle+.4 for st in stamps):
            return
        time.sleep(.1)
    raise TimeoutError('files did not settle')
time.sleep(5)
wait_idle([first,second])
cmd=['python3','-B','/storage/online.py','now']
job=subprocess.Popen(cmd,stdout=subprocess.PIPE)
try:
    deadline=time.monotonic()+10
    while time.monotonic()<deadline:
        if any(p.stat().st_size==len(data) for p in disk.glob('.tierfs-*')):
            break
        if job.poll() is not None:
            raise AssertionError((job.communicate()[0], [time.time()-(hot/p).stat().st_ctime for p in [first,second] if (hot/p).exists()]))
        time.sleep(.003)
    else:raise TimeoutError('no copy observed')
    assert not (cold/second).exists()
    new=os.urandom(4096)
    with (test/first).open('wb') as f:
        f.write(new)
        f.flush()
        os.fsync(f.fileno())
    out,_=job.communicate(timeout=30)
    assert job.returncode==0,job.returncode
finally:
    if job.poll() is None:
        job.terminate()
        job.wait(timeout=10)
result=json.loads(out)['Team']
assert result['changed']==1 and result['moved']>=1,result
assert (hot/first).read_bytes()==new and not (cold/first).exists()
assert not (hot/second).exists() and hashlib.sha256((cold/second).read_bytes()).digest()==expected[second]
assert not list(disk.glob('.tierfs-*'))
wait_idle([first])
result=json.loads(subprocess.check_output(cmd,timeout=30))['Team']
assert result['moved']>=1 and (cold/first).read_bytes()==new and not (hot/first).exists()
print('PASS 16 MiB to 4 KiB changed, sibling published in same batch, next batch published latest bytes')
