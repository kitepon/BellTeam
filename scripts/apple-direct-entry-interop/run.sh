#!/bin/sh
# Builds the Swift client for macOS and runs it against the real Node F26 server. Needs node and swiftc.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
swiftc -O -o "$out/interop" "$root/ios/BellBot/Shared/DirectEntryProtocol.swift" "$root/scripts/apple-direct-entry-interop/main.swift"
"$out/interop" "$root"
