#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
image=mini-nas-storage:mover-test
if [ "${PREBUILT:-0}" != 1 ];then
  docker build -t "$image" --target mover-test storage
fi
docker run --pull=never --rm --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --memory=160m --tmpfs /tmp:size=1100m --tmpfs /lab/cache:size=32m --tmpfs /lab/disk2:size=32m \
  --mount "type=bind,src=$PWD/storage,dst=/storage,readonly" \
  --mount "type=bind,src=$PWD/scripts/check-storage.py,dst=/scripts/check-storage.py,readonly" \
  --mount "type=bind,src=$PWD/host/storage_snapshot.py,dst=/host/storage_snapshot.py,readonly" \
  -e TEST_CROSS_DEVICE=1 "$image"
