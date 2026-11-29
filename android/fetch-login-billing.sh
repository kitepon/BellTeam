#!/bin/sh
# Fetch the Android form and the child client's Desktop dependency from the same release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.2
mkdir -p packages-local

fetch() {
    FILE=Kitepon.LoginBilling.$1.$VERSION.nupkg
    gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
    echo "$2  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
}

fetch Android 49a3c1e1b34cc3d8385190ca5a2efe454b9a78f39950006e996df9d69ecf8036
fetch Desktop 312cd37dc084faabbd45a64b0fd3bada1cc9069a3b6dbda6d292af59ed887053
