"""SMB3 application compatibility fixture, only the disposable Photos service."""
import hashlib
import os
import time
import uuid
from smbprotocol.connection import Connection
from smbprotocol.session import Session
from smbprotocol.tree import TreeConnect
from smbprotocol.open import Open, SMB2QueryInfoRequest, SMB2QueryInfoResponse, SMB2SetInfoRequest
from smbprotocol.file_info import FileRenameInformation
from smbprotocol.create_contexts import SMB2CreateRequestLeaseV2, SMB2CreateEABuffer, SMB2CreateContextRequest
from smbprotocol.exceptions import SMBResponseException

if not __debug__ or os.getenv('SAVE_FIXTURE')!='disposable':raise SystemExit('use check-web-apply.py')
conn=Connection(uuid.uuid4(),'127.0.0.1',445,require_signing=True)
conn.connect(timeout=5)
session=Session(conn,'editor',os.environ['PASSWD'],require_encryption=False)
session.connect()
tree=TreeConnect(session,r'\\127.0.0.1\Photos')
tree.connect()
print('SMB dialect',hex(conn.dialect),flush=True)


def handle(name, access=0x80000000, create=False, sharing=7, lease=0):
    f=Open(tree,name)
    ctx=[]
    if lease:
        c=SMB2CreateRequestLeaseV2()
        c['lease_key']=uuid.uuid4().bytes
        c['lease_state']=lease
        c["parent_lease_key"]=bytes(16)
        c["epoch"]=bytes(2)
        ctx.append(c)
    reply=f.create(2,access,0x80,sharing,2 if create else 1,0x40,
                   create_contexts=ctx,oplock_level=0xff if lease else 0)
    if lease:
        assert reply and len(reply)==1,reply
        actual=reply[0]['lease_state'].get_value()
        assert actual==(lease&~2),(lease,actual)
    return f


def send(msg,f):
    msg['file_id']=f.file_id
    request=conn.send(msg,session.session_id,tree.tree_connect_id)
    return conn.receive(request,timeout=6)['data'].get_value()


def dacl(f):
    msg=SMB2QueryInfoRequest()
    msg['info_type']=3
    msg['additional_information']=4
    msg['output_buffer_length']=65536
    response=SMB2QueryInfoResponse()
    response.unpack(send(msg,f))
    return response['buffer'].get_value()


def set_info(f,raw,security=False):
    msg=SMB2SetInfoRequest()
    msg['info_type']=3 if security else 1
    msg['file_info_class']=0 if security else 10
    msg['additional_information']=4 if security else 0
    msg['buffer']=raw
    send(msg,f)


def replace(f,target):
    info=FileRenameInformation()
    info['replace_if_exists']=True
    info['file_name']=target
    set_info(f,info.pack())


def put(name,payload):
    f=handle(name,access=0xc0000000,create=True,sharing=0,lease=7)
    assert f.write(payload)==len(payload)
    f.flush()
    f.close()


def read(name):
    f=handle(name,lease=3)
    raw=f.read(0,f.end_of_file)
    f.close()
    return raw


target=uuid.uuid4().hex[:8]+'-快速保存.docx'
put(target,b'initial')
print('RWH -> RW and RH -> R',read(target),flush=True)
for i in range(30):
    temp=target+'-replace%d.tmp'%i
    payload=hashlib.sha256(str(i).encode()).digest()*128
    put(temp,payload)
    old=handle(target,access=0x80110000)
    expected=dacl(old)
    old.close()
    # ReplaceFileW documented access set, including DELETE and WRITE_DAC.
    f=handle(temp,access=0xc0150000,sharing=0)
    if i==0:
        assert dacl(f)==expected
        # A different effective ACL must be rejected. Remove the first
        # ordinary allow ACE's data-read bit on the disposable temp only.
        changed=bytearray(expected)
        first=int.from_bytes(changed[16:20],"little")+8
        assert changed[first]==0
        changed[first+4]^=1
        try:set_info(f,bytes(changed),True)
        except SMBResponseException as err:assert err.status==0xc0000022,err
        else:raise AssertionError("unexpected DACL change accepted")
        assert dacl(f)==expected
        print("PASS changed ACL refused and descriptor preserved",flush=True)
    set_info(f,expected,True)
    assert dacl(f)==expected
    replace(f,target)
    f.close()
    assert read(target)==payload
print('PASS 30 metadata-preserving replacements',flush=True)

for i in range(300):
    temp=target+'-edit%d.tmp'%i
    payload=hashlib.sha256(os.urandom(64)).digest()*128
    put(temp,payload)
    f=handle(temp,access=0x10000)
    replace(f,target)
    f.close()
    assert read(target)==payload
print('PASS 300 rapid saves with flush, reopen, overwrite, readback',flush=True)

