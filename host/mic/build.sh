#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
root=$(mktemp -d "${TMPDIR:-/tmp}/mini-mic.XXXXXXXX")
bundle="$root/MiniMic.driver"
mkdir -p "$bundle/Contents/MacOS"
cp Info.plist "$bundle/Contents/"
plutil -lint "$bundle/Contents/Info.plist"
flags=(-std=c11 -O2 -Wall -Werror -framework CoreFoundation)
clang "${flags[@]}" -fvisibility=hidden -bundle MiniMic.c -o "$bundle/Contents/MacOS/MiniMic"
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
clang "${flags[@]}" test.c -o "$root/check"
"$root/check" "$bundle/Contents/MacOS/MiniMic"
echo "$bundle"
