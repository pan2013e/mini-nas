"""One local health snapshot. Only the summary is exported to the network service."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile
import re
from probes import probe

ROOT = Path(__file__).resolve().parents[1]


def command(*args):
    return subprocess.check_output(args, cwd=ROOT, timeout=8, text=True,
                                   stderr=subprocess.DEVNULL).strip()


def main():
    issues = []
    config = ROOT / "local/site.json"
    checks = json.loads(config.read_text()).get("checks", {}) if config.exists() else {}
    summary = None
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
    if checks.get("containers"):
        try:
            states = command("docker", "ps", "-a", "--format", "{{.Names}}|{{.State}}|{{.Status}}")
            healthy = set()
            for line in states.splitlines():
                name,state,detail=line.split("|",2)
                if state=="running" and not any(x in detail for x in ("(unhealthy)", "(health: starting)")):
                    healthy.add(name)
            issues.extend(name for name in checks["containers"] if name not in healthy)
        except (OSError,ValueError,subprocess.SubprocessError):
            issues.append("docker")
    for name,label in checks.get("launchAgents",{}).items():
        try:
            state=command("launchctl","print",f"gui/{os.getuid()}/{label}")
            if not re.search(r"(?m)^\s*last exit code = 0$",state) and "state = running" not in state:
                issues.append(name)
        except (OSError,subprocess.SubprocessError):
            issues.append(name)
    settings = checks.get("surge",{})
    if settings.get("enabled"):
        (ROOT/"stats").mkdir(exist_ok=True,mode=0o700)
        try:
            summary=probe(settings,ROOT/"stats/surge-summary.json")
            if summary["alert"]:
                issues.append("internet_probes")
        except (OSError,ValueError,KeyError,subprocess.SubprocessError):
            issues.append("surge_groups")
    issues=list(dict.fromkeys(issues))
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
    if summary is not None:
        data["probe_summary"]=summary
    target = ROOT / "stats" / "public"
    target.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=target, delete=False) as output:
        json.dump(data, output)
    try:
        os.chmod(output.name, 0o644)
        os.replace(output.name, target / "health.json")
    finally:
        Path(output.name).unlink(missing_ok=True)


if __name__ == "__main__":
    main()
