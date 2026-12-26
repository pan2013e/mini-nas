#!/bin/bash
# Verify an exported revision. Never start or stop host agents or production projects.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
tmp=$(mktemp -d "${TMPDIR:-/tmp}/mini-repro.XXXXXXXX")
cleanup(){
  if [[ -d "$tmp/gopath/pkg/mod" ]];then
    find "$tmp/gopath/pkg/mod" -type d -exec chmod u+w {} +
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
unset NODE_PATH COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES MAC_UID LAN_IP TAIL_IP CONSOLE_HOSTS CACHE_STATS MINI_RECOVERY_KEY MINI_VAULT_HOME PREBUILT EDGE_IMAGE ACCOUNTS_IMAGE
git archive --format=tar "${1:-HEAD}" > "$tmp/source.tar"
for test in site clean backup; do
  mkdir "$tmp/$test"
  tar xf "$tmp/source.tar" -C "$tmp/$test"
done
export MINI_VAULT_HOME="$tmp/storage" PYTHONDONTWRITEBYTECODE=1
(
  cd "$tmp/site"
  ./scripts/site.py validate deploy/site.example.json
  ./scripts/site.py prepare deploy/site.example.json
  ./scripts/site.py provision
  ./scripts/site.py capture local/export.json
  python3 scripts/check-probes.py
  ./scripts/site.py validate local/export.json
  swiftc host/Pasteboard.swift scripts/check-pasteboard.swift -o bin/check-pasteboard
  bin/check-pasteboard
  swiftc host/Speaker.swift scripts/check-speaker.swift -o bin/check-speaker
  bin/check-speaker
  host/mic/install.sh --test
  if [[ ${CHECK_MEDIA:-0} == 1 ]]; then
    if ! command -v go >/dev/null;then ./scripts/get-go.sh;fi
  fi
)
if [[ -d "$tmp/site/bin/go1.26.12" ]];then export PATH="$tmp/site/bin/go1.26.12/bin:$PATH";fi
if [[ ${CHECK_MEDIA:-0} == 1 ]];then
  export GOCACHE="$tmp/go-build" GOPATH="$tmp/gopath" GOTELEMETRY=off GOTOOLCHAIN=local
  (cd "$tmp/site/host/rtc" && go test -mod=readonly ./... && go vet ./...)
fi
(cd "$tmp/clean"; ./scripts/check-clean.sh)
(cd "$tmp/backup"; ./scripts/check-vault.sh)
echo "Reproduction passed in fresh directories"
