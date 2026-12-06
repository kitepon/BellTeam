import { json, readJson } from './http-response.mjs'

// Routes for the Claude 1st/2nd accounts (docs/architecture/modules/execution/harness-accounts.md, "Public HTTP").
// An engine without the 'accounts' owner answers EXECUTION_REQUEST_INVALID; that body does not support accounts.
const unsupported = error => error?.code === 'EXECUTION_REQUEST_INVALID'
const resetRoute = /^\/api\/accounts\/(claude|antigravity)\/([^/]+)\/limits\/reset$/u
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

export function createAccountsApi({ accounts, internal }) {
  return async (request, response, url) => {
    const reset = resetRoute.exec(url.pathname)
    const login = loginRoute.exec(url.pathname)
    if (url.pathname !== '/api/accounts' && !reset && !login) return false
    if ((reset || login) && internal) return json(response, 403, { error: 'ACCOUNT_OWNER_REQUIRED' })
    if (typeof accounts?.[reset ? 'resetLimits' : login ? 'removeLogin' : 'list'] !== 'function') return json(response, 404, { error: 'NOT_FOUND' })
    if (request.method !== (reset ? 'POST' : login ? 'DELETE' : 'GET')) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    try {
      if (login) return json(response, 200, await accounts.removeLogin(login[1], login[2]))
      if (!reset) return json(response, 200, await accounts.list())
      const body = await readJson(request, 4096)
      if (!Array.isArray(body?.observedLimits) || Object.keys(body).length !== 1)
        return json(response, 400, { error: 'ACCOUNT_LIMIT_RESET_INVALID' })
      // An older engine ignores the harness argument and would clear the Claude slot of that name: refuse unless it lists antigravity.
      if (reset[1] === 'antigravity' && !(await accounts.list())?.harnesses?.some(row => row?.harness === 'antigravity'))
        return json(response, 404, { error: 'NOT_FOUND' })
      return json(response, 200, await accounts.resetLimits(reset[2], body.observedLimits, reset[1]))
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
