#!/bin/zsh
set -eu
: "${1:?Usage: verify-mac-app-architecture.sh <BellTeam.app or BellTeam.pkg>}"

verify_executable() {
  local bundle=$1 executable architectures
  executable=$(plutil -extract CFBundleExecutable raw "$bundle/Contents/Info.plist")
  architectures=$(lipo -archs "$bundle/Contents/MacOS/$executable")
  if [[ $architectures != arm64 ]]; then
    printf '%s: expected arm64, found %s\n' "$bundle" "$architectures" >&2
    return 1
  fi
  printf '%s: %s\n' "${bundle:t}" "$architectures"
}

app=$1
if [[ $app == *.pkg ]]; then
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  pkgutil --expand-full "$app" "$scratch/package"
  apps=("$scratch/package"/*/Payload/BellTeam.app(N))
  if (( ${#apps} != 1 )); then
    print -u2 "Expected one BellTeam.app in $app"
    exit 1
  fi
  app=$apps[1]
fi
verify_executable "$app"
for extension in "$app"/Contents/PlugIns/*.appex(N); do
  verify_executable "$extension"
done
