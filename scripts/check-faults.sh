#!/bin/sh
# The only data drives visible here are three bounded disposable tmpfs mounts.
set -eu
cd "$(dirname "$0")/.."
if [ "${PREBUILT:-0}" != 1 ]; then
  docker build --target runtime -t mini-nas-storage:runtime storage
fi
docker run --rm --pull=never --network none --init --pids-limit 64 --memory 512m \
  --device /dev/fuse --cap-add SYS_ADMIN --security-opt=no-new-privileges \
  --tmpfs /volumes/cache:size=64m --tmpfs /volumes/disk1:size=1152m \
  --tmpfs /volumes/disk2:size=64m --tmpfs /work --tmpfs /guard --tmpfs /run/samba \
  --mount "type=bind,src=$PWD/scripts/check-faults.py,dst=/faults.py,readonly" \
  mini-nas-storage:runtime python3 -B -u /faults.py
