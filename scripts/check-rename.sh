#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# Fault hooks exist only in this throwaway image, never in the runtime module.
docker build --target gate-builder -t mini-nas-storage:rename-builder storage
docker build -t mini-nas-storage:rename-test - <<'DOCKER'
FROM mini-nas-storage:rename-builder
RUN cc -O2 -Wall -Wextra -Werror -DMINI_TEST_FAULTS -shared -fPIC /tmp/gate.c -lfuse3 -o /usr/lib/libfusemod_nasgate.so && cp /tmp/mini-replay /usr/bin/
DOCKER
docker run --rm --pull=never --network none --init --pids-limit 72 --memory 256m \
  --device /dev/fuse --cap-add SYS_ADMIN --security-opt=no-new-privileges \
  --tmpfs /volumes/cache:size=32m --tmpfs /volumes/disk1:size=32m --tmpfs /work --tmpfs /run/samba \
  --mount "type=bind,src=$PWD/storage/views.mjs,dst=/storage/views.mjs,readonly" \
  --mount "type=bind,src=$PWD/scripts/check-rename.py,dst=/check.py,readonly" \
  mini-nas-storage:rename-test python3 -B -u /check.py
