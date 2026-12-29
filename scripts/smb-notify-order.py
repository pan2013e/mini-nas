"""Signed watchers on the private check-web-apply.py Samba fixture."""
import os
import time
import uuid

from smbprotocol.change_notify import FileSystemWatcher
from smbprotocol.connection import Connection
from smbprotocol.file_info import FileRenameInformation
from smbprotocol.open import Open, SMB2SetInfoRequest
from smbprotocol.session import Session
from smbprotocol.tree import TreeConnect

if not __debug__ or os.getenv('SAVE_FIXTURE') != 'disposable':
    raise SystemExit('requires check-web-apply.py')


def connect():
    conn = Connection(uuid.uuid4(), '127.0.0.1', 445, require_signing=True)
    conn.connect(timeout=5)
    session = Session(conn, 'editor', os.environ['PASSWD'], require_encryption=False)
    session.connect()
    tree = TreeConnect(session, r'\\127.0.0.1\Photos')
    tree.connect()
    return tree


def directory(tree, name, create=False):
    f = Open(tree, name)
    f.create(2, 0x100081, 0x10, 7, 2 if create else 1, 1)
    return f


def rename(tree, old, new):
    f = Open(tree, old)
    f.create(2, 0x10000, 0x80, 7, 1, 0x40)
    try:
        info = FileRenameInformation()
        info['replace_if_exists'] = False
        info['file_name'] = new
        msg = SMB2SetInfoRequest()
        msg['file_id'] = f.file_id
        msg['info_type'] = 1
        msg['file_info_class'] = 10
        msg['buffer'] = info.pack()
        conn = tree.session.connection
        conn.receive(conn.send(msg, tree.session.session_id, tree.tree_connect_id), timeout=5)
    finally:
        f.close()


def create(tree, path, body):
    f = Open(tree, path)
    f.create(2, 0xc0000000, 0x80, 7, 2, 0x40)
    assert f.write(body) == len(body)
    f.flush()
    f.close()


def listen(handle):
    w = FileSystemWatcher(handle)
    w.start(1)
    return w


def collect(handle, watch):
    events = []
    for _ in range(16):
        if not watch.response_event.wait(.45):
            watch.cancel()
            assert watch.response_event.wait(3)
            if watch.cancelled:
                return events
        for event in watch.result:
            name = event['file_name'].get_value()
            events.append((event['action'].get_value(),
                           name.decode('utf-16-le') if isinstance(name, bytes) else name))
        watch = listen(handle)
    raise AssertionError('unexpected event flood')


writer, watcher1, watcher2 = connect(), connect(), connect()
for mode in ('reuse', 'pause', 'rename', 'delete', 'reuse-delete', 'move-out', 'orphan'):
    parent = 'notice-' + uuid.uuid4().hex
    directory(writer, parent, True).close()
    a, b = parent + '\\A.txt', parent + '\\B.txt'
    outside = mode in ('move-out', 'orphan')
    if outside:
        b = parent + '-elsewhere.txt'
    create(writer, a, os.urandom(64))
    handles = [directory(t, parent) for t in (watcher1, watcher2)]
    watches = [listen(h) for h in handles]
    time.sleep(.05)
    expected = []
    if mode != 'delete':
        rename(writer, a, b)
        expected += [(2, 'A.txt')] if outside else [(4, 'A.txt'), (5, 'B.txt')]
    if mode not in ('rename', 'delete', 'orphan'):
        if mode == 'pause':
            time.sleep(.8)
        create(writer, a, os.urandom(96))
        expected.append((1, 'A.txt'))
    if mode in ('delete', 'reuse-delete'):
        f = Open(writer, a)
        f.create(2, 0x110080, 0x80, 7, 1, 0x1040)
        f.close()
        expected.append((2, 'A.txt'))
    for h, w in zip(handles, watches):
        seen = collect(h, w)
        h.close()
        assert seen == expected, (mode, seen, expected)
    print('PASS two signed watchers', mode)
for tree in (writer, watcher1, watcher2):
    tree.disconnect()
    tree.session.disconnect()
    tree.session.connection.disconnect()
