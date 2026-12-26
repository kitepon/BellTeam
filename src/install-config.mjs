// Per-install values that must not ship in the public image (author identity, terminal key names). One optional JSON file under the persisted
// shared tools; absent or unreadable = none. Readable by the body and the seat user; it grants nothing by itself.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function readInstallConfig(root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam') {
  try {
    const value = JSON.parse(readFileSync(join(root, 'shared/tools/install-config/install.json'), 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

export function readGitIdentity(root) {
  const { name, email } = readInstallConfig(root).gitIdentity ?? {}
  return typeof name === 'string' && name && typeof email === 'string' && email ? Object.freeze({ name, email }) : null
}

export function readTerminalKeyConfig(root) {
  const { operator, keys } = readInstallConfig(root).terminalKeys ?? {}
  return typeof operator === 'string' && keys && typeof keys === 'object' && Object.values(keys).every(value => typeof value === 'string' && value)
    ? { operator, keys: Object.freeze({ ...keys }) } : { operator: null, keys: Object.freeze({}) }
}
