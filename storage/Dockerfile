FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS storage
ARG ALPINE_MIRROR
RUN if [ -n "$ALPINE_MIRROR" ]; then \
      echo "$ALPINE_MIRROR" | grep -Eq '^https://[a-zA-Z0-9.-]+(/[a-zA-Z0-9._-]+)*$' && \
      sed -i "s|^https://cdn.alpinelinux.org/|$ALPINE_MIRROR/|" /etc/apk/repositories; \
    fi
RUN apk add --no-cache samba-server samba-common-tools python3 tzdata restic && command -v smbd && command -v testparm && mkdir -p /var/lib/samba/private /run/samba /var/log/samba /var/cache/samba
WORKDIR /storage
CMD ["node","storage.mjs"]
FROM storage AS direct
COPY storage.mjs views.mjs maintenance.py replicas.py volume_guard.py /storage/
