// Isolated clone workspace: creation, on-demand worktrees, full-directory capture and cleanup (seat-clones README §4, §6).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { writeAtomic } from '../json-file.mjs'

const exec = promisify(execFile)
export const META = '.bellteam-clone'
const CACHES = ['node_modules', '.venv', '__pycache__', '.cache']
const EXCLUDES = CACHES.map(name => `:(exclude,glob)**/${name}/**`)

export const git = async (cwd, ...args) => (await exec('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout
const lines = text => text.split('\n').filter(Boolean)
const nul = text => text.split('\0').filter(Boolean)
const cached = path => path.split('/').some(part => CACHES.includes(part))

export async function createWorkspace(cloneDir, taskText) {
  await mkdir(join(cloneDir, META), { recursive: true })
  await mkdir(join(cloneDir, 'out'), { recursive: true })
  await writeFile(join(cloneDir, META, 'CLONE_TASK.md'), taskText)
}

// Only for a clone folder whose launch certainly never started.
export const remove = cloneDir => rm(cloneDir, { recursive: true, force: true })

export async function readWorktrees(cloneDir) {
  try { return JSON.parse(await readFile(join(cloneDir, META, 'worktrees.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

// The clone folder is the nearest ancestor that holds the metadata directory.
export async function findCloneDir(from) {
  for (let dir = from; ; dir = dirname(dir)) {
    try { await lstat(join(dir, META)); return dir } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (dirname(dir) === dir) throw new Error('not inside a clone folder')
  }
}

async function defaultBase(repoPath) {
  try { return (await git(repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).trim() }
  catch { return 'origin/main' }
}

export async function addWorktree(cloneDir, repoPath, baseRef) {
  const repo = await realpath(repoPath)
  const records = await readWorktrees(cloneDir)
  let name = basename(repo)
  for (let n = 2; records.some(record => basename(record.worktreePath) === name); n++) name = `${basename(repo)}-${n}`
  const worktreePath = join(cloneDir, 'repos', name)
  const branch = `clone/${basename(cloneDir)}-${name}`
  const baseSha = (await git(repo, 'rev-parse', '--verify', `${baseRef ?? await defaultBase(repo)}^{commit}`)).trim()
  // The main repository, not `repo`: a linked worktree may be removed while the clone lives.
  const mainRepo = (await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim()
  // Recorded before creation so that a crash in between never leaves an unknown worktree.
  await writeAtomic(join(cloneDir, META, 'worktrees.json'), [...records, { repoPath: mainRepo, worktreePath, branch, baseSha }])
  await git(repo, 'worktree', 'add', '-b', branch, worktreePath, baseSha)
  return { repoPath: mainRepo, worktreePath, branch, baseSha }
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function walk(root, visit, dir = root) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.name === '.git') { await visit(path, entry, true); continue }
    if (dir === root && entry.name === META) continue
    if (CACHES.includes(entry.name)) continue
    if (entry.isDirectory()) await walk(root, visit, path)
    else await visit(path, entry, false)
  }
}

async function newCommits(worktreePath, baseSha) {
  const found = []
  for (const sha of new Set(lines(await git(worktreePath, 'reflog', 'show', '--format=%H', 'HEAD')))) {
    try { await git(worktreePath, 'merge-base', '--is-ancestor', sha, baseSha) }
    catch (error) { if (error.code !== 1) throw error; found.push(sha) }
  }
  return found
}

const isDirty = async worktreePath => nul(await git(worktreePath, 'status', '--porcelain', '--ignored', '-z'))
  .some(entry => entry.startsWith('!! ') ? false : !cached(entry.slice(3)))

async function captureWorktree(record) {
  const { worktreePath, baseSha } = record
  let dirtyPreserved = false
  // Ignored files stay outside the commit; the file walk lists them.
  if (await isDirty(worktreePath)) {
    await git(worktreePath, 'add', '-A', '--', '.', ...EXCLUDES)
    if (lines(await git(worktreePath, 'diff', '--cached', '--name-only')).length) {
      await git(worktreePath, '-c', 'user.name=seat-clones', '-c', 'user.email=seat-clones@bellteam.invalid',
        'commit', '--no-verify', '-qm', 'safety commit before clone fold')
      dirtyPreserved = true
    }
  }
  return {
    ...record,
    head: (await git(worktreePath, 'rev-parse', 'HEAD')).trim(),
    commits: await newCommits(worktreePath, baseSha),
    dirtyPreserved,
    stashes: lines(await git(worktreePath, 'stash', 'list')),
  }
}

const orAbsent = (promise, absent) => promise.catch(error => { if (error.code === 'ENOENT') return absent; throw error })

// The clone seat can edit worktrees.json: git only ever touches a direct child of <cloneDir>/repos, symlinks resolved.
async function isOwnWorktree(cloneDir, path) {
  if (typeof path !== 'string' || resolve(path) !== path) return false
  const real = await orAbsent(realpath(path), null)
  // Nothing there: only the recorded name is left to judge.
  if (real === null) return [cloneDir, await realpath(cloneDir)].some(root => dirname(path) === join(root, 'repos'))
  return dirname(real) === join(await realpath(cloneDir), 'repos')
}

export async function capture(cloneDir) {
  const worktrees = [], skipped = []
  const tracked = new Set()
  for (const record of await readWorktrees(cloneDir)) {
    if (!await isOwnWorktree(cloneDir, record?.worktreePath)) { skipped.push(String(record?.worktreePath)); continue }
    try { await lstat(record.worktreePath) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    worktrees.push(await captureWorktree(record))
    const changed = new Set(nul(await git(record.worktreePath, 'diff', '--name-only', '-z', 'HEAD')))
    for (const path of nul(await git(record.worktreePath, 'ls-files', '-z'))) {
      if (!changed.has(path)) tracked.add(join(record.worktreePath, path))
    }
  }
  const files = [], repositories = []
  await walk(cloneDir, async (path, entry, isGit) => {
    if (isGit) {
      if (!worktrees.some(record => record.worktreePath === dirname(path))) repositories.push(relative(cloneDir, dirname(path)))
      return
    }
    if (tracked.has(path)) return
    const relativePath = relative(cloneDir, path)
    if (entry.isSymbolicLink()) files.push({ relativePath, link: await readlink(path) })
    else if (entry.isFile()) files.push({ relativePath, bytes: (await lstat(path)).size, sha256: await sha256(path) })
  })
  return { worktrees, repositories, files, skipped }
}

export const hasArtifacts = manifest => manifest.files.length > 0 || manifest.repositories.length > 0
  || manifest.worktrees.some(record => record.commits.length > 0 || record.dirtyPreserved)

// Only this clone's clone/<cloneId>-* branches are ever deleted; unmerged ones only when main asked for it.
export async function cleanup(cloneDir, { deleteBranches = false } = {}) {
  const prefix = `clone/${basename(cloneDir)}-`
  // An unreadable list or a repository that is gone leaves nothing for git to do; the folder still goes.
  const records = await readWorktrees(cloneDir).catch(() => [])
  for (const record of Array.isArray(records) ? records : []) {
    const { repoPath, worktreePath, branch } = record ?? {}
    if (!await isOwnWorktree(cloneDir, worktreePath)) continue
    if (typeof repoPath !== 'string' || await orAbsent(lstat(repoPath), null) === null) continue
    try { await git(repoPath, 'worktree', 'remove', '--force', worktreePath) }
    catch (error) {
      try { await lstat(worktreePath); throw error }
      catch (inner) { if (inner.code !== 'ENOENT') throw inner }
      await git(repoPath, 'worktree', 'prune')
    }
    if (!String(branch).startsWith(prefix) || !(await git(repoPath, 'branch', '--list', branch)).trim()) continue
    try { await git(repoPath, 'branch', deleteBranches ? '-D' : '-d', branch) }
    catch (error) { if (!/not fully merged/u.test(error.stderr)) throw error }
  }
  await rm(cloneDir, { recursive: true, force: true })
}
