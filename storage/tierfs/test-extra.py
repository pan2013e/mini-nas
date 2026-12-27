import struct,fcntl,sys
def deny(fn):
    try:fn()
    except PermissionError:return
    raise AssertionError('expected denial')
def actor(uid,fn):
    pid=os.fork()
    if not pid:
        os.setgroups([])
        os.setgid(uid)
        os.setuid(uid)
        os.umask(0o027)
        try:fn()
        except BaseException:
            import traceback
            traceback.print_exc()
            os._exit(1)
        os._exit(0)
    assert os.waitpid(pid,0)[1]==0
def acl(who):
    return struct.pack('<I',2)+b''.join(struct.pack('<HHI',t,m,u) for t,m,u in [
        (1,7,0xffffffff),(2,4,who),(4,0,0xffffffff),(16,4,0xffffffff),(32,0,0xffffffff)])
def acl_tests():
    hot.chmod(0o777)
    data.chmod(0o777)
    proc=start(extra={'TIER_POSIX_ACL':'1'})
    p=mount/'users'
    actor(20000,lambda:p.mkdir())
    assert p.stat().st_uid==p.stat().st_gid==20000 and (p.stat().st_mode&0o777)==0o750, p.stat()
    actor(20000,lambda:p.chmod(0o711))
    k='system.posix_acl_access'
    default='system.posix_acl_default'
    f=p/'test'
    actor(20000,lambda:f.write_bytes(b'owned'))
    actor(20001,lambda:deny(f.read_bytes))
    actor(20000,lambda:os.setxattr(f,k,acl(20001)))
    def check(f):
        assert f.read_bytes()==b'owned'
        deny(lambda:f.write_bytes(b'bad'))
        deny(lambda:os.setxattr(f,k,acl(20002)))
        deny(lambda:f.chmod(0o777))
    actor(20001,lambda:check(f))
    actor(20002,lambda:deny(f.read_bytes))
    actor(20000,lambda:os.setxattr(p,default,acl(20001)))
    g=p/'inherited'
    actor(20000,lambda:g.write_bytes(b'owned'))
    actor(20001,lambda:check(g))
    for target in (f,g):
        assert move('users/'+target.name).returncode==0
        assert os.getxattr(data/'users'/target.name,k)==os.getxattr(target,k)
        actor(20001,lambda:check(target))
        actor(20002,lambda:deny(target.read_bytes))
    actor(20000,lambda:os.removexattr(f,k))
    actor(20001,lambda:deny(f.read_bytes))
    stop(proc)
    print('NATIVE ACL 3 UIDs owner, umask, access, inheritance, denial, move, revocation PASS')
