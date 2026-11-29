#!/bin/sh
# Fetch the pinned Desktop package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.1
SHA256=a915c1016883fc00b95baefae07f3d87a20caa859f2a5ee39fadc762bb91035f
FILE=Kitepon.LoginBilling.Desktop.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
