#!/bin/sh
# Fetch the Android form and the exact Desktop version required by Kitepon.ApprovalBox.Client.
set -eu
cd "$(dirname "$0")"
mkdir -p packages-local

fetch() {
    FILE=Kitepon.LoginBilling.$1.$2.nupkg
    gh release download "v$2" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
    echo "$3  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
}

fetch Android 0.29.5 c31f7b47b8b656a6be5d0b915504750c16e52bc424e9aac5a230264b430efd70
fetch Desktop 0.29.3 f7ef28e327f23e43a160445c624a01ca6160af8e52b051c70e3b7b49152ad7eb
