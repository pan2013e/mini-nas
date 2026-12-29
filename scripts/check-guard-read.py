"""Exercise transient absence without ever accepting an invalid lease."""
from pathlib import Path
import json
import sys
import time
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'storage'))
from maintenance import read_guard, guard

assert __debug__
sample = dict(planHash='ok', at=time.time(), volumes={})
with patch.object(Path, 'read_text', side_effect=[FileNotFoundError(),json.dumps(sample)]) as read:
    assert read_guard() == sample and read.call_count == 2
for error, calls in ((FileNotFoundError(),4),(PermissionError(),1),(OSError(5,'IO'),1)):
    with patch.object(Path, 'read_text', side_effect=error) as read:
        try: read_guard()
        except OSError as e: assert e is error and read.call_count == calls
        else: raise AssertionError('failed guard accepted')
for value in ['{', json.dumps(dict(sample,at=1)), json.dumps(dict(sample,planHash='bad'))]:
    with patch.object(Path, 'read_text', return_value=value) as read:
        try: guard(sample)
        except (RuntimeError, ValueError): assert read.call_count == 1
        else: raise AssertionError('invalid guard accepted')
print('PASS new lease after transient absence, persistent absence and invalid lease rejection')
