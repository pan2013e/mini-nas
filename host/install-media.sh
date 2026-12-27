#!/bin/bash
# Build in a disposable directory. Install explicitly, only after tests pass.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
if [[ -x bin/go1.26.12/bin/go ]];then export PATH="$PWD/bin/go1.26.12/bin:$PATH";fi
[[ ${MINI_REUSE_RTC:-0} == 1 ]] || command -v go >/dev/null || { echo "Go missing. Run ./scripts/get-go.sh or install Go in PATH." >&2;exit 1; }
mkdir -p bin
build=$(mktemp -d bin/media.XXXXXXXX)
app='Mini NAS Media.app'
# Sign outside cloud-synced directories. File providers can reattach Finder
# metadata between codesign operations, invalidating a newly built bundle.
stage=$(mktemp -d "${TMPDIR:-/tmp}/mini-nas-media.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/$app"
target="$HOME/Applications/$app"
label=dev.local.mini-nas-media
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$bundle/Contents/MacOS"
if [[ ${MINI_REUSE_RTC:-0} == 1 ]];then
  # Only for a Swift-only upgrade with the same locally signed Go binary.
  pin=$(cat "$HOME/Library/Application Support/Mini NAS/Signing/certificate")
  [[ "$pin" =~ ^[A-F0-9]{40}$ ]]
  codesign --verify --deep --strict -R="identifier \"dev.local.mininas.media\" and certificate leaf = H\"$pin\"" "$target"
  codesign --verify --strict -R="certificate leaf = H\"$pin\"" "$target/Contents/MacOS/rtc"
  cp "$target/Contents/MacOS/rtc" "$bundle/Contents/MacOS/rtc"
else
  (cd host/rtc && go mod verify && go build -mod=readonly -trimpath -o "$bundle/Contents/MacOS/rtc" .)
fi
optimization=-O
# For the one-time update rehearsal, compile a second, distinct release build.
if [[ ${1:-} == --compact ]];then optimization=-Osize;fi
swiftc -swift-version 5 "$optimization" host/main.swift host/Video.swift host/Audio.swift host/Speaker.swift host/MicRoute.swift host/Pasteboard.swift host/Display.swift -o "$bundle/Contents/MacOS/Mini NAS Media"
python3 - "$bundle" "$target" "$label" "$build/agent.plist" <<'PY'
import sys,plistlib
from pathlib import Path
bundle,target,label,agent=sys.argv[1:]
root=Path.cwd()
name='Mini NAS Media'
Path(bundle,'Contents','Info.plist').write_bytes(plistlib.dumps(dict(CFBundleIdentifier='dev.local.mininas.media',CFBundleExecutable=name,CFBundleDisplayName=name,CFBundleName=name,LSUIElement=True,CFBundlePackageType='APPL',CFBundleVersion='1',CFBundleShortVersionString='1.0',NSAudioCaptureUsageDescription='仅在确认后传送 Mac 系统声音或将浏览器声音转为虚拟输入。',NSLocalNetworkUsageDescription='Send explicitly requested desktop media over the private network.')))
Path(agent).write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=[str(Path(target,'Contents','MacOS',name)),str(root)],QueueDirectories=[str(root/'clip-ipc/media-in')],ThrottleInterval=1,LimitLoadToSessionType='Aqua')))
PY
xattr -cr "$bundle"
if [[ ${1:-} != --build-only && ( -f local/stable-signing || ${1:-} == --stable ) ]];then
  python3 host/media-sign.py sign "$bundle"
  mkdir -p local
  touch local/stable-signing
else
  if [[ ${1:-} != --build-only && -d "$target" ]] && codesign -dr - "$target" 2>&1 | grep -q 'certificate leaf';then
    echo "Refusing to downgrade a signed installation. Configure the signing identity first." >&2
    exit 1
  fi
  codesign -fs - "$bundle/Contents/MacOS/rtc"
  codesign -fs - "$bundle"
fi
codesign --verify --strict --deep "$bundle"
plutil -lint "$build/agent.plist"
if [[ ${1:-} == --build-only ]];then
  mv "$bundle" "$build/$app"
  echo "$build/$app"
  exit 0
fi
if [[ ${1:-} == --mute-speaker ]]; then
  mkdir -p local
  touch local/mute-built-in-speaker
fi
test -f secrets/clip.key && test -d clip-ipc/out || exit 1
mkdir -p "$HOME/Applications" "$HOME/Library/LaunchAgents" clip-ipc/media-in
chmod 700 clip-ipc/media-in
mkdir -p clip-ipc/files/received clip-ipc/files/outgoing
chmod 700 clip-ipc/files{,/received,/outgoing}
if [[ -e "$target" ]];then
 test "$(/usr/libexec/PlistBuddy -c Print:CFBundleIdentifier "$target/Contents/Info.plist")" = dev.local.mininas.media
fi
if launchctl print "$domain/$label" >/dev/null 2>&1;then launchctl bootout "$domain/$label";fi
# Keep the old binary out of the application index and permission picker.
if [[ -d "$target" ]];then mv "$target" "$build/previous.backup";fi
if [[ -f "$plist" ]];then cp -p "$plist" "$build/previous.plist";fi
mv "$bundle" "$target"
cp "$build/agent.plist" "$plist"
# bootout may return before the previous agent has finished shutting down.
# Give launchd time to remove the previous registration before retrying.
if ! launchctl bootstrap "$domain" "$plist"; then
  sleep 2
  launchctl bootstrap "$domain" "$plist"
fi
echo "Installed. Open Mini NAS Media to request screen recording permission for WebRTC."
