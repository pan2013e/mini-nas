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

def replacement_checks():
    # The replacement stays on the source branch, including when the target
    # descriptor remains open. No copying, no partially populated target.
    for reverse in (False,True):
        for cut,code in [('',0),('INTENT',91),('RENAME',92),('SYNC',93),('UNLINK',94)]:
            source,dest=(data,hot) if reverse else (hot,data)
            (source/'new').write_bytes(b'new content')
            (dest/'doc').write_bytes(b'previous')
            identity=(source/'new').stat().st_ino
            os.setxattr(source/'new','user.version',b'2')
            proc=start(fault=True,extra={'CUT_REPLACE_'+cut:'1'} if cut else {})
            if not cut:
                with (mount/'doc').open('rb') as old:
                    os.replace(mount/'new',mount/'doc')
                    assert old.read()==b'previous'
            else:
                try:os.replace(mount/'new',mount/'doc')
                except OSError:pass
                assert proc.wait(timeout=4)==code
                sp.run(['umount','-l',mount],check=True)
                assert (state/'replace').is_file()
                if cut=='RENAME':
                    record=(state/'replace').read_bytes()
                    (state/'replace').write_bytes(record[:-1])
                    start(expect=False)
                    assert (source/'doc').read_bytes()==b'new content'
                    assert (dest/'doc').read_bytes()==b'previous'
                    (state/'replace').write_bytes(record)
                proc=start()
            assert not (state/'replace').exists()
            if cut=='INTENT':
                assert (mount/'doc').read_bytes()==b'previous'
                assert (mount/'new').read_bytes()==b'new content'
                os.replace(mount/'new',mount/'doc')
            assert (mount/'doc').read_bytes()==b'new content'
            assert (source/'doc').stat().st_ino==identity
            assert not (mount/'new').exists() and not (dest/'doc').exists()
            assert os.getxattr(mount/'doc','user.version')==b'2'
            (mount/'doc').unlink()
            stop(proc)
    print('NATIVE two-way replacement, old FD, xattr, damaged log and 8 crash replays PASS')

replacement_checks()

def slow_probe():
    for detach in (False,True):
        proc=start(extra={'SLOW_PROBE':'1'},fault=True)
        f=(mount/'slow').open('w+b',buffering=0)
        f.write(b'alive')
        (state/'pause-probe').touch()
        wait_for(lambda:not (state/'pause-probe').exists())
        time.sleep(2.15)
        if detach:(data.parent/'.mini-nas-volume').unlink()
        then=time.monotonic()
        try:
            assert os.pread(f.fileno(),5,0)==b'alive' and not detach
            elapsed=time.monotonic()-then
            assert 0.3<elapsed<3,elapsed
            print('NATIVE delayed 3s proof, suspended request seconds',round(elapsed,3),'PASS')
        except OSError:
            assert detach
        finally:
            try:f.close()
            except OSError:assert detach
        if detach:
            proc.wait(timeout=5)
            assert (hot/'slow').read_bytes()==b'alive'
            (data.parent/'.mini-nas-volume').write_text('2'*32)
            (hot/'slow').unlink()
        else:
            (mount/'slow').unlink()
            stop(proc)
    print('NATIVE marker removed during slow probe, open handle denied PASS')
slow_probe()

# Keep a writer and reader open across an editor's rename and make sure
# NOREPLACE and incomplete data can never destroy the good old path.
def save_races():
    import ctypes
    (data/'old').write_bytes(b'old')
    (hot/'temp').write_bytes(b'edit')
    proc=start()
    libc=ctypes.CDLL(None,use_errno=True)
    rc=libc.renameat2(-100,bytes(mount/'temp'),-100,bytes(mount/'old'),1)
    assert rc==-1 and ctypes.get_errno()==errno.EEXIST
    marker=state/('incomplete-0-'+str((hot/'temp').stat().st_ino))
    marker.touch()
    try:os.replace(mount/'temp',mount/'old')
    except OSError:pass
    else:raise AssertionError('short write overwrote existing file')
    assert (data/'old').read_bytes()==b'old' and (hot/'temp').read_bytes()==b'edit'
    marker.unlink()
    with (mount/'temp').open('ab',buffering=0) as f:
        with ThreadPoolExecutor(2) as pool:
            writes=pool.submit(lambda:[f.write(b'z') for _ in range(400)])
            os.replace(mount/'temp',mount/'old')
            assert sum(writes.result())==400
    assert (mount/'old').read_bytes()==b'edit'+400*b'z'
    (mount/'old').unlink()
    stop(proc)
    print('NATIVE concurrent writer, incomplete source and NOREPLACE PASS')