put(target+'.hold',b'kept')
old=handle(target,sharing=1)
f=handle(target+'.hold',access=0x10000)
try:
    replace(f,target)
except SMBResponseException as err:
    assert err.status in (0xc0000022,0xc0000043),err
else:raise AssertionError('an open target was replaced')
f.close()
assert old.read(0,old.end_of_file)==payload
old.close()
assert read(target+'.hold')==b'kept'
print('PASS real open conflict retained both versions',flush=True)

# Regression for a Windows editor reusing a single temp path. For a
# non-persistent DH2Q request on a transient file, keep R/W but not H.
from smbprotocol.create_contexts import SMB2CreateDurableHandleRequestV2
from smbprotocol.file_info import FileDispositionInformation
from smbprotocol.header import Commands, NtStatus
from smbprotocol.structure import BytesField, Structure
import struct
import unicodedata


def directory(path, create=False, pattern='*'):
    f=Open(tree,path)
    f.create(2,0x100081,0x10,7,2 if create else 1,1)
    try:
        if not create:
            return [item['file_name'].get_value().decode('utf-16-le')
                    for item in f.query_directory(pattern,12,flags=1)
                    if item['file_name'].get_value().decode('utf-16-le') not in ('.','..')]
    finally:f.close()


def delete(name):
    f=handle(name,0x10000)
    try:
        msg=SMB2SetInfoRequest()
        msg['info_type']=1
        msg['file_info_class']=13
        disp=FileDispositionInformation()
        disp['delete_pending']=True
        msg['buffer']=disp.pack()
        send(msg,f)
    finally:f.close()


def durable_create(name,body,temp):
    f=Open(tree,name)
    c=SMB2CreateRequestLeaseV2()
    c['lease_key']=uuid.uuid4().bytes
    c['lease_state']=7
    c['parent_lease_key']=bytes(16)
    c['epoch']=bytes(2)
    d=SMB2CreateDurableHandleRequestV2()
    d['create_guid']=uuid.uuid4()
    d['timeout']=30000
    resp=f.create(2,0xc0000000,0x80,3,2,0x40,create_contexts=[c,d],oplock_level=255)
    try:
        leases=[x['lease_state'].get_value() for x in resp if 'lease_state' in x.fields]
        assert leases==([5] if temp else [7]),leases
        assert f.write(body)==len(body)
        f.flush()
    finally:f.close()


def move(name,dest,overwrite=False):
    f=handle(name,0x10000)
    try:
        req=FileRenameInformation()
        req['replace_if_exists']=overwrite
        req['file_name']=dest
        set_info(f,req.pack())
    finally:f.close()


def recreate(parent,form,enum):
    directory(parent,True)
    a,b=[parent+'\\'+unicodedata.normalize(norm,'Photo-Café-Å.txt') for norm in ('NFC','NFD')]
    if form=='NFD':a,b=b,a
    put(a,b'one')
    if enum:directory(parent)
    if enum==2:
        for path in (a,b):assert directory(parent,pattern=path.split('\\')[-1])
    # An actual READ can hide the stale alias. Deliberately OPEN and CLOSE only.
    handle(b).close()
    delete(a)
    put(b,b'two')
    assert read(b)==b'two' and len(directory(parent))==1


class ByteLock(Structure):
    COMMAND=Commands.SMB2_LOCK
    def __init__(self,f,flags):
        self.fields={'payload':BytesField(size=48)}
        super().__init__()
        self['payload']=struct.pack('<HHI16sQQII',48,1,0,f.file_id,0,1,flags,0)


def byte_lock(f,flags):
    req=conn.send(ByteLock(f,flags),session.session_id,tree.tree_connect_id)
    conn.receive(req,timeout=5)


def ensure_locking(root):
    a=root+'\\lock.dat'
    b=root+'\\lock.tmp'
    put(a,b'old')
    put(b,b'new')
    for sharing in (0,3):
        f=handle(a,sharing=sharing)
        try:
            try:move(b,a,True)
            except SMBResponseException as err:assert err.status in (0xc0000022,0xc0000043),err
            else:raise AssertionError('real conflict ignored')
            assert f.read(0,3)==b'old'
        finally:f.close()
        assert read(b)==b'new'
    f=handle(a,0xc0000000)
    other=handle(a,0xc0000000)
    try:
        byte_lock(f,0x12)
        try:other.write(b'X',0)
        except SMBResponseException as err:assert err.status in (0xc0000054,0xc0000055),err
        else:raise AssertionError('byte lock ignored')
        assert other.write(b'Z',1)==1
        byte_lock(f,4)
        assert other.write(b'Y',0)==1
    finally:
        f.close()
        other.close()
    assert read(a)==b'YZd'
    move(b,a,True)
    assert read(a)==b'new'
    try:handle(a,0x80000)
    except SMBResponseException as err:assert err.status==0xc0000022,err
    else:raise AssertionError('WRITE_OWNER should be denied')


