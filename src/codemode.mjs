// Code Mode gateway (docs/architecture/modules/runtime/codemode.md): what goes behind the external `mcp-lazy-codemode` port.
import { accessSync, constants, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { CODEMODE_ID, codemodeManifestPath } from './user-tools.mjs'

export const CODEMODE_COMMAND = 'mcp-lazy-codemode'
// The configs runtime writes. Claude is native, grok stays direct, and antigravity gets its entry from execution at launch.
export const CODEMODE_REGISTERED = ['codex', 'cursor']
const CODEMODE_PORTED = ['antigravity']
// Their hooks match `mcp__<server>__<tool>` names, which never reach the CLI behind `execute`.
export const CODEMODE_DIRECT = ['aiterm', 'approval-box']
export const CURSOR_ALLOW = [`Mcp(${CODEMODE_ID}:search)`, `Mcp(${CODEMODE_ID}:execute)`]
// The gateway refuses more than the largest Node timer, so the CLI's 30 days cannot be passed through.
const LIMITS = { timeoutMs: 120_000, maxTimeoutMs: 2_147_483_647 }

const onPath = (command, environment) => (environment.PATH ?? '').split(delimiter).filter(Boolean).some(dir => {
  try { accessSync(join(dir, command), constants.X_OK); return true } catch { return false }
})

// The harnesses that take the gateway now. Empty when switched off or the product is not installed: every server stays direct.
export function codemodeHarnesses(environment = process.env, table = HARNESS_TABLE) {
  if (environment.BELLTEAM_CODEMODE === 'off' || !onPath(CODEMODE_COMMAND, environment)) return []
  return [...CODEMODE_REGISTERED, ...CODEMODE_PORTED].filter(id => table[id]?.nativeCodeMode === false)
}

export const codemodeManifest = mcpServers => ({ version: 1, mcpServers, limits: LIMITS })

export function readCodemodeManifest(home, harness) {
  try {
    const servers = JSON.parse(readFileSync(codemodeManifestPath(home, harness), 'utf8')).mcpServers
    return servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {}
  } catch { return {} }
}

// A CLI's MCP entry in the strict form of manifest v1, or null when the gateway cannot carry it (the entry stays direct).
export function manifestServer(entry) {
  if (!entry || entry.enabled === false || entry.disabled === true || entry.codemode === false) return null
  if (entry.headersHelper || entry.oauth || entry.auth || entry.type === 'sse') return null
  let convertible = true
  const text = value => {
    const next = String(value).replace(/\$\{env:([A-Za-z_]\w*)\}/gu, '${$1}')
    // Only ${NAME} exists in the manifest; ${NAME:-default} and the like would reach the server as text.
    if (/\$\{(?![A-Za-z_]\w*\})/u.test(next)) convertible = false
    return next
  }
  const map = object => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, text(value)]))
  const url = entry.url ?? entry.serverUrl ?? entry.httpUrl
  let server
  if (url !== undefined) {
    const headers = map({ ...entry.headers, ...entry.http_headers })
    for (const [key, variable] of Object.entries(entry.env_http_headers ?? {})) headers[key] = `\${${variable}}`
    if (entry.bearer_token_env_var) headers.Authorization = `Bearer \${${entry.bearer_token_env_var}}`
    // A header without a reference may be a secret, and a manifest holds none.
    if (Object.values(headers).some(value => !value.includes('${'))) return null
    server = { url: text(url), ...(Object.keys(headers).length ? { headers } : {}) }
  } else {
    if (typeof entry.command !== 'string' || !entry.command) return null
    server = { command: entry.command, ...(entry.args ? { args: entry.args.map(text) } : {}), ...(entry.env ? { env: map(entry.env) } : {}), ...(entry.cwd ? { cwd: entry.cwd } : {}) }
  }
  return convertible ? server : null
}

// The gateway strips every referenced ${NAME} from a stdio child's inherited env, so a server that takes one by `env_vars` needs it back in `env`.
export function keepEnvVars(servers, envVars) {
  const referenced = new Set(manifestVariables(servers))
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    const kept = server?.command ? (envVars[name] ?? []).filter(variable => referenced.has(variable)) : []
    return [name, kept.length ? { ...server, env: { ...Object.fromEntries(kept.map(variable => [variable, `\${${variable}}`])), ...server.env } } : server]
  }))
}

// Every variable the gateway must get from the CLI: Codex and Cursor pass only the ones their entry names.
export const manifestVariables = servers => [...new Set([...JSON.stringify(servers).matchAll(/\$\{([A-Za-z_]\w*)\}/gu)].map(match => match[1]))]

// The launch entry execution passes for a harness whose MCP set it owns (port `codeMode`). null: today's entries.
export function codemodeLaunch(home, asked, environment = process.env, table = HARNESS_TABLE) {
  // The caller may name the machine harness it launches (antigravity-machine).
  const harness = Object.keys(table).find(id => id === asked || table[id].aiterm?.machine === asked)
  if (!CODEMODE_PORTED.includes(harness) || !codemodeHarnesses(environment, table).includes(harness)) return null
  if (!Object.keys(readCodemodeManifest(home, harness)).length) return null
  return { command: CODEMODE_COMMAND, args: ['--config', codemodeManifestPath(home, harness)] }
}
