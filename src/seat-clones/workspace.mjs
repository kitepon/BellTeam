// Isolated clone workspace: creation, on-demand worktrees, full-directory capture and cleanup (seat-clones README §4, §6).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { writeAtomic } from '../json-file.mjs'

const exec = promisify(execFile)
export const META = '.bellteam-clone'
// A path on a terminal in its own form, built by a process on another OS.
export const terminalJoin = (base, ...parts) => [base.replace(/[\\/]+$/u, ''), ...parts].join(/^(?:[a-z]:|\\\\)/iu.test(base) ? '\\' : '/')
const CACHES = ['node_modules', '.venv', '__pycache__', '.cache']
const EXCLUDES = CACHES.map(name => `:(exclude,glob)**/${name}/**`)
// The seat's rule hooks, which the runtime itself writes into the clone folder (terminals/docs-sync.mjs writeHarnessHooksFile): not work.
const HOOK_FILES = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.grok/hooks/bellteam-ratchet.json', '.agents/hooks.json']
// A repository folder name as one valid git ref part (git check-ref-format): it names the branch, the worktree folder and the kept refs.
const refName = text => text.replace(/[\x00-\x20\x7f~^:?*[\\]|@\{/gu, '-').replace(/\.{2,}/gu, '.').replace(/^\.+|\.+$/gu, '').replace(/\.lock$/u, '-lock') || 'repo'

export const git = async (cwd, ...args) => (await exec('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout
const lines = text => text.split('\n').filter(Boolean)
const nul = text => text.split('\0').filter(Boolean)
const cached = path => path.split('/').some(part => CACHES.includes(part))

// <project>/work/clone-out/<cloneId>: where <cloneDir>/out really is, so a cited path is valid at todo done and outlives the fold.
export const outDir = cloneDir => join(dirname(dirname(cloneDir)), 'clone-out', basename(cloneDir))
const dropEmptyOut = cloneDir => rmdir(outDir(cloneDir)).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error })

export async function createWorkspace(cloneDir, taskText) {
  await mkdir(join(cloneDir, META), { recursive: true })
  await mkdir(outDir(cloneDir), { recursive: true })
  // A Windows junction resolves a relative target against the process folder, not the link's.
  const target = process.platform === 'win32' ? outDir(cloneDir) : relative(cloneDir, outDir(cloneDir))
  await symlink(target, join(cloneDir, 'out'), 'junction').catch(error => { if (error.code !== 'EEXIST') throw error })
  await writeFile(join(cloneDir, META, 'CLONE_TASK.md'), taskText)
}

// One operation by name, for the seat command (workspace-cli.mjs) and the program sent to a terminal.
export async function runOperation(op, cloneDir, input = {}) {
  const run = {
    createWorkspace: async () => {
      await createWorkspace(cloneDir, input.taskText)
      // A terminal has no bellteam-clone-worktree installed: the clone folder carries its own copy (never captured).
      for (const [name, source] of Object.entries(input.bin ?? {})) {
        const path = join(cloneDir, META, 'bin', name)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, source)
      }
    },
    capture: () => capture(cloneDir),
    integrate: () => integrate(cloneDir, input.options),
    cleanup: () => cleanup(cloneDir, input.options),
    captureReadOnly: () => captureReadOnly(cloneDir),
    recycle: () => recycle(cloneDir, input.options),
    remove: () => remove(cloneDir),
    reclaim: () => reclaim(cloneDir),
  }[op]
  if (!run) throw new Error('CLONE_WORKSPACE_OPERATION_INVALID')
  // A failure is an answer, not an exit: the seat process runner drops stderr, and the reason must reach the Body log.
  try { return { ok: true, value: await run() ?? null } }
  catch (error) {
    return { ok: false, code: typeof error.code === 'string' ? error.code : 'CLONE_WORKSPACE_FAILED', message: String(error.stderr || error.message).slice(0, 2000) }
  }
}

// Only for a clone folder whose launch certainly never started.
export async function remove(cloneDir) {
  await rm(cloneDir, { recursive: true, force: true })
  await dropEmptyOut(cloneDir)
}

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
  // The main repository, not `repo`: a linked worktree may be removed while the clone lives.
  const mainRepo = (await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim()
  // A reused clone must never take the name of a branch it left unmerged, or of a commit pinned for it.
  const refs = lines(await git(mainRepo, 'for-each-ref', '--format=%(refname)', `refs/heads/clone/${basename(cloneDir)}-*`, `refs/clone-kept/${basename(cloneDir)}`))
  const onDisk = await orAbsent(readdir(join(cloneDir, 'repos')), [])
  const taken = name => onDisk.includes(name) || records.some(record => basename(record.worktreePath) === name) || refs.includes(`refs/heads/clone/${basename(cloneDir)}-${name}`)
    || refs.some(ref => ref.startsWith(`refs/clone-kept/${basename(cloneDir)}/${name}-`) && /^\d+$/u.test(ref.slice(ref.lastIndexOf('/') + name.length + 2)))
  const base = refName(basename(repo))
  let name = base
  for (let n = 2; taken(name); n++) name = `${base}-${n}`
  const worktreePath = join(cloneDir, 'repos', name)
  const branch = `clone/${basename(cloneDir)}-${name}`
  // The branch checked out where the clone pointed is what its work is merged into (absent when detached).
  const target = await branchOf((...args) => git(repo, ...args))
  const baseSha = (await git(repo, 'rev-parse', '--verify', `${baseRef ?? (target ? `refs/heads/${target}` : await defaultBase(repo))}^{commit}`)).trim()
  // Recorded before creation so that a crash in between never leaves an unknown worktree.
  const record = { repoPath: mainRepo, worktreePath, branch, baseSha, ...(target && { target }) }
  await writeAtomic(join(cloneDir, META, 'worktrees.json'), [...records, record])
  await git(repo, 'worktree', 'add', '-b', branch, worktreePath, baseSha)
  return record
}

const branchOf = run => run('symbolic-ref', '-q', '--short', 'HEAD').then(text => text.trim(), error => { if (error.code !== 1) throw error; return null })

// A captured commit no branch or remote-tracking ref reaches is pinned, so removing the worktree loses nothing.
async function pin(cloneDir, record) {
  let n = 0
  for (const sha of record.commits) {
    if ((await git(record.repoPath, 'for-each-ref', '--count=1', '--contains', sha, 'refs/heads', 'refs/remotes')).trim()) continue
    await git(record.repoPath, 'update-ref', `refs/clone-kept/${basename(cloneDir)}/${basename(record.worktreePath)}-${n++}`, sha)
  }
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
    if (dir === root && (entry.name === META || entry.name === 'out' && entry.isSymbolicLink())) continue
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

const SAFETY_EMAIL = 'seat-clones@bellteam.invalid'
const worktreeGit = (path, admin, options = []) => (...args) => git(path, `--git-dir=${admin}`, `--work-tree=${path}`, ...options, ...args)

async function captureWorktree(run, record, commitDirty) {
  let dirtyPreserved = false
  const dirty = await isDirty(run)
  // Ignored files stay outside the commit; the file walk lists them.
  if (dirty && commitDirty) {
    await run('add', '-A', '--', '.', ...EXCLUDES)
    if (lines(await run('diff', '--cached', '--name-only')).length) {
      await run('-c', 'user.name=seat-clones', '-c', `user.email=${SAFETY_EMAIL}`,
        'commit', '--no-verify', `--author=seat-clones <${SAFETY_EMAIL}>`, '-qm', 'safety commit before clone fold')
      dirtyPreserved = true
    }
  }
  // A safety commit made before a restart (the manifest not yet saved) is still one.
  dirtyPreserved ||= !!(await run('log', '--no-merges', '--format=%H', `--author=${SAFETY_EMAIL}`, `${record.baseSha}..HEAD`)).trim()
  return {
    ...record,
    ...(dirty && !commitDirty && { dirty: true }),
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

// commitDirty:false reads only: a live seat may still be writing, so nothing is staged or committed (README §6.1).
export async function capture(cloneDir, { commitDirty = true } = {}) {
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
    const run = worktreeGit(path, admin, commitDirty ? [] : ['--no-optional-locks'])
    const captured = { ...await captureWorktree(run, record, commitDirty), inspected: true, on: await branchOf(run) }
    // A read-only capture writes no ref either; recycle pins just before it removes.
    if (commitDirty) await pin(cloneDir, captured)
    worktrees.push(captured)
    // Compared with the walk below, which starts at the real path of the clone folder.
    const home = await realpath(path)
    if (await pointsTo(path, admin)) pointed.add(home)
    const changed = new Set(nul(await run('diff', '--name-only', '-z', 'HEAD')))
    for (const file of nul(await run('ls-files', '-z'))) {
      if (!changed.has(file)) tracked.add(join(home, file))
    }
  }
  const files = [], repositories = []
  const root = await realpath(cloneDir)
  // A manifest of a Windows terminal is judged in the Linux child: it always says '/'.
  const inside = path => relative(root, path).split(sep).join('/')
  await walk(root, async (path, entry, isGit) => {
    // gemini-web keeps its own session record at the clone folder's root; it is not work.
    if (inside(path).split('/')[0] === '.gemini-web') return
    if (isGit) {
      if (!pointed.has(dirname(path))) repositories.push(inside(dirname(path)))
      return
    }
    if (tracked.has(path)) return
    const relativePath = inside(path)
    if (entry.isFile() && HOOK_FILES.includes(relativePath)) return
    if (entry.isSymbolicLink()) files.push({ relativePath, link: await readlink(path) })
    else if (entry.isFile()) files.push({ relativePath, bytes: (await lstat(path)).size, sha256: await sha256(path) })
  })
  const outFiles = await orAbsent(readdir(join(dirname(dirname(root)), 'clone-out', basename(cloneDir))), [])
  return { worktrees, repositories, files, skipped, ...(outFiles.length && { outFiles }) }
}

export const captureReadOnly = cloneDir => capture(cloneDir, { commitDirty: false })

export const hasArtifacts = manifest => manifest.files.length > 0 || manifest.repositories.length > 0 || manifest.skipped?.length > 0
  || manifest.worktrees.some(record => record.commits.length > 0 || record.dirtyPreserved)

// The one retain rule (README §6 Step 3): loose files outside inspected worktrees, unrecorded repositories, skipped records.
export function retained(manifest) {
  return keepsFolder(manifest) || looseFiles(manifest).length > 0
}

export function looseFiles(manifest) {
  const inspected = manifest.worktrees.filter(record => record.inspected)
  return manifest.files.filter(file => !inspected.some(record => file.relativePath.startsWith(`repos/${record.worktreePath.split(/[\\/]/u).filter(Boolean).at(-1)}/`)))
}

// Content whose commits cannot be proven safe: reclaim leaves the whole folder.
export const keepsFolder = manifest => manifest.repositories.length > 0 || manifest.skipped?.length > 0

const sameContent = async (a, b) => {
  const [x, y] = await Promise.all([lstat(a), lstat(b)])
  if (x.isSymbolicLink() && y.isSymbolicLink()) return await readlink(a) === await readlink(b)
  return x.isFile() && y.isFile() && await sha256(a) === await sha256(b)
}

// Removes a clone folder without losing anything (README §12.3): loose files move to clone-out/<cloneId>/left.
export async function reclaim(cloneDir) {
  // Named protection: wrong target. Only a folder named like a clone and carrying its metadata is ever reclaimed.
  if (!/^[0-9a-f]{12}$/u.test(basename(cloneDir))) throw Object.assign(new Error(`not a clone folder: ${cloneDir}`), { code: 'CLONE_WORKSPACE_INVALID' })
  if (await orAbsent(lstat(cloneDir), null) === null) return { removed: true }
  if (await orAbsent(lstat(join(cloneDir, META)), null) === null) return { removed: false, reason: 'the folder has no clone metadata' }
  const manifest = await capture(cloneDir)
  if (keepsFolder(manifest)) return { removed: false, reason: 'it holds unrecorded repositories or unreadable worktrees' }
  const left = join(await realpath(dirname(dirname(cloneDir))), 'clone-out', basename(cloneDir), 'left')
  for (const { relativePath } of looseFiles(manifest)) {
    const from = join(cloneDir, relativePath), to = join(left, relativePath)
    await mkdir(dirname(to), { recursive: true })
    // The clone could write clone-out: a link there must not send the file elsewhere.
    if (await realpath(dirname(to)) !== dirname(to)) return { removed: false, reason: `${to} goes through a link` }
    if (await orAbsent(lstat(to), null) === null) await rename(from, to)
    else if (await sameContent(from, to)) await rm(from)
    else return { removed: false, reason: `${to} already exists with other content` }
  }
  await cleanup(cloneDir)
  return { removed: true }
}

const isAncestor = (repo, a, b) => git(repo, 'merge-base', '--is-ancestor', a, b).then(() => true, error => { if (error.code !== 1) throw error; return false })
const resolveRef = (repo, ref) => git(repo, 'rev-parse', '-q', '--verify', `${ref}^{commit}`).then(text => text.trim(), error => { if (error.code !== 1) throw error; return null })
const IDENTITY = ['-c', 'user.name=seat-clones', '-c', 'user.email=seat-clones@bellteam.invalid']

// A rebase or bisect lists its worktree as detached while it still owns the branch.
async function inOperation(repoPath, target) {
  const admins = [repoPath, ...(await orAbsent(readdir(join(repoPath, 'worktrees')), [])).map(name => join(repoPath, 'worktrees', name))]
  for (const admin of admins) {
    for (const file of ['rebase-merge/head-name', 'rebase-apply/head-name', 'BISECT_START']) {
      const name = (await orAbsent(readFile(join(admin, file), 'utf8'), '')).trim()
      if (name === target || name === `refs/heads/${target}`) return true
    }
  }
  return false
}

// Why a branch is left is said in the task note.
const left = reason => ({ outcome: 'left', reason })
const folded = path => process.platform === 'win32' ? path.toLowerCase() : path
const within = (path, dir) => folded(path + sep).startsWith(folded(dir + sep))

// Named protection: wrong target. Another member's project (a sibling in the bots folder) is never written; any other repository may be.
async function inOthersProject(cloneDir, path) {
  const project = await realpath(dirname(dirname(dirname(cloneDir))))
  return basename(dirname(project)) === 'bots' && within(path, dirname(project)) && !within(path, project)
}

async function mergeOne(cloneDir, record) {
  const { repoPath, branch, baseSha, target } = record
  if (!record.inspected) return left('its worktree could not be inspected')
  if (record.dirtyPreserved) return left('uncommitted work was saved in a safety commit')
  if (record.on !== branch) return left('the worktree is not on the clone branch')
  if (typeof target !== 'string') return left('the source was on no branch, so there is nothing to merge into')
  if (!String(branch).startsWith(`clone/${basename(cloneDir)}-`)) return left("the record names a branch that is not this clone's")
  const repo = await orAbsent(realpath(repoPath), null)
  if (!repo) return left('the repository is gone')
  if (await inOthersProject(cloneDir, repo)) return left("the repository is in another member's project")
  // main goes through a pull request.
  if ([(await defaultBase(repo)).replace(/^origin\//u, ''), 'main', 'master'].includes(target)) return left(`${target} is a default branch, which takes a pull request`)
  const tip = await resolveRef(repo, `refs/heads/${target}`)
  const head = await resolveRef(repo, `refs/heads/${branch}`)
  if (!tip || !head) return left(`${tip ? branch : target} no longer exists`)
  if (await isAncestor(repo, head, tip)) return { outcome: 'merged' }
  if (!await isAncestor(repo, baseSha, tip)) return left(`${target} no longer contains the commit the work started from`)
  if (await inOperation(repo, target)) return { outcome: 'refused' }
  // Judged without touching any tree: a conflicting merge is never started.
  let tree
  try { tree = (await git(repo, 'merge-tree', '--write-tree', tip, head)).split('\n')[0] }
  catch (error) { if (error.code !== 1) throw error; return { outcome: 'conflict' } }
  const message = `Merge ${branch} into ${target} (seat clone)`
  const checkedOut = (await git(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0\0')
    .map(block => block.split('\0')).find(entry => entry.includes(`branch refs/heads/${target}`))
  if (checkedOut) {
    const path = checkedOut[0].slice('worktree '.length)
    const real = await orAbsent(realpath(path), null)
    if (real && await inOthersProject(cloneDir, real)) return left(`${target} is checked out in another member's project`)
    // git itself refuses to overwrite uncommitted files or to merge during another merge; that changes nothing.
    try { await git(path, ...IDENTITY, 'merge', '--no-ff', '--no-verify', '-m', message, head) }
    catch { return { outcome: 'refused' } }
  } else {
    const commit = (await git(repo, ...IDENTITY, 'commit-tree', tree, '-p', tip, '-p', head, '-m', message)).trim()
    await git(repo, 'update-ref', `refs/heads/${target}`, commit, tip)
  }
  return { outcome: 'merged' }
}

// Idempotent. merge:false when the clone-level conditions of §6 Step 2 fail; every branch is then left where it is.
export async function integrate(cloneDir, { manifest = null, merge = false } = {}) {
  if (await orAbsent(lstat(cloneDir), null) === null) return { gone: true, worktrees: [], retained: false }
  if (!manifest) return null
  const worktrees = []
  for (const record of manifest.worktrees) {
    const { worktreePath, branch, target, head, on } = record
    const result = !record.commits.length && !record.dirtyPreserved ? { outcome: 'unchanged' } : merge ? await mergeOne(cloneDir, record) : { outcome: 'left' }
    worktrees.push({ worktreePath, branch, target, head, on, ...result })
  }
  return { worktrees, retained: retained(manifest) }
}

// The folder of one recorded worktree, then its branch if merged. Only this clone's clone/<cloneId>-* branches are ever deleted.
async function dropWorktree(cloneDir, { repoPath, worktreePath, branch, target }) {
  // Folder first, so prune sees the worktree as gone whatever happened to its .git.
  await rm(worktreePath, { recursive: true, force: true })
  // A git failure leaves at most an admin entry or a branch and never keeps the folder.
  try {
    if (typeof repoPath !== 'string' || await orAbsent(lstat(repoPath), null) === null) return
    await git(repoPath, 'worktree', 'prune')
    if (!String(branch).startsWith(`clone/${basename(cloneDir)}-`) || !(await git(repoPath, 'branch', '--list', branch)).trim()) return
    try { await git(repoPath, 'branch', '-d', branch) }
    catch (error) {
      // -d judges against the repository's HEAD; the work was merged into target, often checked out elsewhere.
      const head = await resolveRef(repoPath, `refs/heads/${branch}`)
      if (!/not fully merged/u.test(error.stderr) || !target || !await resolveRef(repoPath, `refs/heads/${target}`)
        || !await isAncestor(repoPath, head, `refs/heads/${target}`)) throw error
      await git(repoPath, 'update-ref', '-d', `refs/heads/${branch}`, head)
    }
  } catch (error) {
    // An unmerged branch surviving is the intended result of -d.
    if (!/not fully merged/u.test(error.stderr)) console.warn('seat-clones cleanup', worktreePath, error.message)
  }
}

export async function cleanup(cloneDir, { retain = false } = {}) {
  await dropEmptyOut(cloneDir)
  if (retain) return
  // An unreadable list or a repository that is gone leaves nothing for git to do; the folder still goes.
  const records = await readWorktrees(cloneDir).catch(() => [])
  for (const record of Array.isArray(records) ? records : []) {
    try {
      if (await isOwnWorktree(cloneDir, record?.worktreePath)) await dropWorktree(cloneDir, record)
    } catch (error) { console.warn('seat-clones cleanup', record?.worktreePath, error.message) }
  }
  await rm(cloneDir, { recursive: true, force: true })
}

// Removes the integrated worktrees of a clone that lives on (README §6.1). Every worktree is validated before any is removed.
export async function recycle(cloneDir, { manifest }) {
  const records = await readWorktrees(cloneDir)
  const checked = new Map()
  for (const record of records) {
    const path = record?.worktreePath
    const unsafe = () => Object.assign(new Error(`worktree changed since it was captured: ${path}`), { code: 'CLONE_RECYCLE_UNSAFE' })
    // A record the capture never saw (added since) is never removed.
    const captured = manifest.worktrees.find(item => item.worktreePath === path)
    if (!captured || !await isOwnWorktree(cloneDir, path)) throw unsafe()
    checked.set(path, captured)
    if (await orAbsent(lstat(path), null) === null) continue
    const admin = captured.inspected ? await adminDir(record.repoPath, path) : null
    if (!admin || !await pointsTo(path, admin)) throw unsafe()
    const run = worktreeGit(path, admin, ['--no-optional-locks'])
    if (await isDirty(run) || (await run('rev-parse', 'HEAD')).trim() !== captured.head) throw unsafe()
  }
  const list = join(cloneDir, META, 'worktrees.json')
  for (const [index, record] of records.entries()) {
    try {
      const { commits } = checked.get(record.worktreePath)
      if (commits.length) await pin(cloneDir, { ...record, commits })
      await dropWorktree(cloneDir, record)
    }
    catch (error) {
      // What is already gone leaves the list, so the fold that follows does not report it as lost.
      await writeAtomic(list, records.slice(index))
      throw error
    }
  }
  if (records.length) await writeAtomic(list, [])
}
