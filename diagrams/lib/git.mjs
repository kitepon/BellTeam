// Everything is read from commits, so a result depends on nothing else. Uncommitted work becomes a commit first.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const git = (repo, args, options = {}) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 2 ** 30, stdio: ['pipe', 'pipe', 'pipe'], ...options })
export const commitOf = (repo, ref) => git(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).trim()
export const filesOf = (repo, commit) => git(repo, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean)

/** The working tree as a commit, new files included. The member's own index and files stay as they are. */
export function workingCommit(repo) {
  const head = commitOf(repo, 'HEAD')
  if (!git(repo, ['status', '--porcelain'])) return head
  const directory = mkdtempSync(join(tmpdir(), 'diagrams-'))
  try {
    const own = resolve(repo, git(repo, ['rev-parse', '--git-path', 'index']).trim()), index = join(directory, 'index')
    if (existsSync(own)) copyFileSync(own, index)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    git(repo, ['add', '-A'], { env })
    const tree = git(repo, ['write-tree'], { env }).trim()
    return git(repo, ['-c', 'user.name=diagrams', '-c', 'user.email=diagrams@localhost', 'commit-tree', tree, '-p', head, '-m', 'working tree']).trim()
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

export function readFiles(repo, commit, paths) {
  const found = new Map()
  if (!paths.length) return found
  const data = git(repo, ['cat-file', '--batch'], { input: Buffer.from(paths.map(path => `${commit}:${path}\n`).join('')), encoding: 'buffer' })
  let at = 0
  for (const path of paths) {
    const end = data.indexOf(10, at), size = Number(data.toString('utf8', at, end).split(' ').at(-1))
    found.set(path, data.toString('utf8', end + 1, end + 1 + size))
    at = end + 1 + size + 1
  }
  return found
}

export function renamesBetween(repo, from, to) {
  const parts = git(repo, ['diff', '-M', '--diff-filter=R', '--name-status', '-z', from, to]).split('\0'), renames = new Map()
  for (let i = 0; i + 2 < parts.length; i += 3) renames.set(parts[i + 1], parts[i + 2])
  return renames
}
