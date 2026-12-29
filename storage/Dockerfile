FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS storage
ARG ALPINE_MIRROR
RUN if [ -n "$ALPINE_MIRROR" ]; then \
      echo "$ALPINE_MIRROR" | grep -Eq '^https://[a-zA-Z0-9.-]+(/[a-zA-Z0-9._-]+)*$' && \
      sed -i "s|^https://cdn.alpinelinux.org/|$ALPINE_MIRROR/|" /etc/apk/repositories; \
    fi
RUN apk add --no-cache samba-server samba-common-tools python3 tzdata restic && command -v smbd && command -v testparm && mkdir -p /var/lib/samba/private /run/samba /var/log/samba /var/cache/samba
WORKDIR /storage
CMD ["node","storage.mjs"]
# Build the Samba compatibility module and notification fix without the FUSE driver.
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
FROM storage AS direct
COPY storage.mjs views.mjs maintenance.py replicas.py volume_guard.py /storage/
COPY --from=names-build /tmp/tiernames.so /usr/lib/samba/vfs/
COPY --from=notify-build /tmp/smbd /usr/local/sbin/smbd
RUN test "$(command -v smbd)" = /usr/local/sbin/smbd && smbd -V
