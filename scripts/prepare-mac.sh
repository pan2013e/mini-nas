#!/bin/bash
# Prepare a NEW checkout. Do not replace existing host agents or private settings.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
[[ $(uname) == Darwin && $(id -u) != 0 ]] || { echo "Use a macOS GUI user"; exit 1; }
[[ ! -e .env && ! -e local/console.json && ! -e data/root.json ]] || { echo "Already configured. See docs/reproduce.md for upgrades."; exit 1; }
for tool in docker openssl python3 npm node swiftc;do command -v "$tool" >/dev/null;done
docker compose version >/dev/null
mkdir -p secrets clip-ipc/in clip-ipc/out local bin stats/public
sed "s/^MAC_UID=.*/MAC_UID=$(id -u)/" deploy/desktop.example.env > .env
sed 's/"desktop": false/"desktop": true/' console.example.json > local/console.json
if [[ ! -e secrets/clip.key ]];then openssl rand 32 > secrets/clip.key;fi
chmod 700 clip-ipc clip-ipc/in clip-ipc/out
chmod 600 secrets/clip.key
chmod 755 stats/public
echo 'Review .env and local/console.json. Run ./init.sh before installing host helpers.'
