#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker build --target runtime -t mini-nas-storage:runtime storage
docker build --target integration -t mini-nas-storage:integration storage
docker build -t mini-nas-storage:bench - <<'DOCKER'
FROM mini-nas-storage:runtime
RUN apk add --no-cache samba-client
DOCKER
STORAGE_BENCH=1 python3 -B scripts/check-files.py
