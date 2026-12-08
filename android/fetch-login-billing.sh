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

fetch Android 0.31.1 1ea4f49503fe3e82654259209599c23ef4b8c0eceea610aadc4498b231f367b2
fetch Desktop 0.31.1 0919f05271802a098013d00e30fc9e102e0c639a1b379e57057af23709348f46