save_races()

def split_meta():
    proc=start()
    folder=mount/'shared-meta'
    folder.mkdir()
    (folder/'item').write_bytes(b'data')
    assert move('shared-meta/item').returncode==0
    (folder/'local').write_bytes(b'cache')
    folder.chmod(0o750)
    os.setxattr(folder,'user.tint',b'blue')
    os.utime(folder,(1711111111,1711111111))
    for base in (hot,data):
        d=base/folder.name
        assert d.stat().st_mode&0o777==0o750 and d.stat().st_mtime==1711111111
        assert os.getxattr(d,'user.tint')==b'blue'
    os.removexattr(folder,'user.tint')
    for base in (hot,data):
        assert 'user.tint' not in os.listxattr(base/folder.name)
    (folder/'item').unlink()
    (folder/'local').unlink()
    folder.rmdir()
    stop(proc)
    print('NATIVE directory modes, timestamps and xattrs mirrored PASS')
split_meta()

def test_name_query():
    # Exercise the same restricted dir ioctl as the optional Samba module.
    proc=start(extra={'TIER_NAME_HINTS':'1'})
    name='lookup'
    folder=mount/name
    folder.mkdir()
    def ask(parent,part):
        fd=os.open(parent,os.O_RDONLY|os.O_DIRECTORY)
        try:
            return fcntl.ioctl(fd,0x4100b741,bytearray(os.fsencode(part).ljust(256,b'\0')))
        finally:os.close(fd)
    def absent(part):
        return ask(folder,part)==0x544e
    assert absent('summer')
    item=folder/'Summer'
    item.write_bytes(b'proof')
    assert not absent('SUMMER') and not absent('summer')
    assert absent('winter')
    item=item.rename(folder/'Winter')
    assert not absent('WINTER')
    assert move(name+'/Winter').returncode==0
    assert not absent('winter') and item.read_bytes()==b'proof'
    item.unlink()
    item.write_bytes(b'recreated')
    assert not absent('WINTER')
    item.unlink()
    # Query only proves absence. Even a spelling that projects onto
    # another key (composed, decomposed or ignored symbols) must fall back.
    pairs=[('中文','中文'),('相册-A.JPG','相册-a.jpg'),('旅行📷1','旅行📷1'),
           ('文档-Café','文档-CAFE\u0301'),('A\u030A','Å'),('豈','豈'),
           ('emoji📷','emoji🧩'),('𠮷野家','𠮷野家'),('长'*83+'.TXT','长'*83+'.txt')]
    for n,alias in pairs:
        item=folder/n
        item.write_bytes(b'unchanged')
        assert not absent(n) and not absent(alias),(n,alias)
        assert item.read_bytes()==b'unchanged'
    assert absent('unknown') and absent('不存在-019')
    assert not absent('📷') and not absent('🧩')
    assert move(name+'/相册-A.JPG').returncode==0
    assert not absent('相册-a.jpg')
    for n,_ in pairs:(folder/n).unlink()
    for invalid in [b'\xc0\x80',b'\xe4\xb8',b'\xed\xa0\x80',b'\xf4\x90\x80\x80',b'\x80',b'\xff']:
        assert not absent(invalid)
    raw=os.fsencode(folder)+b'/bad-\xff'
    os.close(os.open(raw,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600))
    assert not absent('otherwise-missing')
    os.unlink(raw)
    folder.rmdir()
    folder.mkdir()
    assert absent('other')
    tmp=mount/'swapin'
    tmp.mkdir()
    (tmp/'Inside').touch()
    folder.rmdir()
    tmp.rename(folder)
    assert not absent('inside')
    (folder/'Inside').unlink()
    folder.rmdir()
    folder.mkdir()
    # Warm more directories than fit in the bounded filters. A previous
    # miss must not mask a create, a cross-parent rename or a moved tree.
    parents=[folder/('branch-%d'%i) for i in range(7)]
    for parent in parents:parent.mkdir()
    for parent in parents:assert ask(parent,'résumé.txt')==0x544e
    for i,parent in enumerate(parents):
        dest=parents[(i+1)%len(parents)]
        assert ask(parent,'cold-%d'%i)==0x544e
        assert ask(dest,'target-%d'%i)==0x544e
        item=parent/('Cold-%d'%i)
        item.write_bytes(b'payload')
        assert ask(parent,'cold-%d'%i)!=0x544e
        item=item.rename(dest/('Target-%d'%i))
        assert ask(dest,'target-%d'%i)!=0x544e and item.read_bytes()==b'payload'
        item.unlink()
    for parent in parents[-4:]:assert ask(parent,'missing-name')==0x544e
    (parents[3]/'résumé.txt').touch()
    assert ask(parents[3],'RÉSUMÉ.TXT')!=0x544e
    parents[2].rmdir()
    parents[3].rename(parents[2])
    assert ask(parents[2],'RÉSUMÉ.TXT')!=0x544e
    (parents[2]/'résumé.txt').unlink()
    parents[3].mkdir()
    def parallel(i):
        p=parents[i%len(parents)]
        q=parents[(i+3)%len(parents)]
        name='资料-Mix-%d'%i
        check='rename-'+name
        ask(p,name)
        (p/name).write_bytes(str(i).encode())
        assert ask(p,name.lower())!=0x544e
        (p/name).rename(q/check)
        assert ask(q,check.upper())!=0x544e
        assert (q/check).read_bytes()==str(i).encode()
        (q/check).unlink()
    with ThreadPoolExecutor(4) as pool:list(pool.map(parallel,range(240)))
    for parent in parents:parent.rmdir()
    print('NATIVE interleaved negative filters, eviction, canonical aliases and renamed trees PASS')
    def race(i):
        name='混合Mix'+str(i)
        p=folder/name
        p.write_bytes(str(i).encode())
        assert not absent(name.lower())
        p.rename(folder/(name+'B'))
        assert not absent(name.lower()+'b')
        (folder/(name+'B')).unlink()
    with ThreadPoolExecutor(4) as pool:list(pool.map(race,range(240)))
    folder.rmdir()
    stop(proc)
    print('NATIVE negative lookup, aliases, Unicode projection and fallback, generation and concurrent writes PASS')
