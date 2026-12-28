#!/bin/sh
set -eu
# Test endpoint only. Loopback inside --network none, no published ports.
group=$(awk -F: -v gid="$GROUP" '$3==gid {print $1}' /etc/group)
test -n "$group"
case "$ACCESS" in ro) ro=yes;; rw) ro=no;; *) exit 1;; esac
mkdir -p /var/lib/samba/private /run/samba
cat > /etc/samba/smb.conf <<EOF
[global]
server role = standalone server
interfaces = lo
bind interfaces only = yes
smb ports = 445
server min protocol = SMB3
map to guest = Never
netbios name = NSTLAB
disable netbios = yes
disable spoolss = yes
load printers = no
printing = bsd
printcap name = /dev/null
passdb backend = tdbsam
[lab]
path = /data
valid users = nobody
guest ok = no
read only = $ro
force group = $group
create mask = 0660
directory mask = 0770
force create mode = 0660
force directory mode = 0770
EOF
umask 077
head -c 24 /dev/urandom |base64 >/run/key
cat /run/key /run/key |smbpasswd -a -s nobody
exec smbd -F --no-process-group
