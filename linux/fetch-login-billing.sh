#!/bin/sh
# Fetch the pinned Desktop package and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.3
SHA256=f7ef28e327f23e43a160445c624a01ca6160af8e52b051c70e3b7b49152ad7eb
FILE=Kitepon.LoginBilling.Desktop.$VERSION.nupkg
mkdir -p packages-local
gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
echo "$SHA256  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
