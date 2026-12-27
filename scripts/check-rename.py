"""Crash an instrumented tmpfs-only union view. No live project or mounts."""
from pathlib import Path
import subprocess as sp
import os,errno,sys
root=Path('/volumes')
assert Path('/run/samba').is_dir() and Path('/work').is_dir()
for k in ('disk1','cache'):
    assert sp.check_output(['stat','-f','-c','%T',root/k],text=True).strip()=='tmpfs'
    assert not list((root/k).iterdir())

def setup(name,flags=None):
    roots=[root/k/name for k in ('cache','disk1')]
    for j,d in enumerate(roots):
        if not d.exists():
            (d/'Old').mkdir(parents=True)
            (d/'Old'/str(j)).write_bytes(os.urandom(4096))
    code="""import {view} from './views.mjs';
      const [name,hot,cold]=process.argv.slice(1);
      console.log(view(name,hot,cold,true,1024,["a","b"]));"""
    return Path(sp.check_output(['node','--input-type=module','-e',code,name,*map(str,roots)],
        text=True,env=dict(os.environ,**(flags or {})),stderr=sp.PIPE).strip()),roots

def lose(name,flag):
    view,roots=setup(name,{flag:'1'})
    content=[(view/'Old'/str(i)).read_bytes() for i in [0,1]]
    try:(view/'Old').rename(view/'New')
    except OSError as e:assert e.errno in (errno.EIO,errno.ENOTCONN,errno.ECONNABORTED),e
    else:raise AssertionError('expected interrupted rename')
    if flag=='MINI_FAIL_SECOND':
        assert all((view/'Old'/str(j)).read_bytes()==content[j] for j in [0,1])
        assert not (view/'New').exists()
        print('second branch failure -> first rename rolled back PASS')
        return
    assert (roots[0]/'New').exists() and (roots[1]/'Old').exists()
    sp.run(['umount','-l',view],check=True)
    view.rmdir()
    # On a real container restart /run/samba is a fresh tmpfs.
    view.with_name(view.name.replace("union-","gate-")).unlink()
    if name=='Conflict':
        (roots[1]/'New').mkdir()
        try:setup(name)
        except sp.CalledProcessError:pass
        else:raise AssertionError('conflicting directory replaced')
        assert (roots[1]/'Old/1').read_bytes()==content[1]
        (roots[1]/'New').rmdir()
        print('unrelated destination blocks recovery PASS')
    view,_=setup(name)
    assert all((view/'New'/str(j)).read_bytes()==content[j] for j in [0,1])
    assert not (view/'Old').exists() and not list(Path('/work').glob('rename-*'))
    print('lost FUSE daemon halfway -> remount replay PASS')

lose('Rollback','MINI_FAIL_SECOND')
lose('Interrupted','MINI_KILL_AFTER_FIRST')
lose('Conflict','MINI_KILL_AFTER_FIRST')
