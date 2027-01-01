#!/usr/bin/env bash
# Install the Ratchet module under a versioned directory and move "current" to it. Linux x86_64 and aarch64 (arm64).
# Usage: install.sh <tools-root>/ratchet <version-dir-name>   e.g. /srv/bellteam/shared/tools/ratchet v3
#        install.sh --in-tree                                  only fetch the pinned binary next to the sources (tests)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -m)" in x86_64) arch=x86_64 ;; aarch64|arm64) arch=aarch64 ;; *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;; esac
base=$(awk '$1=="release_base"{print $2}' "$here/VERSION")
read -r tsha bsha < <(awk -v a="$arch" '$1==a{print $3, $5}' "$here/VERSION")
fetch() { # fetch <dest-bin-dir>
  local tmp; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' RETURN
  curl -fsSL "${base}${arch}-unknown-linux-gnu.tar.gz" -o "$tmp/r.tgz"
  echo "$tsha  $tmp/r.tgz" | sha256sum -c - >/dev/null
  tar xzf "$tmp/r.tgz" -C "$tmp"; install -m 755 "$tmp"/ratchet-*/ratchet "$1/ratchet"
  echo "$bsha  $1/ratchet" | sha256sum -c - >/dev/null
}
if [ "${1:-}" = "--in-tree" ]; then fetch "$here/bin"; exit 0; fi
root=$1; ver=$2; dest="$root/$ver"
[ -e "$dest" ] && { echo "$dest exists" >&2; exit 1; }
mkdir -p "$dest/bin" "$dest/rules" "$dest/config"
cp "$here"/bin/*.mjs "$here"/bin/*.machine.json "$dest/bin/"; cp "$here/rules/bellteam-rules.md" "$dest/rules/"; cp "$here/config/user-guidance" "$dest/config/"; cp "$here/harness-entries.json" "$here/VERSION" "$dest/"
fetch "$dest/bin"; chmod -R a-w "$dest"; ln -sfn "$ver" "$root/current"
# Light real-directory copy for remote mirrors (no ELF, no symlink): the wrapper runs without upstream.
hook="$root-hook"; tmp="$hook.new.$$"; rm -rf "$tmp"; mkdir -p "$tmp/bin" "$tmp/rules" "$tmp/config"
cp "$here"/bin/*.mjs "$here"/bin/*.machine.json "$tmp/bin/"; cp "$here/rules/bellteam-rules.md" "$tmp/rules/"; cp "$here/config/user-guidance" "$tmp/config/"
[ -d "$hook" ] && chmod -R u+w "$hook" && rm -rf "$hook"; mv "$tmp" "$hook"