test_name_query()

def wide_rewind():
    big='wide-list'
    for base in (hot,data):
        (base/big).mkdir()
    names={'r%05d'%i for i in range(10000)}
    for i,key in enumerate(sorted(names)):
        ((hot if i&1 else data)/big/key).touch()
    proc=start()
    folder=mount/big
    for i in range(2):assert os.listdir(folder)==sorted(names)
    fd=os.open(folder,os.O_RDONLY|os.O_DIRECTORY)
    assert set(os.listdir(fd))==names
    (folder/'r00000').rename(folder/'replaced')
    names.remove('r00000')
    names.add('replaced')
    assert os.listdir(folder)==sorted(names)
    os.lseek(fd,0,os.SEEK_SET)
    assert os.listdir(fd)==sorted(names)
    os.close(fd)
    stop(proc)
    for base in (hot,data):
        for p in (base/big).iterdir():p.unlink()
        (base/big).rmdir()
    print('NATIVE wide listing, split layers, rewind and cache invalidation PASS')
wide_rewind()

def nested_deletes():
    proc=start()
    folder=mount/'parent'/'child'
    folder.mkdir(parents=True)
    for i in range(16):
        f=folder/('删除'+str(i))
        f.write_bytes(str(i).encode())
        if i%2:assert move(str(f.relative_to(mount))).returncode==0
        v=b'flags-'+str(i).encode()
        os.setxattr(f,'user.DOSATTRIB',v)
        assert os.getxattr(f,'user.DOSATTRIB')==v
        os.setxattr(f,'user.DOSATTRIB',b'changed')
        assert os.getxattr(f,'user.DOSATTRIB')==b'changed'
        os.removexattr(f,'user.DOSATTRIB')
        try:os.getxattr(f,'user.DOSATTRIB')
        except OSError as err:assert err.errno==errno.ENODATA
        else:raise AssertionError('stale DOS attributes')
        with f.open('rb') as kept:
            f.unlink()
            f.write_bytes(b'new')
            assert f.read_bytes()==b'new' and kept.read()==str(i).encode()
        f.unlink()
    assert not list(folder.iterdir())
    folder.rmdir()
    folder.parent.rmdir()
    stop(proc)
    print('NATIVE nested delete, old handles, same-name recreation and DOS attribute updates PASS')
nested_deletes()

