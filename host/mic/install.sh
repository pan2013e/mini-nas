#!/bin/bash
# Build and test as the logged-in user. Elevate only the fixed install steps.
set -euo pipefail
cd "$(dirname "$0")"
bundle=$(./build.sh | tee /dev/stderr | tail -1)
trap 'rm -rf "$(dirname "$bundle")"' EXIT
target=/Library/Audio/Plug-Ins/HAL/MiniMic.driver
[[ ${1:-} == --test || ! -e "$target" ]] || { echo "MiniMic already installed, remove it first to upgrade."; exit 1; }
# Only these files from the signed bundle may be published. Test exactly the
# same copy, digest and signature checks before displaying the admin prompt.
for entry in Contents/MacOS/MiniMic Contents/Info.plist Contents/_CodeSignature/CodeResources; do
  test -f "$bundle/$entry" && test ! -L "$bundle/$entry"
done
digest=$(shasum -a 256 "$bundle/Contents/MacOS/MiniMic" | cut -d' ' -f1)
plist=$(shasum -a 256 "$bundle/Contents/Info.plist" | cut -d' ' -f1)
resources=$(shasum -a 256 "$bundle/Contents/_CodeSignature/CodeResources" | cut -d' ' -f1)
stage=$(mktemp -d "$(dirname "$bundle")/staging.XXXXXXXX")
osascript - "$bundle" "$digest" "$plist" "$resources" "$stage" "${1:-}" <<'APPLESCRIPT'
on run argv
  set src to quoted form of (item 1 of argv)
  set expected to quoted form of (item 2 of argv)
  set info to quoted form of (item 3 of argv)
  set resources to quoted form of (item 4 of argv)
  set copySteps to "
set -eu
test ! -e MiniMic.driver
stage=$(/usr/bin/mktemp -d .mini-mic.XXXXXXXX)
trap '/bin/rm -rf \"$stage\"' EXIT
p=$stage/MiniMic.driver
/bin/mkdir -p $p/Contents/MacOS $p/Contents/_CodeSignature
/bin/chmod 755 $p $p/Contents $p/Contents/MacOS $p/Contents/_CodeSignature
/usr/bin/install -m 755 " & src & "/Contents/MacOS/MiniMic $p/Contents/MacOS/MiniMic
/usr/bin/install -m 644 " & src & "/Contents/Info.plist $p/Contents/Info.plist
/usr/bin/install -m 644 " & src & "/Contents/_CodeSignature/CodeResources $p/Contents/_CodeSignature/CodeResources
test $(/usr/bin/shasum -a 256 $p/Contents/MacOS/MiniMic | /usr/bin/cut -d' ' -f1) = " & expected & "
test $(/usr/bin/shasum -a 256 $p/Contents/Info.plist | /usr/bin/cut -d' ' -f1) = " & info & "
test $(/usr/bin/shasum -a 256 $p/Contents/_CodeSignature/CodeResources | /usr/bin/cut -d' ' -f1) = " & resources & "
/usr/bin/codesign --verify --strict $p
/bin/mv $p MiniMic.driver
/usr/bin/codesign --verify --strict MiniMic.driver
"
  do shell script "set -eu; cd " & quoted form of (item 5 of argv) & copySteps
  if (item 6 of argv) is "--test" then return
  do shell script "set -eu; cd /Library/Audio/Plug-Ins/HAL" & copySteps & "/usr/sbin/chown -R root:wheel MiniMic.driver; /usr/bin/killall coreaudiod" with administrator privileges with prompt "安装 Mini NAS 自建虚拟麦克风并重新加载 Mac 音频服务。音频会短暂中断。"
end run
APPLESCRIPT
if [[ ${1:-} == --test ]]; then
  "$(dirname "$bundle")/check" "$stage/MiniMic.driver/Contents/MacOS/MiniMic"
  echo "Staged bundle signature and driver tests passed."
  exit 0
fi
codesign --verify --strict "$target"
