"""A real transport exit in the isolated, signed SMB regression fixture."""
import os
import uuid
from smbprotocol.connection import Connection
from smbprotocol.session import Session
from smbprotocol.tree import TreeConnect
from smbprotocol.open import Open

if not __debug__ or os.environ.get('SAVE_FIXTURE') != 'disposable':
    raise SystemExit('Run only through check-web-apply.py')

conn = Connection(uuid.uuid4(), '127.0.0.1', 445, require_signing=True)
conn.connect(timeout=5)
session = Session(conn, 'editor', os.environ['PASSWD'], require_encryption=False)
session.connect()
tree = TreeConnect(session, r'\\127.0.0.1\Photos')
tree.connect()
for name in ('graceful.bin', 'interrupted.bin'):
    handle = Open(tree, name)
    handle.create(2, 0xc0000000, 0x80, 7, 2, 0x40)
    for i in range(16):
        data = os.urandom(65536)
        assert handle.write(data, i * len(data)) == len(data)
    handle.flush()
    if name == 'graceful.bin':
        handle.close()
    else:
        # Do not send an SMB CLOSE or LOGOFF. Identical byte counts and
        # flushes must not cause both files to be classified as failures.
        os._exit(0)
