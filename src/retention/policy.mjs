// docs/architecture/modules/runtime/data-retention.md "Policy"
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'

export const PERIODS = Object.freeze([7, 14, 30, 90, 180, 365, 'never'])
export const DESTINATIONS = Object.freeze(['nas', 'drive'])
export const DEFAULT_POLICY = Object.freeze({ version: 1, mode: 'delete', destination: null,
  days: Object.freeze({ chat: 90, workdirs: 14, transcripts: 30, projects: 14, lattice: 30, throughline: 7 }) })

const invalid = () => Object.assign(new Error('RETENTION_POLICY_INVALID'), { code: 'RETENTION_POLICY_INVALID' })
const record = value => value && typeof value === 'object' && !Array.isArray(value)

export function parsePolicy(value) {
  if (!record(value) || value.version !== 1 || !['delete', 'move'].includes(value.mode)
    || !(value.destination === null || DESTINATIONS.includes(value.destination)) || !record(value.days)
    || Object.entries(value.days).some(([kind, days]) => !Object.hasOwn(DEFAULT_POLICY.days, kind) || !PERIODS.includes(days))) throw invalid()
  return { version: 1, mode: value.mode, destination: value.destination, days: { ...DEFAULT_POLICY.days, ...value.days } }
}

// No file means the defaults. A file that cannot be read never means the defaults: the choice in it may have been "move".
export async function readPolicy(root) {
  let text
  try { text = await readFile(join(root, 'state/retention/policy.json'), 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return parsePolicy(DEFAULT_POLICY); throw invalid() }
  try { return parsePolicy(JSON.parse(text)) } catch { throw invalid() }
}

export async function savePolicy(root, value) {
  // A kind the caller leaves out keeps its saved value: an older app must not reset "never" to the default.
  const saved = await readPolicy(root).catch(() => null)
  const policy = parsePolicy(saved && record(value) && record(value.days) ? { ...value, days: { ...saved.days, ...value.days } } : value)
  await mkdir(join(root, 'state/retention'), { recursive: true, mode: 0o700 })
  await writeAtomic(join(root, 'state/retention/policy.json'), policy)
  return policy
}
