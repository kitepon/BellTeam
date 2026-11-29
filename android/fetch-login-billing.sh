#!/bin/sh
# Fetch the pinned Android package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.2
SHA256=49a3c1e1b34cc3d8385190ca5a2efe454b9a78f39950006e996df9d69ecf8036
FILE=Kitepon.LoginBilling.Android.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
