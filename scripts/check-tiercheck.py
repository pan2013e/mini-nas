"""Read-only diagnostics on synthetic, unmounted directories only."""
from pathlib import Path
import subprocess
import struct
import sys
import tempfile
import zlib

tool = Path(__file__).resolve().parents[1] / 'storage/tiercheck.py'
with tempfile.TemporaryDirectory() as tmp:
    hot, cold, state = (Path(tmp)/d for d in ('hot', 'cold', 'state'))
    for folder in (hot, cold, state):
        folder.mkdir()

    def check(error=None):
        result = subprocess.run([sys.executable,'-B',tool,hot,cold,'--state',state],
                                capture_output=True,text=True,timeout=5)
        if error:
            assert result.returncode and error in result.stderr, result
        else:
            assert result.returncode == 0, result

    for d in (hot,cold):
        (d/'相册').mkdir()
    a = hot/'相册'/'Café'
    b = cold/'相册'/'CAFE\u0301'
    a.write_bytes(b'original')
    check()
    b.write_bytes(b'other')
    check('ambiguous')
    assert a.read_bytes()==b'original' and b.read_bytes()==b'other'
    b.unlink()
    b.symlink_to(state)
    check('link')
    b.unlink()
    marker = state/'incomplete-1'
    marker.touch()
    check('incomplete')
    marker.unlink()
    record = state/'publish'
    raw = b'fixture'
    suffix = struct.pack('=II',0x54463432,zlib.crc32(raw))
    record.write_bytes(raw+suffix)
    check('replay required')
    record.write_bytes(b'Fixture'+suffix)
    check('damaged')
    assert record.read_bytes()==b'Fixture'+suffix
print('PASS offline namespace, ambiguity, link and journal diagnostics')
