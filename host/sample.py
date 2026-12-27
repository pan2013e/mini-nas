"""Collect one private macmon sample. Run on macOS, not inside Docker."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import plistlib
import re
import time

ROOT = Path(__file__).resolve().parents[1]


def sample():
    local = ROOT / 'bin/macmon'
    binary = os.getenv('MACMON') or (str(local) if local.exists() else 'macmon')
    result = subprocess.check_output([binary, 'pipe', '-s', '1'], timeout=8)
    data = json.loads(result)
    mem = data['memory']
    temps = data.get('temp') or {}
    fans = data.get('fans') or []
    chip = subprocess.check_output(['/usr/sbin/sysctl', '-n', 'machdep.cpu.brand_string'],
                                   text=True, timeout=2).strip()
    return dict(at=int(time.time()), chip=chip,
                cores=sum(len(t['cores']) for t in data.get('cpu_tiers', [])),
                cpu=data.get('cpu_active_ratio'), gpu=data.get('gpu_active_ratio'),
                cpuTemp=temps.get('cpu_temp_avg'), gpuTemp=temps.get('gpu_temp_avg'),
                fan=fans[0].get('rpm') if fans else None, watts=data.get('sys_power'),
                ram=mem['ram_total'], used=mem['ram_usage'], swap=mem.get('swap_usage'),
                up=data.get('uptime'))


def counters():
    values = {}
    try:
        net = subprocess.check_output(['/usr/sbin/netstat', '-ibn'], text=True, timeout=3)
        rows = [line.split() for line in net.splitlines() if re.match(r'^en[0-9]+\s+\d+\s+<Link#', line)]
        if rows:
            values.update(rx=sum(int(row[-5]) for row in rows), tx=sum(int(row[-2]) for row in rows))
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        pass
    try:
        disks = plistlib.loads(subprocess.check_output(['/usr/sbin/ioreg', '-rc', 'IOBlockStorageDriver', '-a'], timeout=3))
        stats = [d['Statistics'] for d in disks if 'Statistics' in d]
        if stats:
            values.update(reads=sum(d['Bytes (Read)'] for d in stats), writes=sum(d['Bytes (Write)'] for d in stats))
    except (OSError, ValueError, KeyError, plistlib.InvalidFileException, subprocess.SubprocessError):
        pass
    return values


def main():
    folder = ROOT / 'stats'
    folder.mkdir(mode=0o700, exist_ok=True)
    try:
        info=sample()
    except Exception:
        info=dict(at=int(time.time()),unavailable=True,chip="Mac",cores=0)
    info.update(counters())
    try:
        from storage_snapshot import snapshot
        info['storage'] = snapshot()
    except Exception:
        # Inventory must never interrupt host metrics.
        pass
    try:
        from native_services import snapshot as services
        info['native'] = services()
    except Exception:
        info['native'] = None
    with tempfile.NamedTemporaryFile(mode='w', dir=folder, delete=False) as tmp:
        json.dump(info, tmp, allow_nan=False)
    try:
        os.replace(tmp.name, folder / 'host.json')
    finally:
        Path(tmp.name).unlink(missing_ok=True)


if __name__ == '__main__':
    main()
