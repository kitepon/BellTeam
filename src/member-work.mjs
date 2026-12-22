// Read-only peer work/ reader (docs/architecture/modules/members/work-reader.md): <bot.project>/work/** only.
// `bot` is a registry record resolved by the caller (requireBot), never built from tool input.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { MAX_IMAGE_BYTES } from './message-assets.mjs'
import { hasPrivateKey, isSecretPath } from './member-secrets.mjs'
import { describeText, readBatch, refusal } from './member-read.mjs'

// The Owner-ruled one memory ceiling for a file read (same 100 MiB as MAX_IMAGE_BYTES); no smaller unnamed character cap.
export const WORK_READ_MAX_BYTES = MAX_IMAGE_BYTES
const LIST_MAX = 2000
const GIT_TIMEOUT_MS = 15000

const refuse = (code, detail, status = 400) => Object.assign(new Error(detail ? code + ': ' + detail : code), { code, status })
const workRefusal = refusal('WORK')
export const isWorkSecret = (segments, options) => isSecretPath(segments, options) || (segments.length > 1 && segments.at(-2) === '.git' && segments.at(-1) === 'config')

export function workSegments(path, { allowEmpty = false, file = false } = {}) {
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || path.includes('\\')) throw refuse('WORK_PATH_INVALID')
  const trimmed = path.startsWith('work/') ? path.slice(5) : path === 'work' ? '' : path
  if (trimmed === '' && allowEmpty) return []
  const segments = trimmed.split('/')
  if (segments.some(part => !part || part === '.' || part === '..')) throw refuse('WORK_PATH_INVALID')
  if (isWorkSecret(segments, { file })) throw refuse('WORK_SECRET_REFUSED')
  return segments
}

// work/ of the bot on this host; a remote terminal's work/ lives on its own machine.
async function workRoot(bot) {
  const root = join(bot.project, 'work')
  try {
    const info = await lstat(root)
    if (info.isSymbolicLink() || !info.isDirectory()) throw refuse('WORK_PATH_INVALID')
  } catch (error) {
    if (error.code === 'ENOENT') throw refuse(bot.terminalId ? 'WORK_ON_REMOTE_TERMINAL' : 'WORK_NOT_FOUND', bot.terminalId ? 'terminal ' + bot.terminalId : undefined, bot.terminalId ? 403 : 404)
    throw error
  }
  return root
}

// Every component under work/ is lstat-checked: a symlink or non-directory is refused.
async function directory(root, segments) {
  let walk = root
  for (const part of segments) {
    walk = join(walk, part)
    const info = await lstat(walk)
    if (info.isSymbolicLink() || !info.isDirectory()) throw refuse('WORK_PATH_INVALID')
  }
  return walk
}

async function inside(root, path) {
  const [real, base] = await Promise.all([realpath(path), realpath(root)])
  if (real !== base && !real.startsWith(base + sep)) throw refuse('WORK_PATH_INVALID')
  return real
}

