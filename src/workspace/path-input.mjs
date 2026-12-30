import { posix, win32 } from 'node:path'

// terminals' Windows form: drive-absolute
const DRIVE = /^[A-Za-z]:[\\/]/u
const LINE_FRAGMENT = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/u

function bad(code, message) { return Object.assign(new Error(message), { code, status: 400 }) }

// Turns what a chat link carries (file:///abs/x.md#L10-L20, docs/plan.md, plain /abs/path) into { path, line, endLine }.
// An absolute path is kept as is (the Owner may open any absolute path, as before). A relative one is resolved against projectRoot
// and must stay inside it. shortcut: the escape check is lexical; a symlink inside the root can still point outside, same as absolute paths today. A Windows seat's paths are drive-absolute (C:\...).
export function isRelativeWorkspaceInput(raw) {
  const t = typeof raw === 'string' ? raw.trim() : ''
  return Boolean(t) && !t.startsWith('/') && !DRIVE.test(t) && !/^file:\/\//iu.test(t)
}

export function parseWorkspacePathInput(raw, projectRoot = null) {
  if (typeof raw !== 'string' || !raw.trim()) return { path: null, line: null, endLine: null }
  let text = raw.trim()
  let line = null, endLine = null
  const frag = LINE_FRAGMENT.exec(text)
  if (frag) { text = text.slice(0, frag.index); line = Number(frag[1]); endLine = frag[2] ? Number(frag[2]) : null }
  if (/^file:\/\//iu.test(text)) {
    text = text.replace(/^file:\/\/(?:localhost)?/iu, '')
    try { text = decodeURIComponent(text) } catch { throw bad('WORKSPACE_PATH_INVALID', 'Malformed file URL') }
  }
  if (!text || text.includes('\0')) throw bad('WORKSPACE_PATH_INVALID', 'Invalid path')
  if (text.startsWith('/') && DRIVE.test(text.slice(1))) text = text.slice(1) // file:///C:/...
  if (DRIVE.test(text)) return { path: win32.normalize(text), line, endLine }
  if (text.startsWith('/')) return { path: posix.normalize(text), line, endLine }
  if (!projectRoot) throw bad('WORKSPACE_PATH_INVALID', 'Relative path needs a project root')
  const os = DRIVE.test(projectRoot) ? win32 : posix
  const root = os === win32 ? win32.resolve(projectRoot) : posix.resolve('/', projectRoot)
  const resolved = os.resolve(root, text)
  if (resolved !== root && !resolved.startsWith(root.endsWith(os.sep) ? root : root + os.sep)) throw bad('WORKSPACE_PATH_ESCAPES_ROOT', 'Path escapes the project root')
  return { path: resolved, line, endLine }
}

// Also inlined into the panel script, so both stay free of imports. A backslash separates only in a Windows (drive) path.
export function parentPath(path) {
  const windows = /^[A-Za-z]:/.test(path), sep = windows ? String.fromCharCode(92) : '/'
  let text = path
  while (text.length > 1 && text.endsWith(sep)) text = text.slice(0, -1)
  const cut = text.lastIndexOf(sep)
  if (windows) return cut <= 2 ? text.slice(0, 2) + sep : text.slice(0, cut)
  return text.slice(0, cut) || '/'
}

export function baseName(path) {
  const sep = /^[A-Za-z]:/.test(path) ? String.fromCharCode(92) : '/'
  return path.split(sep).filter(Boolean).at(-1) ?? path
}
