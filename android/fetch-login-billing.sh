#!/bin/sh
# Fetch the pinned Android package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.1
SHA256=44c0518401fa26ce0cb131e39813c611f5ee24d88ae8c3510af1828297346cb0
FILE=Kitepon.LoginBilling.Android.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
