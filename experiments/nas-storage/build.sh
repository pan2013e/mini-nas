#!/bin/sh
# Build per-experiment images. Never reuse a deployed service tag.
set -eu
cd "$(dirname "$0")"
id=$1
echo "$id" | grep -Eq '^nst-[0-9a-f]{16}$' || exit 2
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
docker build --target binaries --output "type=local,dest=$dir" ../../storage/tierfs
docker build --target integration -t "$id:samba" ../../storage
cp ../../storage/tiercheck.py worker.py guard.py "$dir/"
cat > "$dir/Dockerfile" <<'EOF'
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
RUN apk add --no-cache python3 fuse3
COPY tierfs /usr/bin/
COPY tiercheck.py worker.py guard.py /lab/
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
CMD ["python3","/lab/worker.py"]
EOF
docker build -t "$id:storage" "$dir"
