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
from smbprotocol.create_contexts import SMB2CreateRequestLeaseV2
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
tree.disconnect()
session.disconnect()
conn.disconnect()
