#!/bin/sh
# Fetch the pinned Desktop package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.31.4
SHA256=01f0637854ffc9349e83a075d13dff249716dcbfe61ca19d25da01ad9e716175
FILE=Kitepon.LoginBilling.Desktop.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
