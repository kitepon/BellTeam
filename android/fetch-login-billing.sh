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

fetch Android 0.31.11 4166790c51c0111b200b894c96c1c4c5457b7235531a2a08bc1806f0f6a823dc
fetch Desktop 0.31.11 0620fb54c876f129454156b29a77d4beb87795b50dd4478c33c81af4cc272937
