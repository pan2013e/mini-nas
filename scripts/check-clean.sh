#!/bin/bash
# Run inside a fresh, disposable export of this repository, never the live deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
[ ! -e .env ] || { echo 'Use a clean export.'; exit 1; }
[ ! -e data ] && [ ! -e secrets ] && [ ! -e local ] || exit 1
unset COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES CONSOLE_FQDN TAIL_IP LAN_IP CONSOLE_HOSTS MAC_UID CACHE_STATS
./scripts/prepare-mac.sh
name="mini-check-$$"
sed -i '' -e "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=$name/" \
 -e 's/^TAIL_IP=.*/TAIL_IP=127.0.0.1/' \
 -e 's/^COMPOSE_FILE=.*/COMPOSE_FILE=compose.yaml:compose.clipboard.yaml:compose.network.yaml:local\/test.yaml/' .env
# The test does not request public certificates or listen on LAN ports.
cat > local/test.yaml <<'YAML'
services:
  api:
    extra_hosts: ["host.docker.internal:127.0.0.1"]
  web:
    ports: !override ["127.0.0.1::10443"]
  dns:
    ports: !override ["127.0.0.1::1053/udp", "127.0.0.1::1053/tcp"]
  tailnet-health:
    ports: !override ["127.0.0.1::8080"]
  caddy:
    ports: !override ["127.0.0.1::443"]
    volumes:
      - ./local/test.Caddyfile:/etc/caddy/Caddyfile:ro
      - ./local/test.key:/run/test.key:ro
      - ./local/test.crt:/run/test.crt:ro
YAML
if [[ ${PREBUILT:-0} != 1 ]];then
  export EDGE_IMAGE="$name-edge:check"
  export BROKER_IMAGE="$name-broker:check"
  printf '  accounts:\n    image: "%s-accounts:check"\n' "$name" >> local/test.yaml
fi
# Only disposable test credentials are readable inside the non-root containers.
printf 'fixture-only' >secrets/cloudflare
awk '/^[[:space:]]*tls \{/ { print " tls /run/test.crt /run/test.key";skip=1;next } skip && /}/ && !/cloudflare/{skip=0;next} !skip' deploy/Caddyfile >local/test.Caddyfile
./init.sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj '/CN=console.example.com' \
  -addext "subjectAltName=DNS:console.example.com" -keyout local/test.key -out local/test.crt
chmod 644 secrets/{lan.crt,cloudflare} local/test.{Caddyfile,key,crt}
node --test test/*.test.mjs
node scripts/check-adaptive.mjs
node scripts/check-animation.mjs
node scripts/build-zrle.mjs
node scripts/check-animation.mjs
python3 -B scripts/check-startup.py
python3 host/install-stats.py --health --dry-run
swiftc -O host/clipboard.swift -o bin/test-input
plutil -lint bin/dev.local.mini-nas-health.plist
if [[ ${CHECK_MEDIA:-0} == 1 ]];then
  touch local/mute-built-in-speaker
  mkdir -m 700 clip-ipc/media-in clip-ipc/files clip-ipc/files/{received,outgoing}
  npm ci --prefix scripts --ignore-scripts --no-audit --no-fund
  bundle=$(host/install-media.sh --build-only | tail -1)
  node scripts/check-media.mjs "$bundle/Contents/MacOS/Mini NAS Media"
  node scripts/check-audio-prompts.mjs
  node scripts/check-audio.mjs "$bundle/Contents/MacOS/Mini NAS Media"
  node scripts/check-desktop.mjs
fi
# Require an isolated project even if a caller exported Compose variables.
test "$(docker compose config --format json | node -pe 'JSON.parse(require("fs").readFileSync(0)).name')" = "$name"
cleanup(){
  docker compose -p "$name" down --volumes --timeout 2
  if [[ ${PREBUILT:-0} != 1 ]];then
    docker image rm "$name-accounts:check" "$name-edge:check" "$name-broker:check" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
if [[ ${PREBUILT:-0} != 1 ]];then docker compose build accounts caddy broker;fi
docker compose run --rm --no-deps -v "$PWD/deploy/Caddyfile:/tmp/validate.Caddyfile:ro" -e CF_API_TOKEN=$(printf %040d 0) --entrypoint caddy caddy validate --config /tmp/validate.Caddyfile --adapter caddyfile
# This disposable project binds only to loopback. Exercise the real gate
# first, then use a fixture-only config for the headless functional suite.
docker compose up -d --no-build --wait --wait-timeout 50
python3 host/health.py
python3 -c 'import json; d=json.load(open("stats/public/health.json"));assert d["status"]=="ok",d["issues"]'
health=$(docker compose port tailnet-health 8080)
curl -fsS --noproxy '*' "http://$health/v1/health" | cmp - stats/public/health.json
for transport in +tcp +notcp;do
 protocol=tcp; if [[ $transport == +notcp ]];then protocol=udp;fi
 dns=$(docker compose port --protocol "$protocol" dns 1053)
 test "$(dig +tries=1 +time=2 +short "$transport" @127.0.0.1 -p "${dns##*:}" console.example.com A)" = 127.0.0.1
done
edge=$(docker compose port caddy 443)
curl -fsS --max-time 6 --noproxy '*' --cacert local/test.crt --resolve "console.example.com:${edge##*:}:127.0.0.1" "https://console.example.com:${edge##*:}/health" | grep -q '"ok":true'
if [[ ${CHECK_MEDIA:-0} == 1 ]];then
  endpoint=$(docker compose port web 10443)
  test "$(curl -sk --noproxy '*' -A 'HeadlessChrome' -o /dev/null -w '%{http_code}' "https://$endpoint/desktop")" = 403
  grep -qx "COMPOSE_PROJECT_NAME=$name" .env
  sed '/# reject-headless$/d' nginx.conf >bin/fixture.conf
  cat bin/fixture.conf >nginx.conf
  docker compose exec -T web nginx -s reload
  sleep 1
  CONSOLE_HOSTS="$endpoint" docker compose up -d --no-deps --no-build api
  docker compose exec -T -d api node -e "$(cat scripts/fixture-rfb.cjs)"
  node scripts/check-path.mjs "$bundle/Contents/MacOS/Mini NAS Media" "$endpoint"
fi
echo 'Isolated seven-service deployment passed'
