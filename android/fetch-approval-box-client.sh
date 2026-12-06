#!/bin/sh
# Fetch the pinned .NET child client and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.9.0
SHA256=f532ac2f959978c0352be71ef373b97ab2e817a7b18dffba71d5f32d88b903e3
FILE=Kitepon.ApprovalBox.Client.$VERSION.nupkg
mkdir -p packages-approval-box
gh release download "client-dotnet-v$VERSION" -R kitepon/approval-box-apps -p "$FILE" -D packages-approval-box --clobber
echo "$SHA256  packages-approval-box/$FILE" | sha256sum -c - || { rm -f "packages-approval-box/$FILE"; exit 1; }
