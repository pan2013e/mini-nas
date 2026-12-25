FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
RUN apk add --no-cache samba-common-tools && command -v smbpasswd && command -v pdbedit && mkdir -p /etc/samba /run/samba /var/log/samba /var/cache/samba
COPY smb.conf /etc/samba/smb.conf
CMD ["node","/service/accounts.mjs"]
