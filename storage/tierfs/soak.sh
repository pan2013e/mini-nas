#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d "$PWD/.soak-XXXXXXXX")
cleanup(){ python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' "$tmp"; }
trap cleanup EXIT
docker build --target binaries --output "type=local,dest=$tmp" .
docker build -t tierfs-test:native - <<'BUILD'
FROM node:24-alpine
RUN apk add --no-cache python3 fuse3
BUILD
cp soak.py "$tmp/"
docker build -f soak.Dockerfile -t tierfs-test:soak "$tmp"
docker run --rm --init --read-only --network none --cpus=1 --memory=320m --pids-limit=96 \
 --security-opt no-new-privileges --cap-add SYS_ADMIN --device /dev/fuse \
 --tmpfs /lab/a:size=96m --tmpfs /lab/b:size=1152m --tmpfs /lab/state:size=12m,mode=700 --tmpfs /lab/view:size=1m \
 --log-opt max-size=2m --log-opt max-file=1 tierfs-test:soak "${1:-15}"
