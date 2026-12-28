"""Paired workload on a single healthy experimental share. No external inputs."""
import json
import random
import statistics
import time
from controller import atomic, docker

WORKLOAD = r'''
import os, sys, time, json, hashlib, concurrent.futures as cf
from pathlib import Path
os.umask(0o007)
p = Path(sys.argv[1])/'benchmark'
p.mkdir()
stats = {}
def measure(name, amount):
    global stamp
    now = time.perf_counter()
    stats[name] = round(amount/(now-stamp), 3)
    stamp = now

block = os.urandom(1048576)
expected = hashlib.sha256(block*32).digest()
large = p/'block'
stamp = time.perf_counter()
with large.open('xb', buffering=0) as f:
    for _ in range(32):
        assert f.write(block) == len(block)
    os.fsync(f.fileno())
measure('write_MiBs', 32)
raw = large.read_bytes()
measure('read_MiBs', 32)
assert hashlib.sha256(raw).digest() == expected
large.unlink()
paths = [p/('图像%d.dat' % i) for i in range(256)]
small = block[:4096]
stamp = time.perf_counter()
for entry in paths:
    entry.write_bytes(small)
measure('create_s', 256)
for _ in range(8):
    assert len(os.listdir(p)) == 256
measure('list_s', 8)
for entry in paths:
    assert entry.read_bytes() == small
measure('read4k_s', 256)
for entry in paths:
    entry.unlink()
measure('delete_s', 256)
for entry in paths[:32]:
    with entry.open('xb') as f:
        f.write(small)
        f.flush()
        os.fsync(f.fileno())
measure('sync_s', 32)
for entry in paths[:32]:
    entry.unlink()
def mixed(k):
    for entry in paths[k::4]:
        entry.write_bytes(small)
        assert entry.read_bytes() == small
        entry.unlink()
stamp = time.perf_counter()
with cf.ThreadPoolExecutor(4) as pool:
    list(pool.map(mixed, range(4)))
measure('mixed_s', 256)
p.rmdir()
print(json.dumps(stats))
'''


def run(test):
    before = test.ready()
    rows = []
    def cpu(role):
        return int(test.execute(role, 'cat /sys/fs/cgroup/cpu.stat').split()[1])

    for n in range(8):
        cases = [('storage', '/run/live'), ('writer', '/data')]
        random.Random(n+470).shuffle(cases)
        for role, directory in cases:
            roles = ['storage'] if role == 'storage' else ['storage', 'writer']
            start = sum(map(cpu, roles))
            then = time.perf_counter()
            data = json.loads(docker('exec', '--user', '1501:100', test.name(role),
                                     'python3', '-Bc', WORKLOAD, directory, timeout=45))
            data['elapsed_ms'] = round((time.perf_counter()-then)*1000, 1)
            data['cpu_ms'] = round((sum(map(cpu, roles))-start)/1000, 1)
            if n:
                rows.append(dict(round=n, role=role, **data))
    if test.lab.inventory() != before:
        raise RuntimeError('lifecycle changed during measurement')
    atomic(test.out/'benchmark.json', rows)
    for key in data:
        print(key, *[statistics.median(r[key] for r in rows if r['role']==role)
                     for role in ['storage', 'writer']], flush=True)
    print('storage RSS per process, KiB', test.execute('storage',
          'grep VmRSS /proc/[0-9]*/status'), flush=True)
