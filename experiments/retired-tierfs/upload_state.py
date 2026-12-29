"""Read private TierFS state only. Never scan client data or export paths."""
import hashlib
import json
from pathlib import Path
import re
import stat
import time


def summary(state, names, now):
    result = {}
    for name in names:
        folder = state / ('tierfs-' + hashlib.sha256(name.encode()).hexdigest())
        counts = dict(incomplete=0, interrupted=0, expired=0)
        try:
            mode = folder.lstat().st_mode
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(mode):
            raise ValueError('invalid state directory')
        for item in folder.iterdir():
            if item.name.startswith('incomplete-'):
                counts['incomplete'] += 1
            elif re.fullmatch(r'interrupted-[01]-[0-9]+', item.name):
                try:
                    info = item.lstat()
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError('invalid upload notice')
                counts['interrupted' if now - info.st_mtime < 86400 else 'expired'] += 1
        if any(counts.values()):
            result[name] = counts
    return result


if __name__ == '__main__':
    rows = json.loads(Path('/policy/shares.json').read_text())['shares']
    print(json.dumps(summary(Path('/work'), [r['name'] for r in rows], time.time())))
