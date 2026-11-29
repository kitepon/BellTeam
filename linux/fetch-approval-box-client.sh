#!/bin/sh
# Fetch the pinned .NET child client and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.8.2
SHA256=de7b32234ad5b437b8dd401c86c3fb50b0008ff493e0f32559efa30730eb4104
FILE=Kitepon.ApprovalBox.Client.$VERSION.nupkg
mkdir -p packages-approval-box
gh release download "client-dotnet-v$VERSION" -R kitepon/approval-box-apps -p "$FILE" -D packages-approval-box --clobber
echo "$SHA256  packages-approval-box/$FILE" | sha256sum -c - || { rm -f "packages-approval-box/$FILE"; exit 1; }
