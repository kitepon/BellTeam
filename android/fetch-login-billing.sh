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

fetch Android 0.30.4 b1c077b2780d195c4d80d9ce171d7707aedb96b56bccab64667dcbc50aed3a65
fetch Desktop 0.30.4 fa36351ac79ad8a47e9c8c1be1c2b53e5a8b815b924e3d94d25c3b1b82654707
