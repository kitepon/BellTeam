// Per-install values that must not ship in the public image (author identity, terminal key names). One optional JSON file under the persisted
// shared tools; absent = none, unusable = none and logged. Readable by the body and the seat user; it grants nothing by itself.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Fixed reason codes only (never parser messages or values: they quote the file). One line per distinct reason; a valid or absent read re-arms it.
const reported = new Map()
function report(field, reason) {
  if (!reason) return void reported.delete(field)
  if (reported.get(field) === reason) return
  reported.set(field, reason)
  process.stderr.write(JSON.stringify({ component: 'install-config', event: 'INSTALL_CONFIG_INVALID', reason }) + '\n')
}

export function readInstallConfig(root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam') {
  const none = reason => { report('file', reason); return {} }
  let fd
  try {
    // Seats can write this folder and the body reads it: no symlink, no FIFO wait, regular files of a sane size only.
    fd = openSync(join(root, 'shared/tools/install-config/install.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) return none('not_regular_file')
    if (info.size > 65536) return none('too_large')
    const text = readFileSync(fd, 'utf8')
    let value
    try { value = JSON.parse(text) } catch { return none('invalid_json') }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return none('not_object')
    report('file', null)
    return value
  } catch (error) {
    return none(error?.code === 'ENOENT' ? null : error?.code === 'ELOOP' ? 'not_regular_file' : 'unreadable')
  } finally { if (fd !== undefined) closeSync(fd) }
}

export function readGitIdentity(root) {
  const { gitIdentity } = readInstallConfig(root)
  const { name, email } = gitIdentity ?? {}
  const valid = value => typeof value === 'string' && value && !/[\r\n\0]/u.test(value)
  const identity = valid(name) && valid(email) ? Object.freeze({ name, email }) : null
  report('git', gitIdentity === undefined || identity ? null : 'invalid_git_identity')
  return identity
}

// The built-in browser's Google auto-login item. Same shape as the auth module's browser-login item; the default names nobody.
export function readGoogleLoginItem(root) {
  const { googleLoginItem } = readInstallConfig(root)
  const valid = typeof googleLoginItem === 'string' && /^browser-login [a-z0-9][a-z0-9._-]{0,63}$/u.test(googleLoginItem)
  report('google', googleLoginItem === undefined || valid ? null : 'invalid_google_login_item')
  return valid ? googleLoginItem : 'browser-login google'
}

export function readTerminalKeyConfig(root) {
  const { terminalKeys } = readInstallConfig(root)
  const { operator, keys } = terminalKeys ?? {}
  const entries = keys && typeof keys === 'object' && !Array.isArray(keys) ? Object.entries(keys) : []
  // Same identifier shapes as BELLTEAM_TERMINAL_KEY_HOLDER: the names become `auth ssh` arguments (no leading "-", no comma).
  const config = typeof operator === 'string' && /^bot-[0-9a-f]{8}$/u.test(operator) && entries.length
    && entries.every(([id, name]) => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(id) && typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u.test(name))
    ? { operator, keys: Object.freeze({ ...keys }) } : null
  report('terminal', terminalKeys === undefined || config ? null : 'invalid_terminal_keys')
  return config ?? { operator: null, keys: Object.freeze({}) }
}
