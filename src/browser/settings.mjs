import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'

export const BROWSER_ENGINES = new Set(['builtin', 'external'])
export const BROWSER_PROFILE_MODES = new Set(['owner', 'shared', 'per_bot'])

export const BROWSER_DEFAULTS = Object.freeze({
  engine: 'builtin',
  profileMode: 'owner',
  externalTerminalId: '',
  maxConcurrentSessions: 4,
  idleTimeoutSec: 600,
})

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(v)
const terminalIdValid = v => typeof v === 'string' && (v === '' || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(v))

export const browserError = (code, status = 400, message = code) => Object.assign(new Error(message), { code, status })

function isPrivateOrInternalIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true // 224+: multicast and reserved
  if (a === 169 && b === 254) return true // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918 + Docker bridges
  if (a === 192 && b === 168) return true // LAN (NAS / Rabbit / Pi5)
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
  return false
}

// Eight 16-bit groups of an IPv6 literal (net.isIP has already vouched for the syntax; a trailing dotted IPv4 is folded into two groups).
function ipv6Groups(ip) {
  let s = ip.toLowerCase().split('%')[0]
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(s)
  if (dotted) s = s.slice(0, -dotted[0].length) + ((dotted[1] << 8) | dotted[2]).toString(16) + ':' + ((dotted[3] << 8) | dotted[4]).toString(16)
  const [head, tail] = s.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  return [...h, ...(tail === undefined ? [] : Array(8 - h.length - t.length).fill('0')), ...t].map(x => parseInt(x, 16))
}

function isPrivateOrInternalIpv6(ip) {
  const g = ipv6Groups(ip)
  if (g.length !== 8 || g.some(Number.isNaN)) return true
  const v4 = (hi, lo) => isPrivateOrInternalIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'))
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]) // ::, ::1, ::a.b.c.d and the v4-mapped ::ffff:a.b.c.d (in hex too)
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true // fe80::/10 link-local, fec0::/10 site-local
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g[0] & 0xff00) === 0xff00) return true // multicast
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return v4(g[6], g[7]) // NAT64 embeds an IPv4
  if (g[0] === 0x2002) return v4(g[1], g[2]) // 6to4 embeds an IPv4
  if (g[0] === 0x2001 && g[1] === 0) return true // Teredo
  return false
}

export function assertSafeNavigationUrl(rawUrl, { allowInternalPreviewOrigin = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw browserError('BROWSER_URL_INVALID', 400, 'Valid http/https URL is required')
  }
  let parsed
  try { parsed = new URL(rawUrl.trim()) }
  catch { throw browserError('BROWSER_URL_INVALID', 400, 'Malformed URL') }

  if (parsed.href === 'about:blank') return 'about:blank'
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw browserError('BROWSER_URL_SCHEME_FORBIDDEN', 403, `Protocol ${parsed.protocol} is forbidden`)
  }
  if (allowInternalPreviewOrigin && parsed.origin === allowInternalPreviewOrigin && parsed.pathname.startsWith('/api/workspace/preview/')) {
    return parsed.href
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'host.docker.internal') {
    throw browserError('BROWSER_SSRF_BLOCKED', 403, `Internal host ${host} is blocked`)
  }
  const ipKind = isIP(host)
  if (ipKind === 4 && isPrivateOrInternalIpv4(host)) {
    throw browserError('BROWSER_SSRF_BLOCKED', 403, `Internal IPv4 ${host} is blocked`)
  }
  if (ipKind === 6 && isPrivateOrInternalIpv6(host)) {
    throw browserError('BROWSER_SSRF_BLOCKED', 403, `Internal IPv6 ${host} is blocked`)
  }
  return parsed.href
}

export function browserSettingsValuesValid(v) {
  return object(v)
    && Object.keys(v).every(k => ['engine', 'profileMode', 'externalTerminalId', 'maxConcurrentSessions', 'idleTimeoutSec'].includes(k))
    && BROWSER_ENGINES.has(v.engine)
    && BROWSER_PROFILE_MODES.has(v.profileMode)
    && terminalIdValid(v.externalTerminalId)
    && Number.isInteger(v.maxConcurrentSessions) && v.maxConcurrentSessions >= 1 && v.maxConcurrentSessions <= 8
    && Number.isInteger(v.idleTimeoutSec) && v.idleTimeoutSec >= 30 && v.idleTimeoutSec <= 86400
}

export function botBrowserOverrideValid(v) {
  return object(v)
    && Object.keys(v).every(k => ['engine', 'profileMode', 'externalTerminalId'].includes(k))
    && (v.engine === null || v.engine === undefined || BROWSER_ENGINES.has(v.engine))
    && (v.profileMode === null || v.profileMode === undefined || BROWSER_PROFILE_MODES.has(v.profileMode))
    && (v.externalTerminalId === null || v.externalTerminalId === undefined || terminalIdValid(v.externalTerminalId))
}

