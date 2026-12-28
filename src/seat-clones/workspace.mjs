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

const orAbsent = (promise, absent) => promise.catch(error => { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return absent; throw error })

// The worktree's admin folder, found from the repository's side: the clone's own .git may be gone or replaced.
async function adminDir(repoPath, worktreePath) {
  if (typeof repoPath !== 'string') return null
  const home = await orAbsent(realpath(worktreePath), null)
  if (home === null) return null
  const root = join(repoPath, 'worktrees')
  for (const name of await orAbsent(readdir(root), [])) {
    const admin = join(root, name)
    const pointer = await orAbsent(readFile(join(admin, 'gitdir'), 'utf8'), null)
    if (pointer === null) continue
    const target = resolve(admin, pointer.trim())
    if (basename(target) === '.git' && await orAbsent(realpath(dirname(target)), null) === home) return admin
  }
  return null
}

async function pointsTo(worktreePath, admin) {
  const path = join(worktreePath, '.git')
  if (!(await orAbsent(lstat(path), null))?.isFile()) return false
  const target = /^gitdir: (.+)/u.exec(await readFile(path, 'utf8'))?.[1].trim()
  return target !== undefined && await orAbsent(realpath(resolve(worktreePath, target)), null) === await realpath(admin)
}

async function newCommits(run, baseSha) {
  const found = []
  for (const sha of new Set(lines(await run('reflog', 'show', '--format=%H', 'HEAD')))) {
    try { await run('merge-base', '--is-ancestor', sha, baseSha) }
    catch (error) { if (error.code !== 1) throw error; found.push(sha) }
  }
  return found
}

const isDirty = async run => nul(await run('status', '--porcelain', '--ignored', '-z'))
  .some(entry => entry.startsWith('!! ') ? false : !cached(entry.slice(3)))

async function captureWorktree(run, record) {
  let dirtyPreserved = false
  // Ignored files stay outside the commit; the file walk lists them.
  if (await isDirty(run)) {
    await run('add', '-A', '--', '.', ...EXCLUDES)
    if (lines(await run('diff', '--cached', '--name-only')).length) {
      await run('-c', 'user.name=seat-clones', '-c', 'user.email=seat-clones@bellteam.invalid',
        'commit', '--no-verify', '-qm', 'safety commit before clone fold')
      dirtyPreserved = true
    }
  }
  return {
    ...record,
    head: (await run('rev-parse', 'HEAD')).trim(),
    commits: await newCommits(run, record.baseSha),
    dirtyPreserved,
    stashes: lines(await run('stash', 'list')),
  }
}

// Without the worktree, its branch in the repository still holds the commits. Null when that cannot be read either.
async function captureBranch(record) {
  const { repoPath, branch, baseSha } = record
  try {
    const head = (await git(repoPath, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)).trim()
    const commits = lines(await git(repoPath, 'rev-list', '--end-of-options', `${baseSha}..${head}`))
    return { ...record, head, commits, dirtyPreserved: false, stashes: [] }
  } catch { return null }
}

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
  const tracked = new Set(), pointed = new Set()
  for (const record of await readWorktrees(cloneDir)) {
    const path = record?.worktreePath
    if (!await isOwnWorktree(cloneDir, path)) { skipped.push(String(path)); continue }
    const admin = (await orAbsent(lstat(path), null))?.isDirectory() ? await adminDir(record.repoPath, path) : null
    if (!admin) {
      const fromBranch = await captureBranch(record)
      if (fromBranch) worktrees.push(fromBranch)
      else skipped.push(path)
      continue
    }
    const run = (...args) => git(path, `--git-dir=${admin}`, `--work-tree=${path}`, ...args)
    worktrees.push(await captureWorktree(run, record))
    if (await pointsTo(path, admin)) pointed.add(path)
    const changed = new Set(nul(await run('diff', '--name-only', '-z', 'HEAD')))
    for (const file of nul(await run('ls-files', '-z'))) {
      if (!changed.has(file)) tracked.add(join(path, file))
    }
  }
  const files = [], repositories = []
  await walk(cloneDir, async (path, entry, isGit) => {
    if (isGit) {
      if (!pointed.has(dirname(path))) repositories.push(relative(cloneDir, dirname(path)))
      return
    }
    if (tracked.has(path)) return
    const relativePath = relative(cloneDir, path)
    if (entry.isSymbolicLink()) files.push({ relativePath, link: await readlink(path) })
    else if (entry.isFile()) files.push({ relativePath, bytes: (await lstat(path)).size, sha256: await sha256(path) })
  })
  return { worktrees, repositories, files, skipped }
}

export const hasArtifacts = manifest => manifest.files.length > 0 || manifest.repositories.length > 0 || manifest.skipped?.length > 0
  || manifest.worktrees.some(record => record.commits.length > 0 || record.dirtyPreserved)

// Only this clone's clone/<cloneId>-* branches are ever deleted; unmerged ones only when main asked for it.
export async function cleanup(cloneDir, { deleteBranches = false } = {}) {
  const prefix = `clone/${basename(cloneDir)}-`
  // An unreadable list or a repository that is gone leaves nothing for git to do; the folder still goes.
  const records = await readWorktrees(cloneDir).catch(() => [])
  for (const record of Array.isArray(records) ? records : []) {
    const { repoPath, worktreePath, branch } = record ?? {}
    // Main has acknowledged: a git failure leaves at most an admin entry or a branch and never keeps the folder.
    try {
      if (!await isOwnWorktree(cloneDir, worktreePath)) continue
      // Folder first, so prune sees the worktree as gone whatever happened to its .git.
      await rm(worktreePath, { recursive: true, force: true })
      if (typeof repoPath !== 'string' || await orAbsent(lstat(repoPath), null) === null) continue
      await git(repoPath, 'worktree', 'prune')
      if (!String(branch).startsWith(prefix) || !(await git(repoPath, 'branch', '--list', branch)).trim()) continue
      await git(repoPath, 'branch', deleteBranches ? '-D' : '-d', branch)
    } catch (error) {
      // An unmerged branch surviving is the intended result of -d.
      if (!/not fully merged/u.test(error.stderr)) console.warn('seat-clones cleanup', worktreePath, error.message)
    }
  }
  await rm(cloneDir, { recursive: true, force: true })
}
