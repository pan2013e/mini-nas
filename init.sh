#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p local data stats secrets
if [ ! -e .env ]; then
  sed "s/^MAC_UID=.*/MAC_UID=$(id -u)/" .env.example > .env
fi
if [ ! -e local/console.json ]; then
  cp console.example.json local/console.json
fi
if [ ! -e secrets/access.txt ]; then
  openssl rand -hex 24 > secrets/access.txt
fi
if [ ! -e secrets/lan.key ] && [ ! -e secrets/lan.crt ]; then
  ip=$(sed -n 's/^LAN_IP=//p' .env)
  case "$ip" in ''|*[!0-9.]*) echo "Set a literal LAN_IP in .env" >&2; exit 1;; esac
  temp=$(mktemp -d secrets/cert.XXXXXX)
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -days 365 -nodes \
    -subj '/CN=localhost' -addext "subjectAltName=DNS:localhost,IP:$ip" \
    -addext "basicConstraints=critical,CA:FALSE" -addext 'extendedKeyUsage=serverAuth' \
    -keyout "$temp/lan.key" -out "$temp/lan.crt"
  mv "$temp/lan.key" "$temp/lan.crt" secrets/
  rmdir "$temp"
fi
test -s secrets/lan.key && test -s secrets/lan.crt && test -s secrets/access.txt || exit 1
node app/bootstrap.mjs
openssl x509 -in secrets/lan.crt -noout -sha256 -fingerprint -enddate
npm ci --prefix app --ignore-scripts --no-audit --no-fund
node --input-type=module -e 'import {config} from "./app/policy.mjs"; import fs from "node:fs"; config(JSON.parse(fs.readFileSync("local/console.json")))'
docker compose config -q
