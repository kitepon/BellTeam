#!/usr/bin/env bash
# Delete remote branches whose merge into origin/main changes nothing (everything they carry is already on main).
# Skips main, protected branches and open pull request heads. DRY_RUN=1 only lists. Needs GH_TOKEN and GITHUB_REPOSITORY unless DRY_RUN=1 with PROTECTED/OPEN_HEADS set.
set -euo pipefail
main_tree=$(git rev-parse 'origin/main^{tree}')
protected=${PROTECTED-$(gh api "repos/$GITHUB_REPOSITORY/branches?protected=true" --paginate --jq '.[].name')}
open_heads=${OPEN_HEADS-$(gh pr list --state open --limit 1000 --json headRefName --jq '.[].headRefName')}
git for-each-ref --format='%(refname:strip=3)' refs/remotes/origin | while read -r branch; do
  case "$branch" in HEAD|main) continue ;; esac
  # keep any name with characters that could change the DELETE URL (# % ? and the like): only a plain name is ever deleted
  [[ $branch =~ ^[A-Za-z0-9._/-]+$ ]] || continue
  grep -qxF -- "$branch" <<<"$protected"$'\n'"$open_heads" && continue
  # exit 0 and the same tree as main = nothing left to merge; a conflict or unrelated history exits non-zero and keeps the branch
  tree=$(git merge-tree --write-tree origin/main "origin/$branch" 2>/dev/null) || continue
  [ "${tree%%$'\n'*}" = "$main_tree" ] || continue
  if [ "${DRY_RUN:-}" = 1 ]; then echo "would delete $branch"; else
    gh api -X DELETE "repos/$GITHUB_REPOSITORY/git/refs/heads/$branch" --silent && echo "deleted $branch"
  fi
done