async function openRegular(root, segments) {
  if (!segments.length) throw refuse('WORK_PATH_INVALID')
  const full = join(await directory(root, segments.slice(0, -1)), segments.at(-1))
  let fd
  try { fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { throw error.code === 'ELOOP' ? refuse('WORK_PATH_INVALID') : error.code === 'EACCES' ? refuse('WORK_PERMISSION_DENIED', segments.join('/'), 403) : error }
  try {
    const info = await fd.stat()
    if (!info.isFile()) throw refuse('WORK_PATH_INVALID')
    await inside(root, full)
    return { fd, info }
  } catch (error) { await fd.close(); throw error }
}

export async function listMemberWork(bot, path = '') {
  const root = await workRoot(bot)
  const base = workSegments(path, { allowEmpty: true })
  const entries = []
  let truncated = false
  for (const entry of (await readdir(await directory(root, base), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (isWorkSecret([...base, entry.name], { file: entry.isFile() }) || entry.isSymbolicLink()) continue
    if (entries.length >= LIST_MAX) { truncated = true; break }
    const info = await lstat(join(root, ...base, entry.name))
    entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other', size: info.size, modifiedAt: info.mtime.toISOString() })
  }
  return { terminalId: bot.terminalId || null, path: base.join('/'), entries, truncated }
}

// The checked bytes of one file under work/.
async function readChecked(root, segments, budget) {
  const { fd, info } = await openRegular(root, segments)
  try {
    if (info.size > budget) throw refuse('WORK_TOO_LARGE', info.size + ' bytes is over the ' + budget + ' byte limit', 413)
    const data = await fd.readFile()
    if (data.includes(0)) throw refuse('WORK_NOT_TEXT')
    if (hasPrivateKey(data.toString('utf8'))) throw refuse('WORK_SECRET_REFUSED')
    return { data, info }
  } finally { await fd.close() }
}

export async function readMemberWork(bot, args) {
  const root = await workRoot(bot)
  const terminalId = bot.terminalId || null
  const { single, files } = await readBatch(args, workRefusal, async (path, range, budget) => {
    const segments = workSegments(path, { file: true })
    const { data, info } = await readChecked(root, segments, budget).catch(error => { throw error.code === 'ENOENT' ? refuse('WORK_NOT_FOUND', segments.join('/'), 404) : error })
    return { path: segments.join('/'), size: info.size, modifiedAt: info.mtime.toISOString(), ...describeText(data, range, workRefusal) }
  })
  return single ? { terminalId, ...single } : { terminalId, files }
}

export const GREP_TIMEOUT_MS = 15000
export const GREP_LINE_MAX = 4096

// rg (linear-time regex, never follows symlinks) finds; every matching file then passes the same checks as a read before anything is returned.
export async function grepMemberWork(bot, { path = '', query, regex = false, glob, context = 0, max_results = 200 } = {}, { timeoutMs = GREP_TIMEOUT_MS } = {}) {
  if (typeof query !== 'string' || !query.length || query.length > 1000 || query.includes('\0')) throw refuse('WORK_ARGS_INVALID', 'query 1..1000 characters')
  if (glob !== undefined && (typeof glob !== 'string' || !glob.length || glob.length > 200 || glob.includes('\0'))) throw refuse('WORK_ARGS_INVALID', 'glob 1..200 characters')
  if (!Number.isInteger(context) || context < 0 || context > 20) throw refuse('WORK_ARGS_INVALID', 'context 0..20')
  if (!Number.isInteger(max_results) || max_results < 1 || max_results > 500) throw refuse('WORK_ARGS_INVALID', 'max_results 1..500')
  const root = await workRoot(bot)
  const segments = workSegments(path, { allowEmpty: true, file: true })
  const target = join(root, ...segments)
  if (segments.length) await directory(root, segments.slice(0, -1))
  const info = await lstat(target).catch(error => { throw error.code === 'ENOENT' ? refuse('WORK_NOT_FOUND', segments.join('/'), 404) : error })
  if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) throw refuse('WORK_PATH_INVALID')
  if (info.isDirectory() && isWorkSecret(segments)) throw refuse('WORK_SECRET_REFUSED')
  const base = info.isFile() ? segments.slice(0, -1) : segments
  const args = ['--json', '--no-config', '--no-ignore', '--hidden', '--no-messages', '--max-count', String(max_results + 1), '--context', String(context),
    ...(regex ? [] : ['--fixed-strings']), ...(glob === undefined ? [] : ['--glob', glob]),
    // Later globs win, so the fixed excludes cannot be re-included by the caller's glob.
    '--glob', '!.git', '--glob', '!node_modules', '--glob', '!target', '--regexp', query, '--', info.isFile() ? segments.at(-1) : '.']
  const child = spawn('rg', args, { cwd: join(root, ...base), env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = '', timedOut = false
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(0, 2000) })
  const closed = new Promise((done, fail) => { child.on('error', fail); child.on('close', done) })
  closed.catch(() => {})
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
  const matches = []
  let truncated = false, refused = 0, lines = new Map(), hits = []
  const cut = line => line.length > GREP_LINE_MAX ? line.slice(0, GREP_LINE_MAX) : line
  try {
    for await (const raw of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      let event
      try { event = JSON.parse(raw) } catch { continue } // a line cut off by the kill
      const { type, data } = event
      if (type === 'begin') { lines = new Map(); hits = [] }
      if ((type === 'match' || type === 'context') && data.lines.text !== undefined) {
        lines.set(data.line_number, data.lines.text.replace(/\r?\n$/u, ''))
        if (type === 'match') hits.push(data.line_number)
      }
      if (type !== 'end' || !hits.length || data.binary_offset !== null || data.path.text === undefined) continue
      const file = [...base, ...data.path.text.replace(/^\.\//u, '').split('/')]
      try {
        if (isWorkSecret(file, { file: true })) throw refuse('WORK_SECRET_REFUSED')
        await readChecked(root, file, WORK_READ_MAX_BYTES)
      } catch { refused++; continue }
      for (const number of hits) {
        if (matches.length >= max_results) { truncated = true; break }
        const around = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => lines.get(from + i)).filter(line => line !== undefined).map(cut)
        const line = lines.get(number)
        matches.push({ path: file.join('/'), line: number, text: cut(line), ...(context ? { before: around(number - context, number - 1), after: around(number + 1, number + context) } : {}), ...(line.length > GREP_LINE_MAX ? { lineTruncated: true } : {}) })
      }
      if (truncated) break
    }
    if (!truncated) {
      const code = await closed
      if (timedOut) throw refuse('WORK_GREP_TIMEOUT', timeoutMs + ' ms', 504)
      // Exit 1 is no match; exit 2 also covers unreadable files, so only a bad pattern or glob is the caller's error.
      if (code === 2 && /regex|glob/iu.test(stderr)) throw refuse('WORK_ARGS_INVALID', stderr.trim().slice(0, 500))
    }
  } finally { clearTimeout(timer); child.kill('SIGKILL') }
  return { terminalId: bot.terminalId || null, path: segments.join('/'), matches, truncated, refused }
}

const checkRef = ref => {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/@~^{}+-]{0,255}$/u.test(ref)) throw refuse('WORK_ARGS_INVALID', 'baseRef')
  return ref
}

function git(cwd, repoReal, args) {
  const env = { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const flags = ['--no-optional-locks', '-c', 'safe.directory=' + repoReal, '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false']
  return new Promise((resolveRun, reject) => {
    const child = execFile('git', [...flags, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: WORK_READ_MAX_BYTES, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) return resolveRun(stdout)
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(refuse('WORK_DIFF_TOO_LARGE', undefined, 413))
      if (error.killed) return reject(refuse('WORK_DIFF_TIMEOUT', GIT_TIMEOUT_MS + ' ms', 504))
      if (/permission denied/iu.test(stderr)) return reject(refuse('WORK_PERMISSION_DENIED', undefined, 403))
      reject(refuse('WORK_GIT_FAILED', String(stderr).trim().slice(0, 500)))
    })
    child.stdin.end()
  })
}

// The repo's .git must be a real directory or a "gitdir:" file that stays inside work/.
async function repoGitDir(root, repoSegments) {
  const repo = join(root, ...repoSegments)
  const info = await lstat(join(repo, '.git')).catch(() => null)
  if (!info || info.isSymbolicLink()) throw refuse('WORK_NOT_A_REPO')
  if (info.isFile()) {
    const target = /^gitdir: (.+)$/mu.exec(await readFile(join(repo, '.git'), 'utf8'))?.[1]?.trim()
    if (!target) throw refuse('WORK_NOT_A_REPO')
    await inside(root, resolve(repo, target))
  } else if (!info.isDirectory()) throw refuse('WORK_NOT_A_REPO')
  return repo
}

// Changed paths of the working tree against HEAD (status) or against baseRef (diff --name-only); untracked files are named but have no diff.
async function changedPaths(repo, repoReal, baseRef) {
  if (baseRef) return { tracked: (await git(repo, repoReal, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', baseRef, '--'])).split('\0').filter(Boolean), untracked: [] }
  const tracked = [], untracked = []
  for (const record of (await git(repo, repoReal, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames'])).split('\0').filter(Boolean)) {
    (record.startsWith('??') ? untracked : tracked).push(record.slice(3))
  }
  return { tracked, untracked }
}

export async function diffMemberWork(bot, { path, baseRef } = {}) {
  const root = await workRoot(bot)
  const repoSegments = workSegments(path)
  const ref = baseRef === undefined ? undefined : checkRef(baseRef)
  const repo = await repoGitDir(root, repoSegments)
  await directory(root, repoSegments)
  const repoReal = await inside(root, repo)
  const { tracked, untracked } = await changedPaths(repo, repoReal, ref)
  const kept = [], refused = [], fileHashes = []
  for (const name of tracked) {
    const segments = name.split('/')
    if (segments.some(part => !part || part === '.' || part === '..')) { refused.push({ path: name, reason: 'WORK_PATH_INVALID' }); continue }
    if (isWorkSecret(segments, { file: true })) { refused.push({ path: name, reason: 'WORK_SECRET_REFUSED' }); continue }
    try {
      let walk = repo
      for (const part of segments.slice(0, -1)) { walk = join(walk, part); const info = await lstat(walk).catch(() => null); if (!info) break; if (info.isSymbolicLink() || !info.isDirectory()) throw refuse('WORK_PATH_INVALID') }
      const info = await lstat(join(repo, name)).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)) // null = deleted file, git shows the removal from the index
      if (info?.isSymbolicLink()) throw refuse('WORK_PATH_INVALID')
      let hashed = { path: name, sha256: null, size: null }
      if (info?.isFile()) {
        const fd = await open(join(repo, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const { size } = await fd.stat()
          hashed = { path: name, sha256: null, size } // over the read ceiling the file is named without a hash
          if (size <= WORK_READ_MAX_BYTES) {
            const data = await fd.readFile()
            if (hasPrivateKey(data.toString('utf8'))) throw refuse('WORK_SECRET_REFUSED')
            hashed.sha256 = createHash('sha256').update(data).digest('hex')
          }
        } finally { await fd.close() }
      }
      kept.push(name)
      fileHashes.push(hashed)
    } catch (error) { refused.push({ path: name, reason: error.code === 'EACCES' ? 'WORK_PERMISSION_DENIED' : error.code?.startsWith('WORK_') ? error.code : 'WORK_PATH_INVALID' }) }
  }
  let diff = ''
  if (kept.length) {
    // git diff has no pathspec-from-file: paths go as arguments in chunks (ARG_MAX); per-file diffs concatenate unchanged.
    let out = ''
    for (let at = 0; at < kept.length; at += 200)
      out += await git(repo, repoReal, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', ref ?? 'HEAD', '--', ...kept.slice(at, at + 200).map(name => ':(literal)' + name)])
    const sections = out.split(/^(?=diff --git )/mu)
    diff = sections.filter(section => {
      if (!hasPrivateKey(section)) return true
      refused.push({ path: section.split('\n', 1)[0].replace(/^diff --git a\/.* b\//u, ''), reason: 'WORK_SECRET_REFUSED' })
      return false
    }).join('')
  }
  const dropped = new Set(refused.map(item => item.path))
  const rev = name => git(repo, repoReal, ['rev-parse', '--verify', name + '^{commit}']).then(out => out.trim(), () => null)
  const [branch, headSha, baseSha] = await Promise.all([
    git(repo, repoReal, ['symbolic-ref', '--short', '-q', 'HEAD']).then(out => out.trim(), () => null),
    rev('HEAD'),
    ref === undefined ? null : rev(ref),
  ])
  return {
    terminalId: bot.terminalId || null, repo: repoSegments.join('/'), baseRef: ref ?? 'HEAD', branch, headSha, baseSha,
    files: kept.filter(name => !dropped.has(name)), fileHashes: fileHashes.filter(item => !dropped.has(item.path)),
    untracked: untracked.filter(name => !isWorkSecret(name.split('/'), { file: true })), refused, diff,
  }
}
