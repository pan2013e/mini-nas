FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS lock-build
RUN apk add --no-cache --timeout 20 build-base tdb-dev
COPY tdb-lock.c /tmp/
RUN cc -Wall -Wextra -Werror -O2 /tmp/tdb-lock.c -ltdb -o /tdb-lock
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
RUN apk add --no-cache samba-common-tools && command -v smbpasswd && command -v pdbedit && mkdir -p /etc/samba /run/samba /var/log/samba /var/cache/samba
COPY smb.conf /etc/samba/smb.conf
COPY --from=lock-build /tdb-lock /usr/bin/
CMD ["node","/service/accounts.mjs"]
