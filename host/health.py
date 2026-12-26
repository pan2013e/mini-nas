"""One local health snapshot. Only the summary is exported to the network service."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def command(*args):
    return subprocess.check_output(args, cwd=ROOT, timeout=8, text=True,
                                   stderr=subprocess.DEVNULL).strip()


def main():
    issues = []
    try:
        expected = set(command("docker", "compose", "config", "--services").splitlines())
        running = command("docker", "compose", "ps", "--format",
                          "{{.Service}}|{{.State}}|{{.Health}}")
        for line in running.splitlines():
            service, state, health = line.split("|")
            if state == "running" and health in ("", "healthy"):
                expected.discard(service)
        issues.extend(sorted(expected))
    except (OSError, ValueError, subprocess.SubprocessError):
        issues.append("docker")
    if os.getenv("CHECK_TAILNET") == "1":
        try:
            report = json.loads(command("tailscale", "status", "--json"))
            if report.get("BackendState") != "Running" or not report["Self"]["Online"]:
                issues.append("tailscale")
        except (OSError, KeyError, ValueError, subprocess.SubprocessError):
            issues.append("tailscale")
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    data = dict(schema_version=1, generated_at=now, stale_after_seconds=120,
                status="degraded" if issues else "ok", issues=issues)
    target = ROOT / "stats" / "public"
    target.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=target, delete=False) as output:
        json.dump(data, output)
    os.chmod(output.name, 0o644)
    os.replace(output.name, target / "health.json")


if __name__ == "__main__":
    main()
