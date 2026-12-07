import { createHash, randomUUID } from 'node:crypto'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)
export const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_CONFLICT_PREVIEW_BYTES = 512 * 1024
const PROTECTED_DELETE_PATHS = new Set(['/', '/home', '/home/bell', '/srv', '/srv/bellteam', '/srv/bellteam/bots', '/root', '/etc', '/var', '/usr'])

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico'])
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'bin', 'obj', '.build'])

const wsError = (code, status, message) => Object.assign(new Error(message ?? code), { code, status })

export function mimeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

export function computeEtag(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

function requireAbsPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || !isAbsolute(p)) {
    throw wsError('WORKSPACE_PATH_INVALID', 400, 'Absolute path is required')
  }
  return resolve(p)
}

function isBinaryBuffer(buf, ext) {
  if (IMAGE_EXTS.has(ext)) return true
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0) return true
  return false
}

async function listTree(dirPath, { depth = 1, showHidden = true } = {}) {
  const target = requireAbsPath(dirPath)
  const boundedDepth = Math.min(3, Math.max(1, Number(depth) || 1))

  async function walk(current, level) {
    let entries
    try { entries = await readdir(current, { withFileTypes: true }) }
    catch (err) {
      if (err.code === 'ENOENT') throw wsError('WORKSPACE_NOT_FOUND', 404, 'Directory not found')
      if (err.code === 'ENOTDIR') throw wsError('WORKSPACE_NOT_DIRECTORY', 400, 'Path is not a directory')
      if (err.code === 'EACCES' || err.code === 'EPERM') throw wsError('WORKSPACE_PERMISSION_DENIED', 403, 'Permission denied')
      throw err
    }
    const filtered = showHidden ? entries : entries.filter(e => !e.name.startsWith('.'))
    filtered.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1, bd = b.isDirectory() ? 0 : 1
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name)
    })
    const truncated = filtered.length > 500
    const slice = filtered.slice(0, 500)
    const items = await Promise.all(slice.map(async entry => {
      const full = join(current, entry.name)
      let info = null
      try { info = await lstat(full) } catch {}
      const type = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'dir' : 'file'
      const node = {
        name: entry.name,
        path: full,
        type,
        size: info?.isFile() ? info.size : 0,
        mtimeMs: info ? Math.floor(info.mtimeMs) : 0,
      }
      if (type === 'dir' && level < boundedDepth) {
        try { node.children = (await walk(full, level + 1)).items } catch { node.children = [] }
      }
      return node
    }))
    return { path: current, items, truncated }
  }

  return walk(target, 1)
}

async function readContent(filePath, { rawBase64 = false } = {}) {
  const target = requireAbsPath(filePath)
  let info
  try { info = await stat(target) }
  catch (err) {
    if (err.code === 'ENOENT') throw wsError('WORKSPACE_NOT_FOUND', 404, 'File not found')
    if (err.code === 'EACCES' || err.code === 'EPERM') throw wsError('WORKSPACE_PERMISSION_DENIED', 403, 'Permission denied')
    throw err
  }
  if (info.isDirectory()) throw wsError('WORKSPACE_IS_DIRECTORY', 400, 'Path is a directory')
  if (info.size > MAX_FILE_BYTES) throw wsError('FILE_TOO_LARGE', 413, 'File exceeds 8 MiB workspace limit')
  const buf = await readFile(target)
  const etag = computeEtag(buf)
  const ext = extname(target).toLowerCase()
  const mime = mimeForPath(target)
  const binary = isBinaryBuffer(buf, ext)
  if (rawBase64) {
    return { path: target, base64: buf.toString('base64'), mime, size: buf.length, etag, isBinary: binary, mtimeMs: Math.floor(info.mtimeMs) }
  }
  if (binary) {
    return {
      path: target,
      content: null,
      imageDataUrl: IMAGE_EXTS.has(ext) && buf.length <= 2 * 1024 * 1024 ? `data:${mime};base64,${buf.toString('base64')}` : null,
      encoding: 'binary',
      mime,
      size: buf.length,
      etag,
      isBinary: true,
      mtimeMs: Math.floor(info.mtimeMs),
    }
  }
  return {
    path: target,
    content: buf.toString('utf8'),
    encoding: 'utf8',
    mime,
    size: buf.length,
    etag,
    isBinary: false,
    mtimeMs: Math.floor(info.mtimeMs),
  }
}

