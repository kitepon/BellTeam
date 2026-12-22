// Read-only shared tools reader (docs/architecture/modules/members/shared-tools-reader.md): `root` is fixed by the caller's composition, never from tool input.
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hasPrivateKey, isSecretName, isSecretPath } from './member-secrets.mjs'
import { describeText, readBatch, refusal } from './member-read.mjs'

export const SHARED_TOOLS_ROOT = '/srv/bellteam/shared/tools'
const LIST_MAX = 2000
const refuse = refusal('SHARED')

// Visible only if any user could read it: o+x on every folder passed through, o+rx on a listed folder, o+r on a read file.
const listable = info => info.isDirectory() && (info.mode & 0o005) === 0o005
const readable = info => info.isFile() && (info.mode & 0o004) !== 0

const osError = path => error => {
  throw error.code === 'ENOENT' || error.code === 'ENOTDIR' ? refuse('NOT_FOUND', path, 404)
    : error.code === 'EACCES' ? refuse('PERMISSION_DENIED', path, 403) : error.code === 'ELOOP' ? refuse('PATH_INVALID') : error
}

function segmentsOf(path, { allowEmpty = false, file = false } = {}) {
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || path.includes('\\')) throw refuse('PATH_INVALID')
  const trimmed = path.startsWith('shared/tools/') ? path.slice('shared/tools/'.length) : path === 'shared/tools' ? '' : path
  if (trimmed === '' && allowEmpty) return []
  const segments = trimmed.split('/')
  if (segments.some(part => !part || part === '.' || part === '..')) throw refuse('PATH_INVALID')
  if (isSecretPath(segments, { file })) throw refuse('SECRET_REFUSED')
  return segments
}

// Each folder from the root down is a real, searchable folder.
async function directory(root, segments) {
  let walk = root
  for (const part of ['', ...segments]) {
    walk = join(walk, part)
    const info = await lstat(walk).catch(osError(segments.join('/')))
    if (info.isSymbolicLink() || !info.isDirectory()) throw refuse('PATH_INVALID')
    if (!(info.mode & 0o001)) throw refuse('PERMISSION_DENIED', segments.join('/'), 403)
  }
  return walk
}

export async function listSharedTools(root, path = '') {
  const base = segmentsOf(path, { allowEmpty: true })
  const folder = await directory(root, base)
  if (!listable(await lstat(folder))) throw refuse('PERMISSION_DENIED', base.join('/'), 403)
  const entries = []
  let truncated = false
  for (const entry of (await readdir(folder, { withFileTypes: true }).catch(osError(base.join('/')))).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || isSecretName(entry.name, { file: entry.isFile() })) continue
    const info = await lstat(join(folder, entry.name)).catch(() => null)
    if (!info || !(listable(info) || readable(info))) continue
    if (entries.length >= LIST_MAX) { truncated = true; break }
    entries.push({ name: entry.name, type: info.isDirectory() ? 'directory' : 'file', size: info.size, modifiedAt: info.mtime.toISOString() })
  }
  return { path: base.join('/'), entries, truncated }
}

export async function readSharedTool(root, args) {
  const { single, files } = await readBatch(args, refuse, async (path, range, budget) => {
    const segments = segmentsOf(path, { file: true })
    const name = segments.join('/')
    const full = join(await directory(root, segments.slice(0, -1)), segments.at(-1))
    const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(osError(name))
    try {
      const info = await fd.stat()
      if (!info.isFile()) throw refuse('PATH_INVALID')
      if (!readable(info)) throw refuse('PERMISSION_DENIED', name, 403)
      if (info.size > budget) throw refuse('TOO_LARGE', info.size + ' bytes is over the ' + budget + ' byte limit', 413)
      const data = await fd.readFile()
      if (data.includes(0)) throw refuse('NOT_TEXT')
      if (hasPrivateKey(data.toString('utf8'))) throw refuse('SECRET_REFUSED')
      return { path: name, size: info.size, modifiedAt: info.mtime.toISOString(), ...describeText(data, range, refuse) }
    } finally { await fd.close() }
  })
  return single ?? { files }
}
