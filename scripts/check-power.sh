#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ "${PREBUILT:-0}" != 1 ];then
  docker build --target runtime -t mini-nas-storage:runtime storage
  docker build -t mini-nas-storage:power-test scripts/power
fi
docker run --rm --pull=never --init --network none --read-only --cap-drop ALL --cpus 2 --memory 1g --tmpfs /tmp:size=384m \
  --mount "type=bind,src=$PWD/scripts/power,dst=/tests,readonly" \
  --mount "type=bind,src=$PWD/storage,dst=/source,readonly" \
  mini-nas-storage:power-test python3 -B -u /tests/run.py
