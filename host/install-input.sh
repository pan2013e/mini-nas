#!/bin/sh
# Optional upgrade for an existing manual clipboard installation.
set -eu
cd "$(dirname "$0")/.."
umask 077
test -f secrets/clip.key && test -d clip-ipc/in && test -d clip-ipc/out || { echo 'Install the clipboard bridge first.' >&2; exit 1; }
app="$HOME/Applications/Mini NAS Input.app"
label=dev.local.mini-console-pasteboard
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p bin "$HOME/Applications"
build=$(mktemp -d bin/input.XXXXXXXX)
stage=$(mktemp -d "${TMPDIR:-/tmp}/mini-nas-input.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/Mini NAS Input.app"
mkdir -p "$bundle/Contents/MacOS"
python3 - "$bundle" "$app" "$plist.new" "$label" <<'PY'
import plistlib,sys
from pathlib import Path
build,app,temp,label=sys.argv[1:]
info=dict(CFBundleIdentifier='dev.local.mininas.input',CFBundleExecutable='Mini NAS Input',
          CFBundleName='Mini NAS Input',CFBundleDisplayName='Mini NAS Input',
          LSUIElement=True,CFBundlePackageType='APPL',CFBundleVersion='1',
          CFBundleShortVersionString='1.0',NSHighResolutionCapable=True)
Path(build,'Contents','Info.plist').write_bytes(plistlib.dumps(info))
args=[str(Path(app,'Contents','MacOS',info['CFBundleExecutable'])),str(Path.cwd()),'--text-input']
Path(temp).write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=args,KeepAlive=True,RunAtLoad=True,ThrottleInterval=15)))
PY
swiftc -O host/clipboard.swift -o "$bundle/Contents/MacOS/Mini NAS Input"
if test -f local/stable-signing; then
  python3 host/media-sign.py sign "$bundle"
else
  codesign --force --sign - "$bundle"
fi
codesign --verify --strict "$bundle"
plutil -lint "$plist.new"
if [ -e "$app" ]; then
 test "$(/usr/libexec/PlistBuddy -c Print:CFBundleIdentifier "$app/Contents/Info.plist")" = 'dev.local.mininas.input'
fi
cp -p "$plist" "$build/agent-backup.plist"
if launchctl print "$domain/$label" >/dev/null 2>&1; then launchctl bootout "$domain/$label"; fi
if [ -d "$app" ];then mv "$app" "$build/previous.backup";fi
mv "$bundle" "$app"
mv "$plist.new" "$plist"
touch bin/request-input-access
launchctl bootstrap "$domain" "$plist"
echo "Enable Mini NAS Input in System Settings > Privacy & Security > Accessibility."
