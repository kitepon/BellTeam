#!/bin/sh
# Fetch the pinned Desktop package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.2
SHA256=312cd37dc084faabbd45a64b0fd3bada1cc9069a3b6dbda6d292af59ed887053
FILE=Kitepon.LoginBilling.Desktop.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
