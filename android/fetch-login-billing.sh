#!/bin/sh
# Fetch the pinned Android package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.0
SHA256=895d6d6c18cd539d9a653c7228199ff6c3871cf51622b93c6fb61be5fded09dd
FILE=Kitepon.LoginBilling.Android.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