async function writeContent({ path: filePath, content, expectedEtag = undefined, force = false }) {
  const target = requireAbsPath(filePath)
  if (typeof content !== 'string') throw wsError('WORKSPACE_CONTENT_INVALID', 400, 'String content is required')
  const outBuf = Buffer.from(content, 'utf8')
  if (outBuf.length > MAX_FILE_BYTES) throw wsError('FILE_TOO_LARGE', 413, 'Content exceeds 8 MiB workspace limit')

  let existingInfo = null, currentEtag = null, existingBuf = null
  try {
    existingInfo = await lstat(target)
    if (existingInfo.isDirectory()) throw wsError('WORKSPACE_IS_DIRECTORY', 400, 'Cannot overwrite directory')
    if (existingInfo.isSymbolicLink() && !force) throw wsError('WORKSPACE_SYMLINK_REFUSED', 400, 'Refusing to overwrite symlink without force')
    existingBuf = await readFile(target)
    currentEtag = computeEtag(existingBuf)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  if (!force) {
    if (expectedEtag === null && currentEtag !== null) {
      const conflictContent = existingBuf && existingBuf.length <= MAX_CONFLICT_PREVIEW_BYTES && !isBinaryBuffer(existingBuf, extname(target).toLowerCase())
        ? existingBuf.toString('utf8') : null
      throw Object.assign(wsError('FILE_MODIFIED', 409, 'File already exists on disk'), { currentEtag, currentContent: conflictContent })
    }
    if (typeof expectedEtag === 'string' && expectedEtag !== currentEtag) {
      const conflictContent = existingBuf && existingBuf.length <= MAX_CONFLICT_PREVIEW_BYTES && !isBinaryBuffer(existingBuf, extname(target).toLowerCase())
        ? existingBuf.toString('utf8') : null
      throw Object.assign(wsError('FILE_MODIFIED', 409, 'File was modified concurrently'), { currentEtag, currentContent: conflictContent })
    }
  }

  const parent = dirname(target)
  await mkdir(parent, { recursive: true })
  const tmpPath = join(parent, `.bellteam-ws-${randomUUID()}.tmp`)
  const mode = existingInfo ? (existingInfo.mode & 0o777) : 0o644
  await writeFile(tmpPath, outBuf, { mode })
  try {
    await rename(tmpPath, target)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
  const updated = await stat(target)
  return { ok: true, path: target, size: outBuf.length, etag: computeEtag(outBuf), mtimeMs: Math.floor(updated.mtimeMs) }
}

async function mutateEntry({ action, path: targetPath, newPath, content = '', recursive = false, projectRoot = null }) {
  const target = requireAbsPath(targetPath)
  if (action === 'touch') {
    await mkdir(dirname(target), { recursive: true })
    const outBuf = Buffer.from(String(content ?? ''), 'utf8')
    let handle
    try { handle = await open(target, 'wx', 0o644) }
    catch (err) {
      if (err.code === 'EEXIST') throw wsError('ALREADY_EXISTS', 409, 'File already exists')
      throw err
    }
    try { await handle.writeFile(outBuf) } finally { await handle.close() }
    return { ok: true, path: target, etag: computeEtag(outBuf), size: outBuf.length }
  }
  if (action === 'mkdir') {
    try {
      const existing = await lstat(target).catch(() => null)
      if (existing) throw wsError('ALREADY_EXISTS', 409, 'Entry already exists')
      await mkdir(target, { recursive: true })
      return { ok: true, path: target }
    } catch (err) { throw err }
  }
  if (action === 'rename') {
    const dest = requireAbsPath(newPath)
    const destStat = await lstat(dest).catch(() => null)
    if (destStat) throw wsError('ALREADY_EXISTS', 409, 'Destination already exists')
    await mkdir(dirname(dest), { recursive: true })
    await rename(target, dest)
    return { ok: true, path: dest }
  }
  if (action === 'delete') {
    if (PROTECTED_DELETE_PATHS.has(target) || (projectRoot && resolve(projectRoot) === target)) {
      throw wsError('WORKSPACE_DELETE_PROTECTED', 403, 'Refusing to delete protected root directory')
    }
    const info = await lstat(target).catch(err => {
      if (err.code === 'ENOENT') throw wsError('WORKSPACE_NOT_FOUND', 404, 'Entry not found')
      throw err
    })
    if (info.isDirectory() && !info.isSymbolicLink() && !recursive) {
      throw wsError('WORKSPACE_DIRECTORY_NOT_EMPTY', 400, 'Pass recursive: true to delete a directory')
    }
    await rm(target, { recursive: Boolean(recursive), force: false })
    return { ok: true, path: target }
  }
  throw wsError('WORKSPACE_ACTION_INVALID', 400, 'Unsupported entry action')
}

async function readPreviewFile({ rootDir, relPath }) {
  const realRoot = await realpath(requireAbsPath(rootDir)).catch(() => {
    throw wsError('WORKSPACE_NOT_FOUND', 404, 'Preview root not found')
  })
  const candidate = resolve(realRoot, relPath)
  const relCheck = relative(realRoot, candidate)
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw wsError('WORKSPACE_PREVIEW_OUTSIDE_ROOT', 403, 'Asset is outside preview scope')
  }
  const realTarget = await realpath(candidate).catch(err => {
    if (err.code === 'ENOENT') throw wsError('WORKSPACE_NOT_FOUND', 404, 'Preview asset not found')
    throw err
  })
  const realRel = relative(realRoot, realTarget)
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw wsError('WORKSPACE_PREVIEW_SYMLINK_ESCAPED', 403, 'Symlink escapes preview root')
  }
  const info = await stat(realTarget)
  if (!info.isFile()) throw wsError('WORKSPACE_NOT_FOUND', 404, 'Preview asset is not a file')
  if (info.size > MAX_FILE_BYTES) throw wsError('FILE_TOO_LARGE', 413, 'Preview asset exceeds 8 MiB limit')
  const bytes = await readFile(realTarget)
  return { base64: bytes.toString('base64'), mime: mimeForPath(realTarget), size: bytes.length }
}

