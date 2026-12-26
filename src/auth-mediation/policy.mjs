import { constants } from 'node:fs'
import { open, readFile, writeFile, rename } from 'node:fs/promises'

// Isolated lab only: the trusted launcher mounts this root-owned file with the one approved registered lab member and the one lab key item.
// No file = the ordinary image (undefined); an unreadable or malformed file refuses to start (never a silent fallback to the production admins).
export async function readLabEnrollment(path = '/run/bellteam-maintenance/auth-mediation-lab.json', owner = 0) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error }) // only absence is ordinary: EACCES or any other failure on a configured lab must not restore the fixed admins
  if (!file) return undefined
  try {
    const info = await file.stat()
    const value = info.isFile() && info.uid === owner && !(info.mode & 0o022) && info.size <= 1024 ? JSON.parse(await file.readFile('utf8')) : null
    if (!value || Object.keys(value).sort().join(',') !== 'botId,item' || !/^bot-[a-f0-9]{8}$/u.test(value.botId) || !/^sshkey [a-z0-9][a-z0-9-]{0,63}$/u.test(value.item))
      throw new Error('AUTH_LAB_ENROLLMENT_INVALID')
    return value
  } finally { await file.close() }
}

export const emptyPolicy = () => ({ version: 2, vault: '', cache_seconds: 3600, admins: [], bots: {}, units: {}, stopped: [] })

const live = (grant, now) => !grant.expires || now < Date.parse(grant.expires)

// Outcome of the authorization step; nothing is read from 1Password before this says 'granted'.
export function authorize(policy, caller, name, cwd, now) {
  if (policy.stopped.includes(name)) return 'stopped'
  const grants = (caller.kind === 'bot' ? policy.bots[caller.id] : policy.units[caller.folder])?.grants ?? []
  return grants.some(g => g.command === name && (!g.cwd || g.cwd === cwd) && live(g, now)) ? 'granted' : 'denied'
}

const BOT_ROOT = /^\/srv\/bellteam\/bots\/(bot-[a-f0-9]+)(\/.*)?$/u
// Sakura's policy.json v1: bots[].root, bots[].grants[[command, expires?]], stopped[], vault, cache_seconds.
// Every container grant keeps its registered folder as `cwd` (the old broker matched it exactly), so no grant gets wider.
export function importV1(policy, v1, host) {
  const next = structuredClone(policy)
  next.vault ||= v1.vault
  next.cache_seconds = v1.cache_seconds ?? next.cache_seconds
  let count = 0
  for (const bot of v1.bots) {
    const grants = bot.grants.map(([command, expires]) => ({ command, ...(expires ? { expires } : {}) }))
    if (host === 'container') {
      const m = BOT_ROOT.exec(bot.root)
      if (!m) throw new Error('AUTH_IMPORT_ROOT')
      const entry = next.bots[m[1]] ??= { grants: [] }
      entry.grants.push(...grants.map(g => ({ ...g, cwd: bot.root })))
    } else (next.units[bot.root] ??= { grants: [] }).grants.push(...grants)
    count += grants.length
  }
  for (const name of v1.stopped ?? []) if (!next.stopped.includes(name)) next.stopped.push(name)
  return { policy: next, count }
}

// Per-installation owner (README F2): the host's operator names the administrators and the vault in a root-owned file on a read-only mount.
export const OWNER_FILE = '/run/bellteam-maintenance/auth-mediation-owner.json'
const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u

function ownerValue(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'admins,vault') return null
  const { admins, vault } = value
  if (!Array.isArray(admins) || admins.length < 1 || admins.length > 8 || !admins.every(id => typeof id === 'string' && BOT_ID.test(id)) || new Set(admins).size !== admins.length) return null
  if (typeof vault !== 'string' || !vault.trim() || vault.length > 128 || /[\x00-\x1f\x7f]/u.test(vault) || vault.startsWith('-')) return null
  return value
}

// {} = no file. {value} = a valid file. {invalid, state} = a file that is ignored (never a stop); state names this broken file for one diagnostic. Never carries file content.
export async function readOwnerFile(path = OWNER_FILE, owner = 0) {
  let file
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? {} : { invalid: error.code ?? 'open', state: error.code ?? 'open' }
  }
  try {
    const info = await file.stat()
    const bad = reason => ({ invalid: reason, state: `${info.ino}:${info.mtimeMs}:${reason}` })
    if (!info.isFile() || info.uid !== owner || info.mode & 0o022 || info.nlink !== 1 || info.size < 2 || info.size > 4096) return bad('file')
    let parsed
    try { parsed = JSON.parse(await file.readFile('utf8')) } catch { return bad('json') }
    const value = ownerValue(parsed)
    return value ? { value } : bad('shape')
  } catch (error) { return { invalid: error.code ?? 'read', state: error.code ?? 'read' } }
  finally { await file.close() }
}

const report = reason => process.stderr.write(JSON.stringify({ component: 'auth-mediation', event: 'AUTH_OWNER_FILE_INVALID', reason }) + '\n')

// read() lays the owner file over the persisted admins and vault; write() stores the persisted ones only, so removing an ID from the file revokes it.
// lab: the enrollment is the only administrator and the owner file is not read.
export function createPolicyStore(path, { lab, ownerPath = OWNER_FILE, ownerUid = 0, onInvalid = report } = {}) {
  const overlaid = new WeakMap() // the policy object handed out -> the owner vault laid over it
  let reported = null
  const persisted = async () => ({ ...emptyPolicy(), ...JSON.parse(await readFile(path, 'utf8').catch(error => error.code === 'ENOENT' ? '{}' : Promise.reject(error))) })
  return {
    read: async () => {
      const policy = await persisted()
      const found = lab ? {} : await readOwnerFile(ownerPath, ownerUid)
      if (!found.invalid) reported = null
      else if (found.state !== reported) { reported = found.state; onInvalid(found.invalid) }
      policy.admins = lab ? [lab.botId] : [...new Set([...policy.admins, ...(found.value?.admins ?? [])])]
      if (found.value) { policy.vault = found.value.vault; overlaid.set(policy, found.value.vault) }
      return policy
    },
    write: async policy => {
      const disk = await persisted()
      const vault = disk.vault || (policy.vault === overlaid.get(policy) ? '' : policy.vault) // only an import may fill an empty persisted vault
      const tmp = path + '.tmp'
      await writeFile(tmp, JSON.stringify({ ...policy, admins: disk.admins, vault }, null, 2), { mode: 0o600 }); await rename(tmp, path)
    },
  }
}
