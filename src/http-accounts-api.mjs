import { json, readJson } from './http-response.mjs'
import { localizeJsonText } from './usage/messages.mjs'

// Accounts HTTP contract: docs/architecture/modules/integration/README.md#account-limit-reset.
// An engine without the 'accounts' owner answers EXECUTION_REQUEST_INVALID; that body does not support accounts.
const unsupported = error => error?.code === 'EXECUTION_REQUEST_INVALID'
const resetRoute = /^\/api\/accounts\/(claude|antigravity|codex|grok|cursor|gemini-web|opencode)\/([^/]+)\/limits\/reset$/u
// Owner-only login deletion: DELETE /api/accounts/:harness/:slot/login -> accounts.removeLogin(harness, slot) (the engine refuses non-Claude with ACCOUNT_HARNESS_INVALID).
const loginRoute = /^\/api\/accounts\/(claude|antigravity)\/([^/]+)\/login$/u

// Bot item fields read synchronously from the engine: undefined (field absent) when this body/engine lacks the method,
// null when unset or on another failure, otherwise a copy of the object.
export function readSeatProjection(transport, method, botId) {
  if (typeof transport?.[method] !== 'function') return undefined
  try {
    const value = transport[method](botId)
    return value && typeof value === 'object' && !Array.isArray(value) ? structuredClone(value) : null
  } catch (error) { return unsupported(error) ? undefined : null }
}

// 'account' (harness-accounts.md): the seat's slot. 'seatLaunch' (remote-seat.md): the last not-started remote launch.
// 'seatFallback': the fallback the seat is running on during a rate-limit fallback, { harness, model, reasoningEffort }, else null.
export const readSeatAccount = (transport, botId) => readSeatProjection(transport, 'seatAccount', botId)
export const readSeatLaunch = (transport, botId) => readSeatProjection(transport, 'seatLaunch', botId)
export const readSeatFallback = (transport, botId) => readSeatProjection(transport, 'seatFallback', botId)

// The engine's notice is the Japanese catalog sentence; only seatLaunch.action is put into the app's language, never text a user wrote.
// The empty Proxy target keeps any engine shape (class, frozen object) readable.
export const seatNoticesIn = (transport, language) => new Proxy({}, { get(_, name) {
  const value = transport?.[name]
  if (typeof value !== 'function') return value
  if (name !== 'seatLaunch') return value.bind(transport)
  return botId => {
    const notice = transport.seatLaunch(botId)
    return typeof notice?.action === 'string'
      ? { ...notice, action: JSON.parse(localizeJsonText(JSON.stringify(notice.action), language)) } : notice
  }
} })

const legacyHarness = harness => harness === 'claude' || harness === 'antigravity'
const accountWideLimits = limits => limits.filter(limit => limit.scope === 'all')

function legacyAccounts(list) {
  return {
    ...list,
    harnesses: list.harnesses.filter(row => legacyHarness(row.harness)).map(row => {
      if (row.harness === 'claude') {
        const { knownLimited, ...legacy } = row
        return legacy
      }
      return {
        ...row,
        slots: row.slots.map(slot => ({ ...slot, limits: accountWideLimits(slot.limits) })),
        allLimited: accountWideLimits(row.allLimited),
      }
    }),
  }
}

export function createAccountsApi({ accounts, internal }) {
  return async (request, response, url) => {
    const exactScopes = url.searchParams.get('limitScopes') === 'exact'
    const match = resetRoute.exec(url.pathname)
    const reset = match && (exactScopes || legacyHarness(match[1])) ? match : null
    const login = loginRoute.exec(url.pathname)
    if (url.pathname !== '/api/accounts' && !reset && !login) return false
    if ((reset || login) && internal) return json(response, 403, { error: 'ACCOUNT_OWNER_REQUIRED' })
    if (typeof accounts?.[reset ? 'resetLimits' : login ? 'removeLogin' : 'list'] !== 'function') return json(response, 404, { error: 'NOT_FOUND' })
    if (request.method !== (reset ? 'POST' : login ? 'DELETE' : 'GET')) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    try {
      if (login) return json(response, 200, await accounts.removeLogin(login[1], login[2]))
      if (!reset) {
        const list = await accounts.list()
        return json(response, 200, exactScopes ? list : legacyAccounts(list))
      }
      const [, harness, slot] = reset
      const body = await readJson(request, 4096)
      if (!Array.isArray(body?.observedLimits) || Object.keys(body).length !== 1)
        return json(response, 400, { error: 'ACCOUNT_LIMIT_RESET_INVALID' })
      const legacyAntigravity = !exactScopes && harness === 'antigravity'
      if (legacyAntigravity && body.observedLimits.some(limit => limit?.scope !== 'all'))
        return json(response, 400, { error: 'ACCOUNT_LIMIT_RESET_INVALID' })
      // An older engine can ignore the harness argument and clear the Claude slot of that name.
      if (harness !== 'claude' && !(await accounts.list?.())?.harnesses?.some(row => row?.harness === harness))
        return json(response, 404, { error: 'NOT_FOUND' })
      const result = await accounts.resetLimits(slot, body.observedLimits, harness)
      return json(response, 200, legacyAntigravity ? { ...result, limits: accountWideLimits(result.limits) } : result)
    } catch (error) {
      if (unsupported(error)) return json(response, 404, { error: 'NOT_FOUND' })
      if (reset || login) {
        if (['ACCOUNT_SLOT_INVALID', 'ACCOUNT_LIMIT_RESET_INVALID', 'ACCOUNT_HARNESS_INVALID'].includes(error?.code))
          return json(response, 400, { error: error.code })
        if (reset && (error?.message === 'INVALID_JSON' || error?.message === 'REQUEST_TOO_LARGE'))
          return json(response, 400, { error: 'ACCOUNT_LIMIT_RESET_INVALID' })
      }
      throw error
    }
  }
}
