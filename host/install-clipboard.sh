#!/bin/sh
# Opt-in macOS user agent. No network socket or unattended pasteboard reads.
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p bin secrets clip-ipc/in clip-ipc/out
chmod 700 clip-ipc clip-ipc/in clip-ipc/out
if [ ! -e secrets/clip.key ]; then
  openssl rand 32 > secrets/clip.key
fi
chmod 600 secrets/clip.key
test "$(wc -c < secrets/clip.key | tr -d ' ')" -eq 32
swiftc -O host/clipboard.swift -o bin/mini-pasteboard.new
label=dev.local.mini-console-pasteboard
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$HOME/Library/LaunchAgents"
python3 - "$plist.new" "$label" <<'PY'
from pathlib import Path
import plistlib,sys
root=Path.cwd()
args=[str(root/"bin/mini-pasteboard"),str(root)]
cfg=dict(Label=sys.argv[2],ProgramArguments=args,KeepAlive=True,RunAtLoad=True,
         ProcessType='Background',ThrottleInterval=15)
Path(sys.argv[1]).write_bytes(plistlib.dumps(cfg))
PY
plutil -lint "$plist.new"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
mv bin/mini-pasteboard.new bin/mini-pasteboard
mv "$plist.new" "$plist"
launchctl bootstrap "$domain" "$plist"