def same_layer_saves():
    for layer,tree in enumerate((hot,data)):
        (tree/'good').write_bytes(b'saved')
        t=tree/'edit'
        t.write_bytes(b'partial')
        marker=state/f'incomplete-{layer}-{t.stat().st_ino}'
        proc=start(fault=True,extra={'FAIL_FILE_SYNC':'1'})
        with (mount/'edit').open('r+b') as f:
            try:os.fsync(f.fileno())
            except OSError as e:assert e.errno==errno.EIO
            else:raise AssertionError('file sync fault missing')
        assert marker.is_file()
        (mount/'edit').rename(mount/'inspect')
        try:os.replace(mount/'inspect',mount/'good')
        except OSError as e:assert e.errno in (errno.EIO,errno.EEXIST)
        else:raise AssertionError('incomplete source replaced good file')
        assert (tree/'good').read_bytes()==b'saved' and (tree/'inspect').read_bytes()==b'partial'
        assert move('inspect').returncode!=0
        stop(proc)
        marker.unlink()
        (tree/'inspect').unlink()
        (tree/'good').unlink()
    print('NATIVE failed file sync, same-layer replacement on either layer PASS')
same_layer_saves()

def rebound_directory():
    proc=start(fault=True,extra={'FAIL_SECOND_SYNC':'1'})
    folder=mount/'Album'
    folder.mkdir()
    (folder/'photo').write_bytes(b'photo')
    fd=os.open(folder,os.O_RDONLY|os.O_DIRECTORY)
    assert os.listdir(fd)==['photo']
    os.fsync(fd)
    folder.rename(mount/'Trip')
    folder.mkdir()
    (folder/'unrelated').touch()
    assert move('Trip/photo').returncode==0
    # Force fsyncdir before the rewind can repair the handle.
    try:os.fsync(fd)
    except OSError as e:assert e.errno==errno.EIO
    else:raise AssertionError('new second branch omitted from directory sync')
    os.lseek(fd,0,os.SEEK_SET)
    assert os.listdir(fd)==['photo']
    os.close(fd)
    (folder/'unrelated').unlink()
    folder.rmdir()
    (mount/'Trip/photo').unlink()
    (mount/'Trip').rmdir()
    stop(proc)
    print('NATIVE renamed directory, reused old name, new branch fsync and rewind PASS')
rebound_directory()

# Real v2 layout: FinderInfo followed by a variable length resource fork.
def ad_fixture(raw):
    return (struct.pack('>II16sH',0x51607,0x20000,b'Mac OS X',2)+
            struct.pack('>IIIIII',9,50,32,2,82,len(raw))+bytes(32)+raw)

def pair_checks():
    name='相册 É📷.dat'
    side='._'+name
    keys=(name,side)
    body=(b'main file',ad_fixture(os.urandom(1024*1024+51)))
    def make():
        for key,b in zip(keys,body):
            p=hot/key
            p.write_bytes(b)
            p.chmod(0o640)
            os.setxattr(p,'user.test',key.encode())
    def verify(folder):
        other=data if folder==hot else hot
        for key,b in zip(keys,body):
            p=folder/key
            assert p.read_bytes()==b and (mount/key).read_bytes()==b
            assert p.stat().st_nlink==1 and p.stat().st_mode&0o777==0o640
            assert os.getxattr(p,'user.test')==key.encode()
            assert not (other/key).exists()
        assert not (state/'publish').exists() and not list(data.glob('.tierfs-*'))
    def clear():
        for key in keys:(mount/key).unlink()
    def crash(point):
        proc=start(fault=True,extra={'CUT_PAIR':point})
        assert move(name).returncode and proc.wait(timeout=8)==95,point
        sp.run(['umount','-l',mount],check=True)
        assert (state/'publish').exists()
    make()
    proc=start()
    assert move(side).returncode
    for key in keys:
        with (mount/key).open('rb') as reader:
            assert move(name).returncode and reader.read(1)
        marker=state/f'incomplete-0-{(hot/key).stat().st_ino}'
        marker.touch()
        assert move(name).returncode
        marker.unlink()
    verify(hot)
    (data/side).write_bytes(b'foreign')
    assert move(name).returncode and (data/side).read_bytes()==b'foreign'
    (data/side).unlink()
    for malformed in (b'not metadata',body[1][:50],body[1][:38]+struct.pack('>III',2,50,1)+bytes(32)):
        (mount/side).write_bytes(malformed)
        assert move(name).returncode and (hot/side).read_bytes()==malformed
    (mount/side).write_bytes(body[1])
    assert move(name).returncode==0
    verify(data)
    clear()
    stop(proc)
    print('NATIVE AppleDouble busy, markers, conflict, malformed entries, full fork and xattrs PASS')
    for point in ('intent','data','verified','link','links','commit','source','sources','cleanup','clean'):
        make()
        crash(point)
        committed=point in ('commit','source','sources','cleanup','clean')
        if point in ('links','commit'):
            start(extra={'CUT_PAIR':'replay'},fault=True,expect=False)
            assert (state/'publish').exists()
        proc=start()
        verify(data if committed else hot)
        clear()
        stop(proc)
    print('NATIVE AppleDouble 10 cut points and interrupted replay both ways PASS')
    make()
    crash('source')
    path=data/name
    old=path.stat()
    path.write_bytes(b'X'*len(body[0]))
    os.utime(path,ns=(old.st_atime_ns,old.st_mtime_ns))
    start(expect=False)
    assert (hot/side).exists() and (state/'publish').exists()
    path.write_bytes(body[0])
    os.utime(path,ns=(old.st_atime_ns,old.st_mtime_ns))
    proc=start()
    verify(data)
    clear()
    stop(proc)
    print('NATIVE AppleDouble corrupted sole target blocks replay before companion removal PASS')
