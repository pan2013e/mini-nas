#!/bin/bash
# Opt-in local toolchain for hosts without Go. Never installs system-wide.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -sm) == "Darwin arm64" ]] || { echo 'Install Go 1.26.12 or newer in PATH.' >&2;exit 1; }
release=go1.26.12.darwin-arm64.tar.gz
digest=8b4ad658d0e26c675a8ea1577dd19720e0abaa71d1b74745fb780e271889674d
target=bin/go1.26.12
if [[ -x "$target/bin/go" ]];then "$target/bin/go" version;exit 0;fi
umask 077
mkdir -p bin
tmp=$(mktemp -d bin/go-download.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
curl --proto '=https' --proto-redir '=https' --connect-timeout 12 --max-time 240 --retry 2 -fsSL "${GO_DOWNLOAD_BASE:-https://go.dev/dl}/$release" -o "$tmp/go.tar.gz"
echo "$digest  $tmp/go.tar.gz" | shasum -a 256 -c -
tar -xzf "$tmp/go.tar.gz" -C "$tmp"
[[ ! -e "$target" ]]
mv "$tmp/go" "$target"
"$target/bin/go" version
