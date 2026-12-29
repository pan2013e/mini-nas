#!/bin/zsh
# Opt-in per-mount metadata freshness for macOS SMB clients.
# Passwords are handled exclusively by Apple's mount_smbfs.
emulate -LR zsh
set -eu
umask 077
die() { print -u2 -r -- "$1"; exit 1; }
[[ $OSTYPE == darwin* ]] || die '请在 macOS 上运行。'
if (( $# == 0 )); then
    read -r 'server?服务器地址（主机名或 IPv4）：'
    read -r 'share?共享名：'
    read -r 'account?SMB 账号：'
elif (( $# == 3 )); then
    server=$1
    share=$2
    account=$3
else
    die '用法：mount-macos-share.command 服务器 共享名 SMB账号'
fi
host_pattern='^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$'
user_pattern='^[a-z][a-z0-9_-]{0,30}$'
share_pattern='^[[:alnum:]][[:alnum:]_ -]{0,47}$'
[[ $server =~ $host_pattern ]] || die '请仅输入主机名或 IPv4 地址，可附端口。'
[[ $account =~ $user_pattern && $account != root ]] || die '请使用 SMB 账号。'
[[ $share =~ $share_pattern ]] || die '请核对共享名。'
if [[ $server == *:* ]]; then
    number=${server##*:}
    (( number > 0 && number <= 65535 )) || die '端口超出范围。'
fi
# Use an empty, dedicated local directory. Never cover existing contents.
base="$HOME/Mini NAS"
group="$base/${server//:/_}"
target="$group/$share"
for folder in "$base" "$group" "$target"; do
    [[ ! -L "$folder" ]] || die '挂载目录不能是符号链接。'
    if [[ ! -e "$folder" ]]; then
        # Make a newly created local placeholder read-only. A disconnected
        # share must not turn into a writable local destination by mistake.
        if [[ $folder == "$target" ]]; then
            /bin/mkdir -m 500 "$folder"
        else
            /bin/mkdir -m 700 "$folder"
        fi
    fi
    [[ -d "$folder" && -O "$folder" ]] || die '需要当前用户拥有的本地目录。'
done
[[ $(/usr/bin/stat -f '%d' "$group") == $(/usr/bin/stat -f '%d' "$target") ]] ||
    die '当前路径已挂载，请先推出旧连接。'
[[ ! -w "$target" ]] ||
    die '现有本地目录可写，断开后可能误写本机。请先核对并移走该目录。'
entry=$(/usr/bin/find "$target" -mindepth 1 -maxdepth 1 -print -quit) ||
    die '无法检查挂载目录。'
[[ -z "$entry" ]] || die '挂载目录非空，请先检查。'
print -r -- "即将连接 //$server/$share，仅本次挂载关闭元数据缓存。"
# Encode one UTF-8 path component without passing a password in argv.
encode_share() {
    local LC_ALL=C ch
    local -i i
    for (( i=1; i<=${#1}; i++ )); do
        ch=${1[i]}
        if [[ $ch == [a-zA-Z0-9_-] ]]; then
            printf '%s' "$ch"
        else
            printf '%%%02X' "'$ch"
        fi
    done
}
resource="//${account}@${server}/$(encode_share "$share")"
/sbin/mount_smbfs -o nomdatacache,forcenewsession "$resource" "$target"
print -r -- "已挂载到 $target"
print -r -- '在访达中按 ⇧⌘G 输入上面的路径。结束使用时请推出此共享。'