def explorer_eas(parent):
    # Explorer requests FILE_OVERWRITE_IF with ExtA when a destination
    # already exists. Rejection must preserve the old payload, including
    # when a valid user EA precedes the unsupported one.
    def create(path, disposition, attrs, keys):
        contexts=[]
        for key in keys:
            ea=SMB2CreateEABuffer()
            ea['ea_name']=key+b'\x00'
            ea['ea_value']=b'x'*402
            contexts.append(ea)
        if contexts:
            buffer=SMB2CreateContextRequest()
            buffer['buffer_name']=SMB2CreateEABuffer.NAME
            buffer['buffer_data']=SMB2CreateEABuffer.pack_multiple(contexts)
            contexts=[buffer]
        f=Open(tree,path)
        f.create(2,0x120197,attrs,3,disposition,0x44,create_contexts=contexts)
        try:
            assert f.write(b'new')==3
            f.flush()
        finally:f.close()

    normal=b'org.example.testprops'
    reserved=b'org.netatalk.Metadata'
    for leaf,attrs in [('.DS_Store',0x22),('photo.jpg',0x20)]:
        path=parent+'\\'+leaf
        for keys in ([reserved],[normal,reserved.upper()]):
            try:create(path,2,attrs,keys)
            except SMBResponseException as exc:assert exc.status==NtStatus.STATUS_EAS_NOT_SUPPORTED,exc
            else:raise AssertionError('unsupported EA created a file')
            assert leaf not in directory(parent)
        empty=handle(path,0x120197,create=True)
        empty.close()
        old=handle(path)
        stamp=old.last_write_time
        old.close()
        try:create(path,5,attrs,[reserved])
        except SMBResponseException as exc:assert exc.status==NtStatus.STATUS_EAS_NOT_SUPPORTED,exc
        else:raise AssertionError('empty file unexpectedly replaced')
        old=handle(path)
        try:assert old.end_of_file==0 and old.last_write_time==stamp
        finally:old.close()
        delete(path)
        put(path,b'original photo data')
        for disposition in (4,5):
            for keys in ([reserved],[normal,reserved.lower()]):
                try:create(path,disposition,attrs,keys)
                except SMBResponseException as exc:assert exc.status==NtStatus.STATUS_EAS_NOT_SUPPORTED,exc
                else:raise AssertionError('unsupported EA replaced a file')
                assert read(path)==b'original photo data'
        create(path,5,attrs,[normal])
        assert read(path)==b'new'
        delete(path)
        create(path,2,attrs,[])
        assert read(path)==b'new'
    print('PASS private EA rejection before creation or truncation, ordinary EA and data writes')


root='Windows-Test'
directory(root,True)
root=os.environ['SAVE_DIRECTORY'].replace('/','\\')
directory(root,True)
explorer_eas(root)
ensure_locking(root)
print('PASS deny-delete modes 0/3, byte lock, adjacent write, unlock and WRITE_OWNER')
durable_create(root+'\\normal.dat',b'normal',False)
for folder,suffix,back in [('docx','docx',True),('txt','txt',True),('delayed','txt',False)]:
    parent=root+'\\'+folder
    directory(parent,True)
    current=parent+'\\document.'+suffix
    tmp=parent+'\\~draft.tmp'
    put(current,b'seed')
    for i in range(100):
        body=os.urandom(8192+i)
        durable_create(tmp,body,True)
        move(tmp,current,True)
        if back:assert read(current)==body
    assert read(current)==body
    assert directory(parent)==['document.'+suffix]
    print('PASS 100 fixed temp saves',folder)

for form in ('NFC','NFD'):
    for enum in (0,1,2):
        for i in range(5):
            recreate(root+'\\'+form+str(enum)+'-'+str(i),form,enum)
print('PASS 30 NFC/NFD alias opens, deletes and immediate exclusive recreates')

for i in range(60):
    p=root+'\\case-'+str(i)
    directory(p,True)
    old,new=('Photo.jpg','photo.jpg') if i%2 else ('photo.jpg','Photo.jpg')
    a=p+'\\'+old
    b=p+'\\'+new
    put(a,b'photo')
    for src,dst,expected in [(a,b,new),(b,a,old)]:
        move(src,dst)
        assert directory(p)==[expected]
        assert read(dst)==b'photo'
print('PASS 120 case-only renames in 60 independent directories')


