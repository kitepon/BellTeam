// Personal MCP registry (docs/architecture/modules/runtime/mcp-inventory.md): /srv/bellteam/state/personal-mcps.json, 0600, owned by the Body (uid 1001).
// Only validated records are stored; env and header values stay in this file and in the seats' own CLI configs, never in an API answer.
import { mkdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeAtomic } from './json-file.mjs'
import { CODEMODE_ID, MANAGED_MCP_IDS } from './user-tools.mjs'

// BellTeam's own seat ports (4180 public, 4181 internal seat MCP, 4182/4183 reserved): a personal http MCP must not point a seat at them.
const BLOCKED_PORTS = new Set(['4180', '4181', '4182', '4183'])
export const RESERVED_MCP_IDS = Object.freeze([...MANAGED_MCP_IDS, 'lattice-code-graph', 'approval-box', CODEMODE_ID])
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u
const ENV_DENIED = /^(?:LD_|DYLD_|BELLTEAM_|AITERM_)|^(?:NODE_OPTIONS|PATH|HOME)$/u
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u
export const MAX_BODY = 64 * 1024

const invalid = (code = 'MCP_INPUT_INVALID', status = 400) => Object.assign(new Error(code), { code, status })
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)

function stringMap(value, { keyPattern, denied, valuePattern }) {
  if (value === undefined) return undefined
  if (!isObject(value) || Object.keys(value).length > 64) throw invalid()
  for (const [key, item] of Object.entries(value))
    if (!keyPattern.test(key) || denied?.test(key) || typeof item !== 'string' || item.length > 4096 || !valuePattern.test(item)) throw invalid()
  return { ...value }
}

function httpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || value.includes('#')) throw invalid()
  let url
  try { url = new URL(value) } catch { throw invalid() }
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && !BLOCKED_PORTS.has(url.port || '80')
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password) throw invalid()
  return url.toString()
}

// One validated record: { id, name, transport: 'stdio', command, args?, env? } | { id, name, transport: 'http', url, headers? }.
export function validatePersonalMcp(input) {
  if (!isObject(input) || !ID.test(input.id ?? '') || !text(input.name, 80)) throw invalid()
  if (RESERVED_MCP_IDS.includes(input.id)) throw invalid('MCP_ID_RESERVED', 409)
  if (input.transport === 'stdio') {
    if (!text(input.command, 1024)) throw invalid()
    if (input.args !== undefined && (!Array.isArray(input.args) || input.args.length > 64 || !input.args.every(arg => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0')))) throw invalid()
    const env = stringMap(input.env, { keyPattern: ENV_KEY, denied: ENV_DENIED, valuePattern: /^[^\0]*$/u })
    return { id: input.id, name: input.name, transport: 'stdio', command: input.command, ...(input.args ? { args: [...input.args] } : {}), ...(env ? { env } : {}) }
  }
  if (input.transport === 'http') {
    const headers = stringMap(input.headers, { keyPattern: HEADER_NAME, valuePattern: /^[^\0\r\n]*$/u })
    return { id: input.id, name: input.name, transport: 'http', url: httpUrl(input.url), ...(headers ? { headers } : {}) }
  }
  throw invalid()
}

export function createPersonalMcpStore({ root }) {
  const path = join(root, 'state/personal-mcps.json')
  return {
    path,
    // Sync on purpose: SeatRuntime reads it on every configure call. Absent = no personal MCPs.
    list() {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8'))
        if (!Array.isArray(value)) throw invalid('PERSONAL_MCPS_INVALID', 500)
        return value
      } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    },
    async replace(records) {
      await mkdir(dirname(path), { recursive: true })
      await writeAtomic(path, records)
    },
  }
}
