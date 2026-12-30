import { randomBytes, timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'

export const PANEL_TICKET_TTL_MS = 30_000
export const PANEL_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000
export const PANEL_COOKIE_NAME = 'bellteam_workspace_session'

const FORBIDDEN_PREVIEW_ROOTS = new Set([
  '/', '/home', '/home/bell', '/srv', '/srv/bellteam', '/srv/bellteam/bots',
  '/srv/bellteam/state', '/srv/bellteam/owner', '/srv/bellteam/logs',
  '/root', '/etc', '/proc', '/sys', '/var', '/run', '/tmp',
])

const BLOCKED_BASENAMES = new Set(['env.sh', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'authorized_keys', 'known_hosts'])

function tokenString(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

function parseCookies(header) {
  const out = new Map()
  if (typeof header !== 'string' || !header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    out.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim())
  }
  return out
}

export function isPanelCookieAllowedPath(pathname) {
  return pathname === '/api/workspace' || pathname.startsWith('/api/workspace/')
    || pathname === '/api/browser/sessions' || pathname.startsWith('/api/browser/sessions/')
    || pathname === '/api/settings/browser' // the panel's login-profile selector (owner-only, same session as the browser sessions above)
}

export function isForbiddenShallowRoot(dirPath) {
  const normalized = posix.resolve('/', String(dirPath ?? '').replaceAll('\\', '/'))
  return FORBIDDEN_PREVIEW_ROOTS.has(normalized)
}

export function isBlockedPreviewRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\')) return true
  const segments = relPath.split('/').filter(Boolean)
  if (segments.length === 0) return true
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.')) return true
    const lower = seg.toLowerCase()
    if (BLOCKED_BASENAMES.has(lower) || lower.endsWith('.pem') || lower.endsWith('.key')) return true
  }
  return false
}

export function createPanelSessionStore({ now = () => Date.now(), ticketTtlMs = PANEL_TICKET_TTL_MS, sessionTtlMs = PANEL_SESSION_TTL_MS } = {}) {
  const tickets = new Map()
  const sessions = new Map()

  function sessionOf(request) {
    const candidate = parseCookies(request?.headers?.cookie).get(PANEL_COOKIE_NAME)
    if (!candidate) return null
    for (const [stored, value] of sessions) {
      if (stored.length === candidate.length
        && timingSafeEqual(Buffer.from(stored), Buffer.from(candidate))
        && value.expiresAt > now()) {
        return value
      }
    }
    return null
  }

  function sweep() {
    const current = now()
    for (const [k, v] of tickets) if (v.expiresAt <= current) tickets.delete(k)
    for (const [k, v] of sessions) if (v.expiresAt <= current) sessions.delete(k)
  }

  return {
    issueTicket({ botId = null, path = null, roomId = null, line = null, locale = null } = {}) {
      sweep()
      while (tickets.size >= 128) tickets.delete(tickets.keys().next().value)
      const ticket = tokenString(32)
      const expiresAt = now() + ticketTtlMs
      tickets.set(ticket, { botId, path, roomId, line, locale, expiresAt })
      return { ticket, expiresAt: new Date(expiresAt).toISOString() }
    },

    exchangeTicket(ticket, { secure = false } = {}) {
      sweep()
      if (typeof ticket !== 'string' || !ticket) return null
      const record = tickets.get(ticket)
      tickets.delete(ticket)
      if (!record || record.expiresAt <= now()) return null
      while (sessions.size >= 64) sessions.delete(sessions.keys().next().value)
      const sessionId = tokenString(32)
      const expiresAt = now() + sessionTtlMs
      sessions.set(sessionId, { expiresAt, locale: record.locale })
      const maxAge = Math.max(1, Math.floor(sessionTtlMs / 1000))
      const cookie = `${PANEL_COOKIE_NAME}=${sessionId}; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
      return { cookie, botId: record.botId, path: record.path, roomId: record.roomId, line: record.line, expiresAt: new Date(expiresAt).toISOString() }
    },

    verifyRequest(request) {
      sweep()
      return sessionOf(request) !== null
    },

    // The language the panel was opened in, read from the cookie whether or not the cookie is what authenticated the request.
    localeOf(request) {
      sweep()
      return sessionOf(request)?.locale ?? null
    },
  }
}

export function createPreviewTokenStore({ now = () => Date.now(), ttlMs = PREVIEW_TOKEN_TTL_MS } = {}) {
  const tokens = new Map()

  function sweep() {
    const current = now()
    for (const [k, v] of tokens) if (v.expiresAt <= current) tokens.delete(k)
  }

  return {
    issue({ botId, rootDir, entryRelPath }) {
      sweep()
      if (isForbiddenShallowRoot(rootDir)) {
        throw Object.assign(new Error('Preview on a shallow system directory is refused'), { code: 'WORKSPACE_PREVIEW_SHALLOW_ROOT', status: 403 })
      }
      if (isBlockedPreviewRelPath(entryRelPath)) {
        throw Object.assign(new Error('Preview target is blocked'), { code: 'WORKSPACE_PREVIEW_FORBIDDEN_FILE', status: 403 })
      }
      while (tokens.size >= 128) tokens.delete(tokens.keys().next().value)
      const token = tokenString(24)
      const expiresAt = now() + ttlMs
      tokens.set(token, { botId, rootDir, entryRelPath, expiresAt })
      const encodedRel = entryRelPath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      return {
        token,
        previewUrl: `/api/workspace/preview/${token}/${encodedRel}`,
        expiresAt: new Date(expiresAt).toISOString(),
      }
    },

    resolve(token) {
      sweep()
      if (typeof token !== 'string' || !token) return null
      const entry = tokens.get(token)
      return entry && entry.expiresAt > now() ? entry : null
    },
  }
}
