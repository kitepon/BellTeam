#!/bin/sh
# Fetch the Android form and the Desktop version (at least what) needed by Kitepon.ApprovalBox.Client.
set -eu
cd "$(dirname "$0")"
mkdir -p packages-local

fetch() {
    FILE=Kitepon.LoginBilling.$1.$2.nupkg
    gh release download "v$2" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
    echo "$3  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
}

fetch Android 0.31.13 aca8d7419a5658ca4ebc1796aee6f10bda3719538eb3c803e4128a1cd489441f
fetch Desktop 0.31.13 3e341d32407c53847a229ebafd803e676c4e2af7160364657df87b3f18a691d7
