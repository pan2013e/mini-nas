FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS storage
ARG ALPINE_MIRROR
RUN if [ -n "$ALPINE_MIRROR" ]; then \
      echo "$ALPINE_MIRROR" | grep -Eq '^https://[a-zA-Z0-9.-]+(/[a-zA-Z0-9._-]+)*$' && \
      sed -i "s|^https://cdn.alpinelinux.org/|$ALPINE_MIRROR/|" /etc/apk/repositories; \
    fi
RUN apk add --no-cache samba-server samba-common-tools unionfs-fuse libcap-utils python3 tzdata && command -v smbd && command -v testparm && mkdir -p /var/lib/samba/private /run/samba /var/log/samba /var/cache/samba
WORKDIR /storage
CMD ["node","storage.mjs"]
FROM storage AS mover-test
RUN apk add --no-cache python3 tzdata || apk add --no-cache python3 tzdata
CMD ["python3","-B","/scripts/check-storage.py"]
FROM storage AS gate-builder
RUN apk add --no-cache build-base fuse3-dev
COPY gate.c placement.h rename.h /tmp/
RUN cc -O2 -Wall -Wextra -Werror -shared -fPIC /tmp/gate.c -lfuse3 -o /tmp/libfusemod_nasgate.so
RUN cc -O2 -Wall -Wextra -Werror -DMINI_REPLAY /tmp/gate.c -lfuse3 -o /tmp/mini-replay
FROM gate-builder AS tier-builder
COPY tierfs/*.c tierfs/*.h /build/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -pthread /build/tierfs.c -lfuse3 -o /tmp/tierfs
FROM storage AS guarded
COPY --from=tier-builder /tmp/tierfs /usr/bin/
COPY --from=gate-builder /tmp/libfusemod_nasgate.so /usr/lib/
COPY --from=gate-builder /tmp/mini-replay /usr/bin/
FROM guarded AS integration
RUN apk add --no-cache samba-client && command -v smbclient
FROM tier-builder AS app-guard
COPY appguard.c /tmp/
RUN cc -std=gnu11 -Wall -Wextra -Werror -Os -static /tmp/appguard.c -o /tmp/nas-entry

FROM guarded AS runtime
COPY --from=app-guard /tmp/nas-entry /usr/bin/nas-entry
RUN apk add --no-cache restic || apk add --no-cache restic
COPY *.mjs *.py /storage/

# Optional, version-matched Samba SDK. Keep it out of the running image.
FROM storage AS names-sdk
RUN apk add --no-cache build-base samba-dev samba-client pkgconf python3-dev perl tevent-dev talloc-dev tdb-dev ldb-dev gnutls-dev acl-dev attr-dev zlib-dev popt-dev jansson-dev libarchive-dev libcap-dev linux-headers libtirpc-dev libbsd-dev liburing-dev curl perl-parse-yapp flex bison m4 \
 && test "$(smbd -V)" = "Version 4.23.15"
ADD --checksum=sha256:07eb73146d141800df107d389faafbe136cc94576843d266c0c39f38ae02126e https://download.samba.org/pub/samba/stable/samba-4.23.15.tar.gz /tmp/samba.tar.gz
RUN tar -xzf /tmp/samba.tar.gz
WORKDIR /storage/samba-4.23.15
COPY names/configure /tmp/configure
RUN sh /tmp/configure
FROM names-sdk AS notify-build
COPY names/build-smbd names/notify-4.23.15.patch /tmp/
RUN sh /tmp/build-smbd
FROM names-sdk AS names-build
COPY names/check.c names/fold.py tierfs/fold.h tierfs/fold-table.h /tmp/
RUN cc -O2 -fPIC -shared /tmp/check.c -o /tmp/fold-check.so && python3 /tmp/fold.py --check && python3 /tmp/fold.py --han >/tmp/han.h
COPY names/compile names/cadence.h names/directories.h names/observe.h names/listing.h names/mac-id.h names/save.h names/tiernames.c tierfs/name-query.h /tmp/
RUN sh /tmp/compile
FROM runtime AS runtime-names
COPY --from=names-build /tmp/tiernames.so /usr/lib/samba/vfs/
COPY --from=notify-build /tmp/smbd /usr/local/sbin/smbd
RUN test "$(command -v smbd)" = /usr/local/sbin/smbd && smbd -V
FROM integration AS integration-names
COPY --from=names-build /tmp/tiernames.so /usr/lib/samba/vfs/
COPY --from=notify-build /tmp/smbd /usr/local/sbin/smbd
RUN test "$(command -v smbd)" = /usr/local/sbin/smbd && smbd -V
FROM runtime AS standard
