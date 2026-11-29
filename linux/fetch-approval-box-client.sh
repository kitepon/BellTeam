#!/bin/sh
# Fetch the pinned .NET child client and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.8.3
SHA256=761d6b9b3d3bd8d02cab5ef06bac26f2382ba6141753051852935f9799c860c7
FILE=Kitepon.ApprovalBox.Client.$VERSION.nupkg
mkdir -p packages-approval-box
gh release download "client-dotnet-v$VERSION" -R kitepon/approval-box-apps -p "$FILE" -D packages-approval-box --clobber
echo "$SHA256  packages-approval-box/$FILE" | sha256sum -c - || { rm -f "packages-approval-box/$FILE"; exit 1; }
