import { posix } from 'node:path'

const LINE_FRAGMENT = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/u

function bad(code, message) { return Object.assign(new Error(message), { code, status: 400 }) }

// Turns what a chat link carries (file:///abs/x.md#L10-L20, docs/plan.md, plain /abs/path) into { path, line, endLine }.
// An absolute path is kept as is (the Owner may open any absolute path, as before). A relative one is resolved against projectRoot
// and must stay inside it. shortcut: the escape check is lexical; a symlink inside the root can still point outside, same as absolute paths today. Windows drive paths are not handled.
export function isRelativeWorkspaceInput(raw) {
  const t = typeof raw === 'string' ? raw.trim() : ''
  return Boolean(t) && !t.startsWith('/') && !/^file:\/\//iu.test(t)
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
  if (text.startsWith('/')) return { path: posix.normalize(text), line, endLine }
  if (!projectRoot) throw bad('WORKSPACE_PATH_INVALID', 'Relative path needs a project root')
  const root = posix.resolve('/', projectRoot)
  const resolved = posix.resolve(root, text)
  if (resolved !== root && !resolved.startsWith(root === '/' ? '/' : root + '/')) throw bad('WORKSPACE_PATH_ESCAPES_ROOT', 'Path escapes the project root')
  return { path: resolved, line, endLine }
}
