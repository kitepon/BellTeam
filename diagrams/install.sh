#!/bin/sh
# Places or updates the diagrams command and its skill for seats: diagrams/install.sh [<target>] [<ref>], run inside a BellTeam clone.
# The skill gets a folder of its own, <target>-skill, small enough for the tool mirror to remote terminals.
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
Use: node $target/bin/diagrams.mjs --help. What to do and when: $target-skill/SKILL.md. How to write a diagram: docs/architecture/modules/diagrams/writing.md in the BellTeam repository.
EOF
node "$new/bin/diagrams.mjs" show --repo "$clone" > /dev/null
rm -rf "$target.old"
[ ! -e "$target" ] || mv "$target" "$target.old"
mv "$new" "$target"
rm -rf "$target.old"
mkdir -p "$target-skill"
# With this marker the next start of BellTeam would put the image's older copy back (src/bundled-skills.mjs).
rm -f "$target-skill/.bellteam-bundled"
mv "$target/diagrams/SKILL.md" "$target-skill/SKILL.md"
cat > "$target-skill/README.md" <<EOF
# diagrams-skill

The skill "diagrams": when and how to read, change and check a diagram. Owner: Arkranger Red (bot-3109fb01).
Placed by diagrams/install.sh from kitepon/BellTeam@$commit; do not edit here. The command it uses is in $target.
EOF
echo "diagrams $commit -> $target"
