#!/bin/sh
# Fetch the pinned Desktop package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.31.1
SHA256=0919f05271802a098013d00e30fc9e102e0c639a1b379e57057af23709348f46
FILE=Kitepon.LoginBilling.Desktop.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
