#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker build --target runtime -t mini-nas-storage:runtime storage
docker run --rm --pull=never --network none --cap-drop ALL --read-only --tmpfs /tmp --tmpfs /fixture \
  --mount "type=bind,src=$PWD/scripts/check-replica.py,dst=/check.py,readonly" \
  mini-nas-storage:runtime python3 -B /check.py
