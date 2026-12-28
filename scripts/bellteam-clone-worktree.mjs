#!/usr/bin/env node
// bellteam-clone-worktree <repoPath> [baseRef]: linked worktree inside the current clone folder.
import { addWorktree, findCloneDir } from '../src/seat-clones/workspace.mjs'

const [repoPath, baseRef] = process.argv.slice(2)
if (!repoPath) {
  console.error('usage: bellteam-clone-worktree <repoPath> [baseRef]')
  process.exit(2)
}
const made = await addWorktree(await findCloneDir(process.cwd()), repoPath, baseRef)
console.log(made.worktreePath)
