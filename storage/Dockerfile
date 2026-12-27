FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS storage
RUN apk add --no-cache samba-server samba-common-tools unionfs-fuse libcap-utils python3 tzdata && command -v smbd && command -v testparm && mkdir -p /var/lib/samba/private /run/samba /var/log/samba /var/cache/samba
WORKDIR /storage
CMD ["node","storage.mjs"]
FROM storage AS mover-test
RUN apk add --no-cache python3 tzdata || apk add --no-cache python3 tzdata
CMD ["python3","-B","/scripts/check-storage.py"]
FROM storage AS integration
RUN apk add --no-cache samba-client && command -v smbclient
FROM storage AS runtime
RUN apk add --no-cache restic || apk add --no-cache restic
COPY *.mjs *.py /storage/
