// Per-install values that must not ship in the public image (author identity, terminal key names). One optional JSON file under the persisted
// shared tools; absent or unreadable = none. Readable by the body and the seat user; it grants nothing by itself.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function readInstallConfig(root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam') {
  let fd
  try {
    // Seats can write this folder and the body reads it: no symlink, no FIFO wait, regular files of a sane size only.
    fd = openSync(join(root, 'shared/tools/install-config/install.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > 65536) return {}
    const value = JSON.parse(readFileSync(fd, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} } finally { if (fd !== undefined) closeSync(fd) }
}

export function readGitIdentity(root) {
  const { name, email } = readInstallConfig(root).gitIdentity ?? {}
  const valid = value => typeof value === 'string' && value && !/[\r\n\0]/u.test(value)
  return valid(name) && valid(email) ? Object.freeze({ name, email }) : null
}

export function readTerminalKeyConfig(root) {
  const { operator, keys } = readInstallConfig(root).terminalKeys ?? {}
  const entries = keys && typeof keys === 'object' && !Array.isArray(keys) ? Object.entries(keys) : []
  // Same identifier shapes as BELLTEAM_TERMINAL_KEY_HOLDER: the names become `auth ssh` arguments (no leading "-", no comma).
  return typeof operator === 'string' && /^bot-[0-9a-f]{8}$/u.test(operator) && entries.length
    && entries.every(([id, name]) => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(id) && typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u.test(name))
    ? { operator, keys: Object.freeze({ ...keys }) } : { operator: null, keys: Object.freeze({}) }
}
