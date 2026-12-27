#!/bin/sh
# An isolated functional test with no network, host credentials or host data.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d "$PWD/.binaries-XXXXXXXX")
trap 'rm -f "$work/tierfs" "$work/faultfs";rmdir "$work"' EXIT
docker build --target binaries --output "type=local,dest=$work" .
docker build -t tierlab:native-test - <<'DOCKER'
FROM node:24-alpine
RUN apk add --no-cache python3 fuse3
DOCKER
docker run --rm --network none --init --device /dev/fuse --cap-add SYS_ADMIN \
  --security-opt no-new-privileges --memory=384m --pids-limit=96 \
  --tmpfs /lab/fast:size=64m --tmpfs /lab/bulk:size=1152m --tmpfs /lab/state:mode=700 \
  --mount "type=bind,src=$work,dst=/labfs,readonly" \
  --mount "type=bind,src=$PWD/test-native.py,dst=/check.py,readonly" \
  --mount "type=bind,src=$PWD/test-extra.py,dst=/extra.py,readonly" \
  -e TIER_READ_CACHE -e TIER_PASSTHROUGH -e TIER_IO="${TIER_IO:-auto}" tierlab:native-test python3 -B -u /check.py