export class BrowserSettingsStore {
  constructor({ root }) {
    this.path = join(root, 'shared/tools/bellteam-settings/browser.json')
    this.overridesPath = join(root, 'state/browser-bot-overrides.json')
    this.record = { revision: null, settings: { ...BROWSER_DEFAULTS } }
    this.overrides = new Map()
    this.pending = Promise.resolve()
  }

  async initialize() {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8'))
      if (raw?.schema === 'bellteam.browser-settings.v1' && (raw.revision === null || uuid(raw.revision)) && browserSettingsValuesValid(raw.settings)) {
        this.record = { revision: raw.revision, settings: { ...raw.settings, profileMode: 'owner' } }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw browserError('BROWSER_SETTINGS_STATE_INVALID', 500, 'Failed to read browser settings')
    }
    try {
      const rawOverrides = JSON.parse(await readFile(this.overridesPath, 'utf8'))
      if (rawOverrides?.schema === 'bellteam.browser-bot-overrides.v1' && object(rawOverrides.bots)) {
        for (const [botId, val] of Object.entries(rawOverrides.bots)) {
          if (botBrowserOverrideValid(val)) {
            this.overrides.set(botId, {
              engine: val.engine ?? null,
              profileMode: val.profileMode ?? null,
              externalTerminalId: val.externalTerminalId ?? null,
            })
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw browserError('BROWSER_OVERRIDES_STATE_INVALID', 500, 'Failed to read bot browser overrides')
    }
  }

  configuration() {
    return structuredClone(this.record)
  }

  botOverride(botId) {
    return structuredClone(this.overrides.get(botId) ?? { engine: null, profileMode: null, externalTerminalId: null })
  }

  resolveForBot(botId, callOverrides = {}) {
    const base = this.record.settings
    const over = botId ? this.botOverride(botId) : { engine: null, profileMode: null, externalTerminalId: null }
    const engine = callOverrides.engine ?? over.engine ?? base.engine
    const profileMode = callOverrides.profileMode ?? over.profileMode ?? base.profileMode
    if (!BROWSER_ENGINES.has(engine) || !BROWSER_PROFILE_MODES.has(profileMode)) {
      throw browserError('BROWSER_SETTINGS_INPUT_INVALID', 400, 'Invalid browser engine or profileMode')
    }
    return {
      engine,
      profileMode: 'owner', // validated above for wire compatibility, then unified
      externalTerminalId: over.externalTerminalId ?? base.externalTerminalId,
      maxConcurrentSessions: base.maxConcurrentSessions,
      idleTimeoutSec: base.idleTimeoutSec,
    }
  }

  update(input) {
    const run = async () => {
      if (!object(input) || !Object.hasOwn(input, 'expectedRevision')) throw browserError('BROWSER_SETTINGS_INPUT_INVALID', 400)
      if (input.expectedRevision !== null && !uuid(input.expectedRevision)) throw browserError('BROWSER_SETTINGS_INPUT_INVALID', 400)
      if (input.expectedRevision !== this.record.revision) throw browserError('BROWSER_SETTINGS_REVISION_CONFLICT', 409)
      const nextSettings = {
        engine: input.engine ?? this.record.settings.engine,
        profileMode: input.profileMode ?? this.record.settings.profileMode,
        externalTerminalId: input.externalTerminalId ?? this.record.settings.externalTerminalId,
        maxConcurrentSessions: input.maxConcurrentSessions ?? this.record.settings.maxConcurrentSessions,
        idleTimeoutSec: input.idleTimeoutSec ?? this.record.settings.idleTimeoutSec,
      }
      if (!browserSettingsValuesValid(nextSettings)) throw browserError('BROWSER_SETTINGS_INPUT_INVALID', 400)
      const next = { revision: randomUUID(), settings: { ...nextSettings, profileMode: 'owner' } }
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await writeAtomic(this.path, { schema: 'bellteam.browser-settings.v1', ...next })
      this.record = next
      return this.configuration()
    }
    const result = this.pending.then(run, run)
    this.pending = result.catch(() => {})
    return result
  }

  updateBotOverride(botId, input) {
    const run = async () => {
      if (typeof botId !== 'string' || !botId || !botBrowserOverrideValid(input)) {
        throw browserError('BROWSER_OVERRIDE_INPUT_INVALID', 400)
      }
      const normalized = {
        engine: input.engine ?? null,
        profileMode: input.profileMode ?? null,
        externalTerminalId: input.externalTerminalId ?? null,
      }
      if (normalized.engine === null && normalized.profileMode === null && normalized.externalTerminalId === null) {
        this.overrides.delete(botId)
      } else {
        this.overrides.set(botId, normalized)
      }
      await mkdir(dirname(this.overridesPath), { recursive: true, mode: 0o700 })
      await writeAtomic(this.overridesPath, {
        schema: 'bellteam.browser-bot-overrides.v1',
        bots: Object.fromEntries(this.overrides),
      })
      return { botId, override: this.botOverride(botId), effective: this.resolveForBot(botId) }
    }
    const result = this.pending.then(run, run)
    this.pending = result.catch(() => {})
    return result
  }
}
