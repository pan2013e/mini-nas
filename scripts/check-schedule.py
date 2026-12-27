"""Online schedule behavior, with an isolated clock, plan and mocked transfers."""
from pathlib import Path
import sys, tempfile, json, os
from datetime import datetime
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'storage'))
import online

old=os.umask(0o077)
with tempfile.TemporaryDirectory() as d:
    folder=Path(d)
    plan=dict(revision=2,shares=[dict(name='Lab',mode='stage',exportSMB=True,hour=4)])
    (folder/'shares.json').write_text(json.dumps(plan))
    (folder/'bindings.json').write_text(json.dumps(dict(approvedRevision=2,timeZone='UTC',planHash='abc')))
    with patch.object(online,'POLICY',folder),patch.object(online,'STATE',folder), \
            patch.object(online,'guard'),patch.object(online,'transfer',return_value={'moved':1}), \
            patch.object(online,'datetime') as clock:
        def tick(day,hour,manual=False):
            clock.now.return_value=datetime(2026,1,day,hour)
            return 'Lab' in online.run(manual)
        assert not tick(1,3)
        assert tick(1,3,True)
        assert tick(1,6) and not tick(1,7)
        assert tick(2,4) and tick(2,4) and not tick(2,5)
        assert tick(3,23) and not tick(3,23)
os.umask(old)
print('PASS online retry window, same-day catch-up, manual independence and rollover')