function fuzzyScore(query, candidate) {
  if (!query) return 1
  const q = query.toLowerCase(), c = candidate.toLowerCase()
  const exactIdx = c.indexOf(q)
  if (exactIdx !== -1) return 1000 - exactIdx - c.length * 0.1
  let qi = 0, score = 0, streak = 0
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) {
      qi++
      streak++
      score += 10 + streak * 5 + (i === 0 || c[i - 1] === '/' || c[i - 1] === '-' || c[i - 1] === '_' ? 15 : 0)
    } else {
      streak = 0
    }
  }
  return qi === q.length ? score - c.length * 0.05 : -1
}

async function listFilesForJump({ root, query = '', limit = 150 }) {
  const dir = requireAbsPath(root)
  let relFiles = null
  try {
    const { stdout } = await execFile('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard', '-z'], { maxBuffer: 8 * 1024 * 1024 })
    relFiles = stdout.split('\0').filter(Boolean)
  } catch {
    relFiles = []
    async function collect(cur, depth) {
      if (depth > 6 || relFiles.length >= 5000) return
      let entries
      try { entries = await readdir(cur, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (relFiles.length >= 5000) break
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) await collect(join(cur, e.name), depth + 1)
        } else if (e.isFile()) {
          relFiles.push(relative(dir, join(cur, e.name)).replaceAll('\\', '/'))
        }
      }
    }
    await collect(dir, 0)
  }
  const scored = []
  for (const rel of relFiles) {
    const score = fuzzyScore(query, rel)
    if (score >= 0) scored.push({ relPath: rel, path: resolve(dir, rel), score })
  }
  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))
  return { root: dir, files: scored.slice(0, Math.min(300, Math.max(1, Number(limit) || 150))).map(({ relPath, path }) => ({ relPath, path })) }
}

