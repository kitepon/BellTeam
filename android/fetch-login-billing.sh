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

fetch Android 0.31.10 64ed05cb304187ab4ad06bde4109c6127ef283c64bdd067e2863cd77468492a7
fetch Desktop 0.31.10 9459303ed692ddc1415d0e85b9b1f7233ed2521ad7754e6eaa92cc0d1c616017
