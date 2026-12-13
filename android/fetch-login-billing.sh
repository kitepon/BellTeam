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

fetch Android 0.31.4 c8fbfee71961147ff1f66712090c5c39563acdd1e8b8af65f5cdda04ae90ae08
fetch Desktop 0.31.4 01f0637854ffc9349e83a075d13dff249716dcbfe61ca19d25da01ad9e716175