async function searchText({ root, query, glob = '', caseSensitive = false, limit = 150 }) {
  const dir = requireAbsPath(root)
  const q = String(query ?? '')
  if (!q) return { root: dir, matches: [] }
  const cap = Math.min(300, Math.max(1, Number(limit) || 150))

  try {
    const args = ['--json', '--line-number', '--column', '--max-count', '40', '--max-filesize', '2M']
    if (!caseSensitive) args.push('-i')
    if (glob) args.push('-g', glob)
    args.push('--', q, dir)
    const { stdout } = await execFile('rg', args, { maxBuffer: 8 * 1024 * 1024 }).catch(err => {
      if (err.code === 1) return { stdout: '' } // rg exit 1 = no matches
      throw err
    })
    const matches = []
    for (const line of stdout.split('\n')) {
      if (!line || matches.length >= cap) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (parsed.type !== 'match') continue
      const fullPath = parsed.data?.path?.text
      const lineText = parsed.data?.lines?.text ?? ''
      if (!fullPath) continue
      matches.push({
        path: fullPath,
        relPath: relative(dir, fullPath).replaceAll('\\', '/'),
        line: parsed.data.line_number ?? 1,
        column: (parsed.data.submatches?.[0]?.start ?? 0) + 1,
        preview: lineText.replace(/\r?\n$/, '').slice(0, 240),
      })
    }
    return { root: dir, engine: 'ripgrep', matches }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  // Fallback pure-Node search when ripgrep is unavailable in minimal test environments.
  const { files } = await listFilesForJump({ root: dir, query: '', limit: 1000 })
  const needle = caseSensitive ? q : q.toLowerCase()
  const matches = []
  for (const file of files) {
    if (matches.length >= cap) break
    let buf
    try {
      const st = await stat(file.path)
      if (!st.isFile() || st.size > 1024 * 1024) continue
      buf = await readFile(file.path)
    } catch { continue }
    if (isBinaryBuffer(buf, extname(file.path).toLowerCase())) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length && matches.length < cap; i++) {
      const hay = caseSensitive ? lines[i] : lines[i].toLowerCase()
      const idx = hay.indexOf(needle)
      if (idx !== -1) {
        matches.push({
          path: file.path,
          relPath: file.relPath,
          line: i + 1,
          column: idx + 1,
          preview: lines[i].slice(0, 240),
        })
      }
    }
  }
  return { root: dir, engine: 'node-fallback', matches }
}

// Line counts for a file's hunks; null when git printed no hunks for a binary file.
export function countDiffLines(patchText, hunks) {
  if (/^Binary files .* differ$/mu.test(patchText ?? '') || /^GIT binary patch/mu.test(patchText ?? '')) return { added: null, deleted: null }
  let added = 0, deleted = 0
  for (const h of hunks) for (const l of h.lines) { if (l.type === 'add') added++; else if (l.type === 'del') deleted++ }
  return { added, deleted }
}

