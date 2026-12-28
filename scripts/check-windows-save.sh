#!/bin/sh
# Disposable SMB3 client, server, project, account and scratch data. No ports.
set -eu
cd "$(dirname "$0")/.."
tag="mini-save-check-$(python3 -c 'import secrets;print(secrets.token_hex(6))')"
cleanup() {
  docker image rm "$tag:python" "$tag:client" "$tag:runtime" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker build --target runtime-names -t "$tag:runtime" storage
docker build --target integration -t "$tag:client" storage
docker build --build-arg BASE="$tag:client" -t "$tag:python" - <<'BUILD'
ARG BASE=node:24-alpine
FROM ${BASE}
RUN apk add --no-cache py3-pip py3-cryptography py3-cffi
RUN pip install --no-cache-dir --target /labdeps --no-deps smbprotocol==1.15.0 pyspnego==0.12.0
ENV PYTHONPATH=/labdeps
RUN python3 -c 'import smbprotocol,spnego,smbclient'
BUILD
TEST_SAVE_COMPAT=1 TEST_RUNTIME="$tag:runtime" TEST_CLIENT="$tag:client" \
  TEST_WIN_CLIENT="$tag:python" python3 -Bu scripts/check-web-apply.py