def leased_read(name,alternate):
    c=SMB2CreateRequestLeaseV2()
    c['lease_key']=uuid.uuid4().bytes
    c['lease_state']=7
    c['parent_lease_key']=bytes(16)
    c['epoch']=bytes(2)
    d=SMB2CreateDurableHandleRequestV2()
    d['create_guid']=uuid.uuid4()
    d['timeout']=30000
    f=Open(tree,name)
    resp=f.create(2,0x120089,0x80,7,1,0x40,create_contexts=[c,d],oplock_level=255)
    try:
        leases=[x['lease_state'].get_value() for x in resp if 'lease_state' in x.fields]
        assert leases==([5] if alternate else [7]),leases
    finally:f.close()


def parent_aliases():
    for i in range(20):
        p=root+'\\parent-'+str(i)
        directory(p,True)
        raw='Café-Å'
        a,b=[p+'\\'+unicodedata.normalize(form,raw) for form in ('NFC','NFD')]
        if i%2:a,b=b,a
        directory(a,True)
        src=a+'\\Photo.jpg'
        dest=b+'\\photo.jpg'
        put(src,b'body')
        move(src,dest)
        assert directory(a)==['photo.jpg'] and directory(b)==['photo.jpg']
        assert read(dest)==b'body'
    print('PASS 20 SMB renames with equivalent Unicode parent paths')


def durable_rename_probe():
    # A Windows redirector can request durability even on the metadata-only
    # source reopen. The next target probe may need to complete before the
    # redirector can issue SET_INFO. It must not be put on the delay queue.
    folder=root+'\\durable-probe'
    directory(folder,True)
    src=folder+'\\~draft.tmp'
    dst=folder+'\\draft.txt'
    put(src,b'old')
    move(src,dst,True)
    durable_create(src,b'new',True)
    ctx=SMB2CreateDurableHandleRequestV2()
    ctx['create_guid']=uuid.uuid4()
    ctx['timeout']=30000
    source=Open(tree,src)
    source.create(2,0x110080,0x80,7,1,0x40,create_contexts=[ctx])
    try:
        probe=handle(dst,0x100080,sharing=7)
        probe.close()
        replace(source,dst)
    finally:
        source.close()
    assert read(dst)==b'new' and directory(folder)==['draft.txt']
    print('PASS durable source reopen, target attributes and replace')


def overlap():
    parent=root+'\\concurrent'
    directory(parent,True)
    temp=parent+'\\~draft.tmp'
    dest=parent+'\\draft.txt'
    put(temp,b'initial')
    move(temp,dest,True)
    for delay in (.001,.004,.009):
        for i in range(20):
            payload=os.urandom(8192+i)
            durable_create(temp,payload,True)
            source=handle(temp,0x110080,sharing=7)
            probe=Open(tree,dest)
            msg,recv=probe.create(2,0x100080,0x80,7,1,0x40,send=False)
            compound=i%2==1
            if compound:
                query=SMB2QueryInfoRequest()
                query['info_type']=1
                query['file_info_class']=4
                query['file_id']=bytes([255])*16
                query['output_buffer_length']=256
                close,onclose=probe.close(send=False)
                pending=conn.send_compound([msg,query,close],session.session_id,
                                           tree.tree_connect_id,related=True)
            else:
                pending=conn.send(msg,session.session_id,tree.tree_connect_id)
            time.sleep(delay)
            try:
                replace(source,dest)
            finally:
                source.close()
                if compound:
                    recv(pending[0])
                    conn.receive(pending[1],timeout=5)
                    onclose(pending[2])
                else:
                    recv(pending)
                    probe.close()
            assert read(dest)==payload
    # The same attribute open, already granted before the save, is a
    # real conflicting open. Never change its sharing or close it early.
    put(temp,b'next')
    probe=handle(dest,0x100080,sharing=7)
    try:
        try:move(temp,dest,True)
        except SMBResponseException as err:assert err.status in (0xc0000022,0xc0000043),err
        else:raise AssertionError('completed open was ignored')
    finally:probe.close()
    assert read(dest)==payload and read(temp)==b'next'
    move(temp,dest,True)
    assert read(dest)==b'next'
    print('PASS 60 concurrent attribute lookups and a pre-existing attribute conflict')


parent_aliases()
durable_rename_probe()
overlap()
for idx,form in enumerate(('NFC','NFD')):
    sub=root+'\\durable'+str(idx)
    directory(sub,True)
    a,b=[sub+'\\'+unicodedata.normalize(f,'Photo-Café-Å.txt') for f in ('NFC','NFD')]
    if form=='NFD':a,b=b,a
    put(a,b'body')
    leased_read(b,True)
    leased_read(a,False)
    delete(a)
    put(b,b'recreated')
    assert read(b)==b'recreated'
print('PASS full-sharing read leases distinguish observed aliases from exact names')

tree.disconnect()
session.disconnect()
conn.disconnect()