export function parseUnifiedDiff(patchText) {
  const hunks = []
  if (!patchText) return hunks
  const lines = patchText.split('\n')
  let current = null, oldLine = 0, newLine = 0, rawLines = []
  const flush = () => {
    if (current) {
      current.rawPatch = rawLines.join('\n') + '\n'
      hunks.push(current)
    }
  }
  let fileHeader = []
  for (const line of lines) {
    if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      if (line.startsWith('--- ') || line.startsWith('+++ ')) fileHeader.push(line)
      continue
    }
    const headerMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
    if (headerMatch) {
      flush()
      oldLine = Number(headerMatch[1])
      newLine = Number(headerMatch[3])
      current = {
        header: line,
        oldStart: oldLine,
        oldLines: Number(headerMatch[2] ?? '1'),
        newStart: newLine,
        newLines: Number(headerMatch[4] ?? '1'),
        section: headerMatch[5]?.trim() ?? '',
        lines: [],
      }
      rawLines = [...fileHeader, line]
      continue
    }
    if (!current) continue
    if (line.startsWith('+')) {
      current.lines.push({ type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) })
      rawLines.push(line)
    } else if (line.startsWith('-')) {
      current.lines.push({ type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) })
      rawLines.push(line)
    } else if (line.startsWith(' ')) {
      current.lines.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) })
      rawLines.push(line)
    } else if (line.startsWith('\\ No newline')) {
      rawLines.push(line)
    }
  }
  flush()
  return hunks
}

async function gitDiff({ path: targetPath, file = '' }) {
  const dir = requireAbsPath(targetPath)
  let topLevel
  try {
    topLevel = (await execFile('git', ['-C', dir, 'rev-parse', '--show-toplevel'])).stdout.trim()
  } catch {
    return { isGitRepo: false, root: dir, branch: null, files: [] }
  }
  const branch = (await execFile('git', ['-C', topLevel, 'branch', '--show-current']).catch(() => ({ stdout: 'HEAD' }))).stdout.trim() || 'HEAD'
  const { stdout: statusOut } = await execFile('git', ['-C', topLevel, 'status', '--porcelain=v1', '-uall'], { maxBuffer: 4 * 1024 * 1024 })
  const entries = []
  for (const raw of statusOut.split('\n')) {
    if (raw.length < 4) continue
    const xy = raw.slice(0, 2)
    let relPath = raw.slice(3)
    if (relPath.includes(' -> ')) relPath = relPath.split(' -> ').pop()
    if (relPath.startsWith('"') && relPath.endsWith('"')) relPath = relPath.slice(1, -1)
    if (file && relPath !== file) continue
    entries.push({ xy, status: xy === '??' ? 'untracked' : xy.includes('D') ? 'deleted' : xy.includes('A') ? 'added' : 'modified', relPath })
  }

  const files = await Promise.all(entries.slice(0, 100).map(async item => {
    const fullPath = resolve(topLevel, item.relPath)
    if (item.status === 'untracked') {
      let text = ''
      try {
        const st = await stat(fullPath)
        if (st.isFile() && st.size <= 256 * 1024) {
          const buf = await readFile(fullPath)
          if (!isBinaryBuffer(buf, extname(fullPath).toLowerCase())) text = buf.toString('utf8')
        }
      } catch {}
      const addLines = text ? text.split('\n') : []
      const readable = text !== '' || (await stat(fullPath).then(s => s.isFile() && s.size === 0).catch(() => false))
      const lineCount = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
      const synthPatch = text
        ? [`--- /dev/null`, `+++ b/${item.relPath}`, `@@ -0,0 +1,${addLines.length} @@`, ...addLines.map(l => `+${l}`)].join('\n')
        : ''
      return {
        path: fullPath,
        relPath: item.relPath,
        status: item.status,
        xy: item.xy,
        patch: synthPatch,
        hunks: parseUnifiedDiff(synthPatch),
        // untracked: every line is an addition; null when the file is binary or too large to have been read
        added: readable ? lineCount : null,
        deleted: readable ? 0 : null,
      }
    }
    const { stdout: patch } = await execFile('git', ['-C', topLevel, 'diff', 'HEAD', '--', item.relPath], { maxBuffer: 4 * 1024 * 1024 })
      .catch(() => execFile('git', ['-C', topLevel, 'diff', '--', item.relPath], { maxBuffer: 4 * 1024 * 1024 }))
      .catch(() => ({ stdout: '' }))
    return {
      path: fullPath,
      relPath: item.relPath,
      status: item.status,
      xy: item.xy,
      patch,
      hunks: parseUnifiedDiff(patch),
      ...countDiffLines(patch, parseUnifiedDiff(patch)),
    }
  }))

  return { isGitRepo: true, root: topLevel, branch, files }
}

