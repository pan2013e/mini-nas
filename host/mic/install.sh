#!/bin/bash
# Build and test as the logged-in user. Elevate only the fixed install steps.
set -euo pipefail
cd "$(dirname "$0")"
bundle=$(./build.sh | tee /dev/stderr | tail -1)
trap 'rm -rf "$(dirname "$bundle")"' EXIT
target=/Library/Audio/Plug-Ins/HAL/MiniMic.driver
test ! -e "$target" || { echo "MiniMic already installed, remove it first to upgrade."; exit 1; }
digest=$(shasum -a 256 "$bundle/Contents/MacOS/MiniMic" | cut -d' ' -f1)
plist=$(shasum -a 256 "$bundle/Contents/Info.plist" | cut -d' ' -f1)
# Stage inside the administrator-owned directory. Recheck both files before
# publishing the bundle. Never execute a script from the checkout as root.
osascript - "$bundle" "$digest" "$plist" <<'APPLESCRIPT'
on run argv
  set src to quoted form of (item 1 of argv)
  set expected to quoted form of (item 2 of argv)
  set info to quoted form of (item 3 of argv)
  set cmd to "set -eu; cd /Library/Audio/Plug-Ins/HAL; test ! -e MiniMic.driver; stage=$(/usr/bin/mktemp -d .mini-mic.XXXXXXXX); trap '/bin/rm -rf \"$stage\"' EXIT; p=$stage/MiniMic.driver; /bin/mkdir -p $p/Contents/MacOS; /bin/chmod 755 $p $p/Contents $p/Contents/MacOS; /usr/bin/install -o root -g wheel -m 755 " & src & "/Contents/MacOS/MiniMic $p/Contents/MacOS/MiniMic; /usr/bin/install -o root -g wheel -m 644 " & src & "/Contents/Info.plist $p/Contents/Info.plist; test $(/usr/bin/shasum -a 256 $p/Contents/MacOS/MiniMic | /usr/bin/cut -d' ' -f1) = " & expected & "; test $(/usr/bin/shasum -a 256 $p/Contents/Info.plist | /usr/bin/cut -d' ' -f1) = " & info & "; /usr/bin/codesign --verify --strict $p; /bin/mv $p MiniMic.driver; /usr/bin/killall coreaudiod"
  do shell script cmd with administrator privileges with prompt "安装 Mini NAS 自建虚拟麦克风并重新加载 Mac 音频服务。音频会短暂中断。"
end run
APPLESCRIPT
codesign --verify --strict "$target"