pair_checks()

def case_checks():
    env={'TIER_SMB_CASE':'1'}
    def crash(point,src,dst):
        proc=start(fault=True,extra=dict(env,CUT_CASE=str(point)))
        try:(mount/src).rename(mount/dst)
        except OSError:pass
        assert proc.wait(timeout=5)==96,point
        sp.run(['umount','-l',mount],check=True)
        assert (state/'rename').exists()
    src,dst='旅行-Photo.JPG','旅行-photo.jpg'
    payload=os.urandom(16385)
    for layer,points in ((hot,[1,2]),(data,[3,4])):
        for point in points:
            p=layer/src
            p.write_bytes(payload)
            os.setxattr(p,'user.proof',b'kept')
            ino=p.stat().st_ino
            crash(point,src,dst)
            proc=start(extra=env)
            assert (mount/dst).read_bytes()==payload and not (mount/src).exists()
            assert (layer/dst).stat().st_ino==ino and os.getxattr(layer/dst,'user.proof')==b'kept'
            assert not (state/'rename').exists() and not list(layer.glob('.tierfs-case-*'))
            (mount/dst).unlink()
            stop(proc)
    for point in range(1,5):
        for layer,key in ((hot,'a'),(data,'b')):
            (layer/src).mkdir()
            (layer/src/key).write_bytes(payload)
        crash(point,src,dst)
        proc=start(extra=env)
        assert sorted(os.listdir(mount/dst))==['a','b']
        for name in ['a','b']:
            assert (mount/dst/name).read_bytes()==payload
            (mount/dst/name).unlink()
        (mount/dst).rmdir()
        stop(proc)
    (hot/src).write_bytes(payload)
    crash(1,src,dst)
    (hot/dst).write_text('unrelated')
    start(expect=False,extra=env)
    assert (state/'rename').exists() and (hot/dst).read_text()=='unrelated'
    (hot/dst).unlink()
    proc=start(extra=env)
    assert (mount/dst).read_bytes()==payload
    (mount/dst).unlink()
    stop(proc)
    print('NATIVE case replay on both layers, split directories and collision hold PASS')
case_checks()

def upload_grace():
    # Linux _IOW(0xb7, 0x44, unsigned int), as in name-query.h.
    request = 0x4004b744
    payload = os.urandom(1048576)
    notice = struct.pack('I', 1)
    proc = start(extra={'TIER_NAME_HINTS':'1'})
    p = mount/'interrupted.bin'
    with p.open('xb') as f:
        f.write(payload)
        f.flush()
        os.fsync(f.fileno())
        fcntl.ioctl(f.fileno(), request, notice)
    marker = state / ('interrupted-0-' + str((hot/p.name).stat().st_ino))
    assert marker.read_bytes()==b'/interrupted.bin'
    with p.open('rb') as f:
        try:fcntl.ioctl(f.fileno(), request, notice)
        except OSError as e:assert e.errno == errno.EBADF
        else:raise AssertionError('read-only notice')
    stop(proc)
    proc = start(extra={'TIER_NAME_HINTS':'1'})
    p = p.rename(mount/'renamed-prefix')
    assert move(p.name).returncode != 0 and p.read_bytes() == payload
    assert not (data/p.name).exists()
    (mount/'other.bin').write_bytes(payload)
    assert move('other.bin').returncode == 0
    assert (data/'other.bin').read_bytes() == payload
    os.utime(marker, (1,1))
    assert move(p.name).returncode == 0 and (data/p.name).read_bytes() == payload
    stop(proc)
    hard = state/'incomplete-0-999999'
    hard.touch()
    os.utime(hard, (1,1))
    proc = start(extra={'TIER_NAME_HINTS':'1'})
    wait_for(lambda:not marker.exists())
    assert hard.exists()
    stop(proc)
    print('NATIVE disconnect grace, read-only rejection, remount, expiry and hard marker separation PASS')

upload_grace()
