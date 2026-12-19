// Read-only evidence reader (docs/architecture/modules/members/evidence-reader.md): <project>/docs/evidence/** only.
// `project` is a Bot's BellTeam project directory resolved by the caller from the registry, never from tool input.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_IMAGE_BYTES } from './message-assets.mjs'

export const EVIDENCE_TEXT_DEFAULT = 64 * 1024
// The one image ceiling is the Owner-ruled MAX_IMAGE_BYTES of message-assets (INC-OOM 2026-11-10), the same size its delivery accepts; this reader never loads the image.
export const EVIDENCE_TEXT_MAX = 256 * 1024
export const EVIDENCE_HASH_MAX = 64 * 1024 * 1024
const LIST_MAX = 2000
const SUMS_MAX_LINES = 5000

const refuse = (code, detail) => Object.assign(new Error(detail ? code + ': ' + detail : code), { code, status: 400 })
// shortcut: filename and private-key-header patterns only, no content scan of every file; upgrade if evidence starts carrying secrets in plain text bodies.
const SECRET_NAME = /(^|[._-])(env|secrets?|credentials?|tokens?|passw(or)?d|api[._-]?keys?|private[._-]?keys?|id_rsa|id_ed25519|kdbx)([._-]|$)|\.(pem|key|p12|pfx|keystore|jks)$/iu
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u
export const isSecretName = name => SECRET_NAME.test(name)

// Accepts a path relative to docs/evidence or one that starts with docs/evidence/.
export function evidenceSegments(path, { allowEmpty = false } = {}) {
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || path.includes('\\')) throw refuse('EVIDENCE_PATH_INVALID')
  const trimmed = path.startsWith('docs/evidence/') ? path.slice('docs/evidence/'.length) : path === 'docs/evidence' ? '' : path
  if (trimmed === '' && allowEmpty) return []
  const segments = trimmed.split('/')
  if (segments.some(part => !part || part === '.' || part === '..')) throw refuse('EVIDENCE_PATH_INVALID')
  if (segments.some(isSecretName)) throw refuse('EVIDENCE_SECRET_REFUSED')
  return segments
}

// Every component under the project is lstat-checked: a symlink or non-directory is refused.
async function directory(project, segments) {
  let walk = project
  for (const part of ['docs', 'evidence', ...segments]) {
    walk = join(walk, part)
    const info = await lstat(walk)
    if (info.isSymbolicLink() || !info.isDirectory()) throw refuse('EVIDENCE_PATH_INVALID')
  }
  return walk
}

async function openRegular(project, segments, maxBytes) {
  if (!segments.length) throw refuse('EVIDENCE_PATH_INVALID')
  const parent = await directory(project, segments.slice(0, -1))
  let fd
  try { fd = await open(join(parent, segments.at(-1)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { throw error.code === 'ELOOP' ? refuse('EVIDENCE_PATH_INVALID') : error }
  try {
    const info = await fd.stat()
    if (!info.isFile()) throw refuse('EVIDENCE_PATH_INVALID')
    if (info.size > maxBytes) throw Object.assign(refuse('EVIDENCE_TOO_LARGE', info.size + ' bytes is over the ' + maxBytes + ' byte limit'), { status: 413 })
    return { fd, info }
  } catch (error) { await fd.close(); throw error }
}

export async function listEvidence(project, path = '') {
  const base = evidenceSegments(path, { allowEmpty: true })
  const files = []
  let truncated = false
  const walk = async segments => {
    const entries = await readdir(await directory(project, segments), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (isSecretName(entry.name)) continue
      const next = [...segments, entry.name]
      if (entry.isDirectory()) await walk(next)
      else if (entry.isFile()) {
        if (files.length >= LIST_MAX) { truncated = true; return }
        const info = await lstat(join(project, 'docs', 'evidence', ...next))
        files.push({ path: next.join('/'), size: info.size, modifiedAt: info.mtime.toISOString() })
      }
    }
  }
  try { await walk(base) } catch (error) { if (error.code === 'ENOENT' && !base.length) return { files, truncated }; throw error }
  return { files, truncated }
}

export async function readEvidenceText(project, path, maxBytes = EVIDENCE_TEXT_DEFAULT) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > EVIDENCE_TEXT_MAX) throw refuse('EVIDENCE_ARGS_INVALID', 'maxBytes 1..' + EVIDENCE_TEXT_MAX)
  const segments = evidenceSegments(path)
  const { fd, info } = await openRegular(project, segments, Number.MAX_SAFE_INTEGER)
  try {
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes))
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
    const head = buffer.subarray(0, bytesRead)
    if (head.includes(0)) throw refuse('EVIDENCE_NOT_TEXT')
    const content = head.toString('utf8')
    if (PRIVATE_KEY.test(content)) throw refuse('EVIDENCE_SECRET_REFUSED')
    return { path: segments.join('/'), size: info.size, bytes: bytesRead, truncated: bytesRead < info.size, content, modifiedAt: info.mtime.toISOString() }
  } finally { await fd.close() }
}

