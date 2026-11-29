#!/bin/sh
# Fetch the Android form and the child client's Desktop dependency from the same release.
set -eu
cd "$(dirname "$0")"
VERSION=0.29.3
mkdir -p packages-local

fetch() {
    FILE=Kitepon.LoginBilling.$1.$VERSION.nupkg
    gh release download "v$VERSION" -R kitepon/login-billing -p "$FILE" -D packages-local --clobber
    echo "$2  packages-local/$FILE" | sha256sum -c - || { rm -f "packages-local/$FILE"; exit 1; }
}

fetch Android 7b65eb2a703ab024df7bd7eca6b2692e0452374dd70849558c5d8e4f9aea8b35
fetch Desktop f7ef28e327f23e43a160445c624a01ca6160af8e52b051c70e3b7b49152ad7eb
