#!/bin/sh
# Fetch the pinned .NET child client and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.10.0
SHA256=dfcc3d97ce01f7c49fc9f84e170b0c95f0e86548759d74844efe031e0704758d
FILE=Kitepon.ApprovalBox.Client.$VERSION.nupkg
mkdir -p packages-approval-box
gh release download "client-dotnet-v$VERSION" -R kitepon/approval-box-apps -p "$FILE" -D packages-approval-box --clobber
echo "$SHA256  packages-approval-box/$FILE" | sha256sum -c - || { rm -f "packages-approval-box/$FILE"; exit 1; }
