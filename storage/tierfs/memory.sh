#!/bin/sh
set -eu
cd "$(dirname "$0")"
docker build -t tierlab:vg - <<'DOCKER'
FROM node:24-alpine
RUN apk add --no-cache build-base fuse3-dev python3 valgrind fuse3
DOCKER
docker run ${LAB_CPUS:+--cpuset-cpus="$LAB_CPUS"} --rm --init --network none --device /dev/fuse --cap-add SYS_ADMIN \
  --security-opt no-new-privileges --memory 512m --pids-limit 96 \
  --tmpfs /lab/a:size=96m --tmpfs /lab/b:size=1152m --tmpfs /lab/s:size=16m,mode=700 \
  --mount "type=bind,src=$PWD,dst=/src,readonly" -w /src tierlab:vg \
  sh -ec 'cc -std=gnu11 -g -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -pthread tierfs.c -lfuse3 -o /tmp/fs
          python3 -B -u test-memory.py'
