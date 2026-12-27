"""Optional Surge monitoring. No profile edits or node selection changes."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import time


def summarize(groups, minimum=3, fraction=1/3):
    states = {}
    for group in groups.values():
        node = group.get("node")
        status = (group.get("probe") or {}).get("status")
        if not node or node == "DIRECT" or node.startswith("REJECT") or status not in ("up", "down", "error", "unknown"):
            continue
        states[node] = states.get(node, False) or status != "up"
    total = len(states)
    failed = sum(states.values())
    threshold = max(minimum, math.ceil(total*fraction))
    return dict(total=total, failed=failed, threshold=threshold, alert=failed >= threshold)


def leaves(groups):
    result = set()
    for name in groups:
        seen = set()
        while name and name in groups and name not in seen:
            seen.add(name)
            name = groups[name].get("selected")
        if name and name not in groups and not name.startswith(("-", "REJECT")) and name != "DIRECT":
            result.add(name)
    return sorted(result)


def probe(config, cache):
    # Store only the aggregate. Never expose proxy endpoints or subscriptions.
    if cache.is_file() and 0 <= time.time()-cache.stat().st_mtime < 115:
        return json.loads(cache.read_text())
    cli = shutil.which("surge-cli") or "/Applications/Surge.app/Contents/Applications/surge-cli"
    deadline=time.monotonic()+25
    def call(*args):
        if time.monotonic()>=deadline:raise TimeoutError()
        return subprocess.check_output([cli, *args], timeout=max(.1,min(10,deadline-time.monotonic())), text=True, stderr=subprocess.DEVNULL)
    groups = json.loads(call("--raw","policy-group","list"))["groups"]
    nodes = leaves({g["name"]:g for g in groups})
    def verify(name):
        try:
            ok = re.search(r"(?m)^Status:\s*204\s*$", call("http", "probe", config["url"], name))
            status = "up" if ok else "down"
        except (OSError, subprocess.SubprocessError):
            status = "error"
        return dict(node=name,probe=dict(status=status))
    with ThreadPoolExecutor(4) as pool:
        result=summarize(dict(zip(nodes,pool.map(verify,nodes))),config["minimumFailures"],config["fraction"])
    temp = cache.with_suffix(".tmp")
    try:
        temp.write_text(json.dumps(result))
        os.replace(temp, cache)
    finally:
        temp.unlink(missing_ok=True)
    return result
