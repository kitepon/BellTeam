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

fetch Android 0.31.2 ba4645ccb403a842f5e8b6e6e14343e4fe51abc49e9c5c2903479467508b774f
fetch Desktop 0.31.2 0b45acf916f83a4f567ac65db11bd852b296d6609f19c0e41f43f2c8945ac39e
