#!/bin/sh
# Fetch the pinned .NET child client and check its digest against the published release.
set -eu
cd "$(dirname "$0")"
VERSION=0.8.1
SHA256=e50a33fc638016f75f02ac4d6f020c17737f06ea113d94088c248a764cca9c73
FILE=Kitepon.ApprovalBox.Client.$VERSION.nupkg
mkdir -p packages-approval-box
gh release download "client-dotnet-v$VERSION" -R kitepon/approval-box-apps -p "$FILE" -D packages-approval-box --clobber
echo "$SHA256  packages-approval-box/$FILE" | sha256sum -c - || { rm -f "packages-approval-box/$FILE"; exit 1; }
