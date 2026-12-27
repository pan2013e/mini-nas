"""Install user-level periodic metrics/health jobs without running as root."""
import argparse
from pathlib import Path
import os
import plistlib
import shutil
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--metrics", action="store_true")
parser.add_argument("--health", action="store_true")
parser.add_argument("--storage", action="store_true")
parser.add_argument("--tailscale", action="store_true")
parser.add_argument("--dry-run", action="store_true")
parser.add_argument("--remove", action="store_true")
args = parser.parse_args()
if not (args.metrics or args.health or args.storage):
    parser.error("Select --metrics, --health or --storage")
domain = f"gui/{os.getuid()}"
tools = [str(root / "bin"), "/opt/homebrew/bin", "/usr/local/bin",
         "/Applications/OrbStack.app/Contents/MacOS/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
env = {"PATH": ":".join(tools), "CHECK_TAILNET": "1" if args.tailscale else "0"}
for name, enabled in [("sample", args.metrics), ("health", args.health), ("storage", args.storage)]:
    if not enabled:
        continue
    label = "dev.local.mini-nas-" + name
    folder = root / "bin" if args.dry_run else Path.home() / "Library/LaunchAgents"
    path = folder / (label + ".plist")
    folder.mkdir(parents=True, exist_ok=True)
    if not args.dry_run and path.exists():
        existing = plistlib.loads(path.read_bytes())
        if existing.get("WorkingDirectory") != str(root):
            raise SystemExit(f"Different checkout owns {label}")
    if not args.remove:
        if name == "sample" and not shutil.which("macmon", path=env["PATH"]):
            raise SystemExit("Install macmon or place it at bin/macmon")
        if name == "storage" and not args.dry_run and not (root/"storage-runtime/files.json").is_file():
            raise SystemExit("Approve the storage configuration before scheduling.")
        command = [sys.executable, "-B", str(root / "host" / (name+".py"))]
        if name == "storage":
            command = [sys.executable, "-B", str(root / "host/storagectl.py"), "tick"]
        job = dict(Label=label, ProgramArguments=command,
                   WorkingDirectory=str(root), RunAtLoad=True, StartInterval=300 if name=="storage" else 30,
                   ProcessType="Background", EnvironmentVariables=env)
        path.write_bytes(plistlib.dumps(job))
        subprocess.run(["plutil", "-lint", str(path)], check=True)
    if args.dry_run:
        continue
    subprocess.run(["launchctl", "bootout", domain+"/"+label], stderr=subprocess.DEVNULL)
    if args.remove:
        path.unlink(missing_ok=True)
    else:
        subprocess.run(["launchctl", "bootstrap", domain, str(path)], check=True)
