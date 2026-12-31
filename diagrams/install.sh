#!/bin/sh
# Places or updates the diagrams command for seats: diagrams/install.sh [<target>] [<ref>], run inside a BellTeam clone.
# The old copy stays until the new one works.
set -eu
clone=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
target=${1:-/srv/bellteam/shared/tools/diagrams}
commit=$(git -C "$clone" rev-parse --verify "${2:-origin/main}^{commit}")
new=$(mktemp -d "$target.new.XXXXXX")
trap 'rm -rf "$new"' EXIT
chmod 755 "$new"
git -C "$clone" archive "$commit" diagrams src/diagrams | tar -x -C "$new"
npm ci --prefix "$new/diagrams" --no-audit --no-fund
mkdir "$new/bin"
echo "import '../diagrams/bin/diagrams.mjs'" > "$new/bin/diagrams.mjs"
cat > "$new/README.md" <<EOF
# diagrams

Checks, shows and exports the diagrams and state machines of BellTeam. Owner: Arkranger Red (bot-3109fb01).
Placed by diagrams/install.sh from kitepon/BellTeam@$commit; do not edit here.
Use: node $target/bin/diagrams.mjs --help. Instructions: docs/architecture/modules/diagrams/writing.md in the BellTeam repository.
EOF
node "$new/bin/diagrams.mjs" show --repo "$clone" > /dev/null
rm -rf "$target.old"
[ ! -e "$target" ] || mv "$target" "$target.old"
mv "$new" "$target"
rm -rf "$target.old"
echo "diagrams $commit -> $target"
