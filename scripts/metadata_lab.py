"""Called by the isolated check-files harness only. All data is synthetic."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import threading
import time

def run(cold, cache, start, stop, cid, signal, password, runtime, select):
    sizes = [1000] if os.getenv('TIER_META_SMOKE')=='1' else [1000,10000,100000]
    assert cold.parent.name.startswith('.disposable-files-') and cache.parent.name.startswith('.disposable-files-')
    assert cold.stat().st_dev!=cache.stat().st_dev
    print('LAB',cold,cache,flush=True)
    script=Path(__file__).with_name('metadata_probe.py').read_bytes()
    args=list(map(str,sizes))
    mixed=os.getenv('TIER_META_MIXED')=='1'
    variants=[runtime]+os.getenv('TIER_META_COMPARE','').split()
    assert len(variants)<=5
    # All lower writes occur before the service starts. No lower mutation while mounted.
    env=dict(os.environ,PYTHONUNBUFFERED='1',PASSWD=password)
    # Use split directories from the start. Host processes can receive
    # different macOS provenance, which TierFS rightly refuses to overwrite.
    def prepare(root):
        subprocess.run(['docker','run','--network','none','--rm','--read-only','--mount',
            'type=bind,src='+str(root/'Team')+',dst=/fixture',runtime,'python3','-B','-c',
            'import os,sys;os.umask(7);[os.mkdir("/fixture/N"+n,0o770) for n in sys.argv[1:]]',*args],
            check=True,timeout=60)
    prepare(cold)
    prepare(cache)
    if mixed:
        payload=hashlib.shake_256(b'mini-nas-meta').digest(4096)
        for i in range(len(variants)):
            for layer in ('tier','smb'):
                batch=cold/'Team'/f'Batch-{layer}-{i}'
                batch.mkdir()
                batch.chmod(0o770)
                for j in range(512):
                    f=batch/f'删除-{j:04d}.dat'
                    with f.open('xb') as stream:assert stream.write(payload)==len(payload)
                    f.chmod(0o660)
    subprocess.run(['python3','-B','-','host',str(cold/'Team'),str(int(mixed)),str(0),*args],input=script,check=True,timeout=900)
    done=threading.Event()
    def pump():
        while not done.wait(10):
            signal(True)
    t=threading.Thread(target=pump,daemon=True)
    t.start()
    try:
        for i,image in enumerate(variants):
            select(image)
            print('VARIANT',image,flush=True)
            begin=time.monotonic()
            start()
            c=cid()
            meta=json.loads(subprocess.check_output(['docker','inspect',c]))[0]
            assert meta['Config']['Labels']['com.docker.compose.project'].startswith('lab-')
            assert not meta['HostConfig']['PortBindings']
            print('BOOT',round(time.monotonic()-begin,3),flush=True)
            def execute(layer,base):
                if layer=='smb':
                    cmd=['docker','run','--rm','--read-only','--network','container:'+c,'-i',
                         '--cap-drop=ALL','--memory=384m','--tmpfs','/tmp','--tmpfs','/run/samba',
                         '--tmpfs','/var/cache/samba','--tmpfs','/var/log/samba','-e','PASSWD',
                         'mini-nas-storage:integration']
                else:
                    cmd=['docker','exec','-i',c]
                subprocess.run(cmd+['python3','-Bu','-',layer,base,str(int(mixed)),str(i),*args],input=script,check=True,timeout=900,
                               env=env if layer=='smb' else None)
            if not i:execute('orb','/volumes/disk1/Team')
            execute('tier','/run/samba/tier-'+hashlib.sha256(b'Team').hexdigest())
            def stats():
                code="""import json,pathlib
p=pathlib.Path('/sys/fs/cgroup')
print(json.dumps([int((p/'cpu.stat').read_text().split()[1]),int((p/'memory.peak').read_text())]))"""
                return json.loads(subprocess.check_output(['docker','exec',c,'python3','-B','-c',code]))
            cpu,_=stats()
            execute('smb','smb://127.0.0.1/Team')
            end,peak=stats()
            print('SERVER cpu_s',round((end-cpu)/1e6,3),'peak_MiB',round(peak/2**20,1),flush=True)
            for size in sizes:
                folder='N'+str(size)
                assert len(os.listdir(cold/'Team'/folder))==size
                assert not os.listdir(cache/'Team'/folder)
            if mixed:
                for layer in ('tier','smb'):
                    assert not os.listdir(cold/'Team'/f'Batch-{layer}-{i}')
            stop()
        print('PASS metadata workload',flush=True)
    finally:
        done.set()
        t.join()
