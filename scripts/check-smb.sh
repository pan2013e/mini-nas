#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
target=integration
if [ "${TIER_NAME_HINTS:-0}" = 1 ];then target=integration-names;fi
image=mini-nas-storage:$target
if [ "${PREBUILT:-0}" != 1 ];then
 docker build -t "$image" --target "$target" storage
fi
# Only use a disposable subdirectory prepared by the APFS test helper.
cache=(--tmpfs /volumes/cache:size=1050m)
if [ "$#" -gt 0 ]; then
  [[ "$1" == /Volumes/*/.storage-lab-* && -d "$1" && ! -L "$1" && -n "${APFS_FIXTURE:-}" ]] || exit 1
  cache=(--mount "type=bind,src=$1,dst=/volumes/cache" -e APFS_FIXTURE)
fi
view=(-e UNIFIED_VIEW=0)
if [[ "${UNIFIED_VIEW:-0}" = 1 ]]; then
  view=(--device /dev/fuse --cap-add SYS_ADMIN -e UNIFIED_VIEW=1)
fi
docker run -e TEST_DRIVER "${view[@]}" --pull=never --rm --init --network none --hostname mininas --add-host mininas:127.0.0.1 --dns 127.0.0.1 --pids-limit 96 --memory 320m \
  --tmpfs /volumes/disk1 --tmpfs /volumes/disk2 "${cache[@]}" \
  --tmpfs /work --tmpfs /var/lib/samba --tmpfs /policy --tmpfs /ipc --tmpfs /run/samba \
  --mount "type=bind,src=$PWD/storage,dst=/storage,readonly" \
  --mount "type=bind,src=$PWD/app/shares.mjs,dst=/app/shares.mjs,readonly" \
  --mount "type=bind,src=$PWD/accounts/smb.conf,dst=/etc/samba/smb.conf,readonly" \
  --mount "type=bind,src=$PWD/accounts/accounts.mjs,dst=/app/accounts.mjs,readonly" \
  --mount "type=bind,src=$PWD/app/state.mjs,dst=/app/state.mjs,readonly" \
  --mount "type=bind,src=$PWD/app/policy.mjs,dst=/app/policy.mjs,readonly" \
  "$image" node /storage/fixture.mjs