async function sha256(project, segments) {
  const { fd } = await openRegular(project, segments, EVIDENCE_HASH_MAX)
  try {
    const hash = createHash('sha256')
    for await (const chunk of fd.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk)
    return hash.digest('hex')
  } finally { await fd.close() }
}

// A SHA256SUMS file (a leading "./" from `sha256sum ./*` is dropped; "./" elsewhere, "..", and secrets stay refused): "<64 hex>  <name>" or "<64 hex> *<name>", names relative to the sums file's directory; each name goes through the same path checks.
export async function verifySha256sums(project, path) {
  const sums = evidenceSegments(path)
  const { content, truncated } = await readEvidenceText(project, path, EVIDENCE_TEXT_MAX)
  if (truncated) throw refuse('EVIDENCE_TOO_LARGE', 'sums file')
  const lines = content.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (lines.length > SUMS_MAX_LINES) throw refuse('EVIDENCE_TOO_LARGE', 'more than ' + SUMS_MAX_LINES + ' entries')
  const results = []
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/u.exec(line)
    if (!match) { results.push({ line, status: 'malformed' }); continue }
    const [, expected, name] = match
    try {
      const actual = await sha256(project, evidenceSegments([...sums.slice(0, -1), name.replace(/^(\.\/)+/u, '')].join('/')))
      results.push({ name, status: actual === expected.toLowerCase() ? 'ok' : 'mismatch', expected: expected.toLowerCase(), actual })
    } catch (error) {
      results.push({ name, status: error.code === 'ENOENT' ? 'missing' : 'refused', reason: error.code ?? error.message })
    }
  }
  const failed = results.filter(item => item.status !== 'ok').length
  return { path: sums.join('/'), ok: results.length - failed, failed, results }
}

const IMAGE_MIME = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']])

// Natural size from the file header with positional reads, so the image itself is never loaded here (it is delivered as the file).
async function dimensions(fd, mime) {
  const read = async (at, length) => { const buffer = Buffer.alloc(length); const { bytesRead } = await fd.read(buffer, 0, length, at); return bytesRead === length ? buffer : null }
  if (mime === 'image/png') {
    const buffer = await read(0, 24)
    return buffer && buffer.toString('latin1', 1, 4) === 'PNG' ? [buffer.readUInt32BE(16), buffer.readUInt32BE(20)] : null
  }
  if (mime === 'image/jpeg') {
    if ((await read(0, 2))?.readUInt16BE(0) !== 0xffd8) return null
    for (let at = 2; ;) {
      const segment = await read(at, 4)
      if (!segment || segment[0] !== 0xff) return null
      const marker = segment[1]
      if (marker === 0xff) { at++; continue }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        const frame = await read(at + 4, 5)
        return frame && [frame.readUInt16BE(3), frame.readUInt16BE(1)]
      }
      at += 2 + segment.readUInt16BE(2)
    }
  }
  const buffer = await read(0, 30)
  if (!buffer || buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WEBP') return null
  const kind = buffer.toString('latin1', 12, 16)
  if (kind === 'VP8X') return [1 + buffer.readUIntLE(24, 3), 1 + buffer.readUIntLE(27, 3)]
  if (kind === 'VP8L') { const bits = buffer.readUInt32LE(21); return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)] }
  if (kind === 'VP8 ') return [buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff]
  return null
}

// Returns the checked file's absolute path plus metadata; the caller delivers the file itself, no bytes pass through here.
// shortcut: the delivery re-opens the path with O_NOFOLLOW (message-assets); a regular file swapped in between the two opens is delivered as it is, upgrade if evidence folders get a second writer.
export async function readEvidenceImage(project, path) {
  const segments = evidenceSegments(path)
  const mimeType = IMAGE_MIME.get(segments.at(-1).split('.').pop().toLowerCase())
  if (!mimeType) throw refuse('EVIDENCE_NOT_IMAGE', 'png, jpeg or webp')
  const { fd, info } = await openRegular(project, segments, MAX_IMAGE_BYTES)
  try {
    const size = await dimensions(fd, mimeType)
    if (!size) throw refuse('EVIDENCE_NOT_IMAGE', 'unreadable header')
    return { path: join(project, 'docs', 'evidence', ...segments), meta: { path: segments.join('/'), mimeType, bytes: info.size, naturalWidth: size[0], naturalHeight: size[1], modifiedAt: info.mtime.toISOString() } }
  } finally { await fd.close() }
}