def metadata_checks():
    proc=start()
    p=mount/'fast'
    p.write_bytes(b'one')
    k='user.probe'
    def missing():
        try:os.getxattr(p,k)
        except OSError as e:assert e.errno==errno.ENODATA
        else:raise AssertionError('stale xattr')
    for i in range(100):
        missing()
        os.setxattr(p,k,bytes([i]))
        for _ in range(2):assert os.getxattr(p,k)==bytes([i])
        os.removexattr(p,k)
    missing()
    os.setxattr(p,k,b'value')
    assert os.getxattr(p,k)==b'value'
    p.rename(mount/'other')
    p.write_bytes(b'new')
    missing()
    with p.open('rb') as f:
        p.unlink()
        assert f.read()==b'new'
    p.write_bytes(b'reused')
    missing()
    print('NATIVE xattr invalidation, name reuse and unlinked FD PASS')
    for method in ('flock','lockf'):
        holder=sp.Popen([sys.executable,'-c',f"""import fcntl,time
f=open('/lab/pool/fast','r+b')
fcntl.{method}(f,fcntl.LOCK_EX{',4,0' if method=='lockf' else ''})
print('held',flush=True)
time.sleep(10)"""],stdout=sp.PIPE)
        try:
            assert holder.stdout.readline()==b'held\n'
            with p.open('r+b') as contender:
                lock=getattr(fcntl,method)
                if method=='lockf':lock(contender,fcntl.LOCK_EX|fcntl.LOCK_NB,4,4)
                try:lock(contender,fcntl.LOCK_EX|fcntl.LOCK_NB)
                except BlockingIOError:pass
                else:raise AssertionError(method)
                assert move('fast').returncode!=0
                holder.kill()
                holder.wait(timeout=3)
                lock(contender,fcntl.LOCK_EX|fcntl.LOCK_NB)
        finally:
            if holder.poll() is None:holder.kill()
            holder.wait()
    assert move('fast').returncode==0
    print('NATIVE local flock and byte ranges, SIGKILL release PASS')
    def stress(i):
        a=mount/f'a-{i}'
        b=mount/f'b-{i}'
        for j in range(250):
            v=hashlib.sha256(f'{i}-{j}'.encode()).digest()
            a.write_bytes(v)
            a.rename(b)
            assert b.read_bytes()==v
            b.unlink()
    def fds():return len(os.listdir('/proc/%d/fd'%proc.pid))
    before=fds()
    with ThreadPoolExecutor(8) as t:list(t.map(stress,range(8)))
    time.sleep(.2)
    after=fds()
    assert after<=before+2,(before,after)
    print('NATIVE 2000 concurrent create-rename-read-delete cycles PASS fds',before,after)
    stop(proc)
def crash_loop():
    value=os.urandom(1048593)
    for i in range(24):
        cut=['CUT_COPY','CUT_PUBLISH','CUT_SOURCE'][i%3]
        proc=start(extra={cut:'1'},fault=True)
        name='cycle'+str(i)
        p=mount/name
        p.write_bytes(value)
        os.setxattr(p,'user.probe',b'v')
        assert move(name).returncode!=0
        assert proc.wait(timeout=5)==(86 if cut=='CUT_PUBLISH' else -9)
        sp.run(['umount','-l',mount],check=True)
        assert (state/'publish').is_file()
        proc=start()
        assert p.read_bytes()==value and os.getxattr(p,'user.probe')==b'v'
        assert (hot/name).exists()!=(data/name).exists()
        assert (data/name).exists()==(cut=='CUT_SOURCE')
        assert not list(data.glob('.tierfs-*')) and not (state/'publish').exists()
        p.unlink()
        stop(proc)
    print('NATIVE 24 remount cycles across copy, link, source deletion PASS')
acl_tests()
metadata_checks()
crash_loop()

def corruption():
    name='conflict'
    content=os.urandom(1048593)
    proc=start(crash=True)
    (mount/name).write_bytes(content)
    assert move(name).returncode!=0 and proc.wait(timeout=5)==86
    sp.run(['umount','-l',mount],check=True)
    # Preserve the same size and inode, but alter the linked destination.
    damaged=bytes([content[0]^1])+content[1:]
    (data/name).write_bytes(damaged)
    start(expect=False)
    assert (state/'publish').is_file()
    assert (hot/name).read_bytes()==content and (data/name).read_bytes()==damaged
    # Restore only our deliberately corrupted synthetic bytes.
    (data/name).write_bytes(content)
    record=(state/'publish').read_bytes()
    altered=bytearray(record)
    altered[2048]^=0x80
    (state/'publish').write_bytes(altered)
    start(expect=False)
    assert (hot/name).read_bytes()==(data/name).read_bytes()==content
    print('NATIVE same-size journal corruption refused PASS')
    (state/'publish').write_bytes(record[:-1])
    start(expect=False)
    assert (hot/name).read_bytes()==(data/name).read_bytes()==content
    (state/'publish').write_bytes(record)
    proc=start()
    assert (mount/name).read_bytes()==content and not (data/name).exists()
    stop(proc)
    print('NATIVE refused mismatched destination and truncated record, preserved both PASS')
corruption()