async function gitDiscard({ root, relPath, patch = null, untracked = false }) {
  const dir = requireAbsPath(root)
  const topLevel = (await execFile('git', ['-C', dir, 'rev-parse', '--show-toplevel'])).stdout.trim()
  if (typeof patch === 'string' && patch.trim()) {
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('git', ['-C', topLevel, 'apply', '-R', '--unidiff-zero', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', c => { stderr += c.toString() })
      child.once('error', rejectPromise)
      child.once('close', code => code === 0 ? resolvePromise() : rejectPromise(wsError('GIT_DISCARD_FAILED', 400, stderr.trim() || 'Failed to discard hunk')))
      child.stdin.end(patch.endsWith('\n') ? patch : patch + '\n')
    })
    return { ok: true, root: topLevel, mode: 'hunk' }
  }
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath) || relPath.split('/').includes('..')) {
    throw wsError('WORKSPACE_PATH_INVALID', 400, 'Valid repo-relative file path required')
  }
  if (untracked) {
    const target = resolve(topLevel, relPath)
    const rel = relative(topLevel, target)
    if (!rel || rel.startsWith('..')) throw wsError('WORKSPACE_PATH_INVALID', 400, 'Invalid untracked path')
    await rm(target, { force: false })
    return { ok: true, root: topLevel, relPath, mode: 'untracked' }
  }
  await execFile('git', ['-C', topLevel, 'checkout', '--', relPath])
  return { ok: true, root: topLevel, relPath, mode: 'file' }
}

export async function runWorkspaceWorkerOp(op, payload = {}) {
  switch (op) {
    case 'tree': return listTree(payload.path, payload)
    case 'read': return readContent(payload.path, payload)
    case 'write': return writeContent(payload)
    case 'entry': return mutateEntry(payload)
    case 'previewFile': return readPreviewFile(payload)
    case 'files': return listFilesForJump(payload)
    case 'search': return searchText(payload)
    case 'diff': return gitDiff(payload)
    case 'gitDiscard': return gitDiscard(payload)
    case 'resolvePreviewRoot': {
      const entry = requireAbsPath(payload.entryPath)
      const realEntry = await realpath(entry).catch(err => {
        if (err.code === 'ENOENT') throw wsError('WORKSPACE_NOT_FOUND', 404, 'Preview entry file not found')
        throw err
      })
      const st = await stat(realEntry)
      if (!st.isFile()) throw wsError('WORKSPACE_IS_DIRECTORY', 400, 'Preview entry must be an HTML/SVG file')
      return { rootDir: dirname(realEntry), entryRelPath: basename(realEntry) }
    }
    default:
      throw wsError('WORKSPACE_OP_UNKNOWN', 400, `Unknown workspace op: ${op}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const op = process.argv[2]
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  try {
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const data = await runWorkspaceWorkerOp(op, payload)
    process.stdout.write(JSON.stringify({ ok: true, data }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: {
        code: error?.code ?? 'WORKSPACE_FAILED',
        status: error?.status ?? 500,
        message: error?.message ?? 'Workspace operation failed',
        ...(error?.currentEtag !== undefined ? { currentEtag: error.currentEtag } : {}),
        ...(error?.currentContent !== undefined ? { currentContent: error.currentContent } : {}),
      },
    }) + '\n')
    process.exitCode = 2
  }
}
