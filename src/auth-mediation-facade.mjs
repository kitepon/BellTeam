import { COMMANDS } from './auth-mediation/vendor-contract.mjs'
// Parent side of the auth-mediation child (docs/architecture/modules/runtime/auth-mediation-child.md).
// One root call per request. The facade fills the seat's project root and keeps the established client fallback on controller errors.
const NOT_RUNNING = 'the authentication module is not running'
// A call the IPC never issued because of load: the module is up, so say busy.
const refusal = error => ({ outcome: 'error', error: error?.outcome === 'not_accepted' && /_IPC_(?:TIMEOUT|CAPACITY)$/u.test(error.code) ? 'The module is busy; try again.' : NOT_RUNNING })
const DIRECT_ENTRY_STATUS = new Set(['denied', 'unavailable', 'target_mismatch', 'indeterminate', 'human_required', 'entered', 'verified'])
const clean = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))

function makeCall(controller) {
  return (method, params) => Promise.resolve().then(() => controller.request(method, params)).catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Z_0-9]{1,100}$/u.test(error.code) ? error.code : 'AUTH_MEDIATION_OPERATION_FAILED'
    const requestId = error?.request_id
    const report = { component: 'auth-mediation', method, code }
    if (typeof requestId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(requestId)) report.request_id = requestId
    try { console.error(JSON.stringify(report)) } catch {}
    throw error
  })
}

export function createAuthMediationFacade({ controller, bots }) {
  const call = makeCall(controller)
  const resolve = params => call('resolve', clean(params)).catch(error => {
    // The client uses the same fallback for controller failures other than invalid requests.
    if (error?.code === 'AUTH_MEDIATION_INVALID') return { outcome: 'error', error: 'request invalid' }
    return refusal(error)
  })
  return {
    // T1: the MCP tool. The Bot ID is the one resolveSeatBotId yielded (the caller passes it; no Bot ID travels in the arguments). Fork seats are refused before this call.
    exec: ({ botId, command, args = [], cwd, timeoutSec }) => resolve({ command, args, cwd: cwd ?? bots.projectPath(botId), via: 'mcp', botId, timeoutSec }),
    // T2a / T2b: the sockets. The socket code supplies the peer's cwd (container) or the client's folder (host); the child matches it exactly to a registered root or unit.
    containerSocket: ({ command, args = [], cwd }) => resolve({ command, args, cwd, via: 'container-socket' }),
    hostSocket: ({ command, args = [], cwd, unit }) => resolve({ command, args, cwd, via: 'host-socket', unit: unit ?? cwd }),
    // The container socket sends the peer cwd (the child finds the Bot from the registered roots); the MCP-side callers send a Bot ID. Exactly one of the two.
    admin: ({ botId, cwd, verb, args, program }) => call('admin', clean({ botId, cwd, verb, args, program })).catch(refusal),
    // Key use on a container caller's own socket: the unit is the socket's path (named by the relay). The module uses the key inside itself and answers with the result only.
    keyuse: ({ action, name, data, aad, flags, via, cwd, unit }) => call('keyuse', clean({ action, name, data, aad, flags, via, cwd, unit })).catch(error => error?.code === 'AUTH_MEDIATION_INVALID' ? { outcome: 'error', error: 'request invalid' } : refusal(error)),
    // Mail: the module logs in to the item's SMTP server and sends; only the result comes back.
    mail: params => call('mail', clean(params)).catch(error => error?.code === 'AUTH_MEDIATION_INVALID' ? { outcome: 'error', error: 'request invalid' } : refusal(error)),
    // Gmail: fixed Gmail API calls with the item's OAuth secrets; Google's status and body come back unchanged.
    gmail: params => call('gmail', clean(params)).catch(error => error?.code === 'AUTH_MEDIATION_INVALID' ? { outcome: 'error', error: 'request invalid' } : refusal(error)),
    // Run: the item's fixed command runs inside the module; its bytes travel on the stream socket the relay named (never through this channel).
    run: params => call('run', clean(params)).catch(error => error?.code === 'AUTH_MEDIATION_INVALID' ? { outcome: 'error', error: 'request invalid' } : refusal(error)),
    // Http: the module makes the request with the credential added and returns the response only.
    http: params => call('http', clean(params)).catch(error => error?.code === 'AUTH_MEDIATION_INVALID' ? { outcome: 'error', error: 'request invalid' } : refusal(error)),
    // Yui's vendor keys (yui-vendor-keys.md): every failure is a code. A command that may have left is unknown, never not_sent.
    vendor: params => call('vendor', clean(params)).catch(error => ({ outcome: 'error', code: error?.code === 'AUTH_MEDIATION_INVALID' ? 'refused'
      : !COMMANDS.has(params.action) ? 'unavailable' : error?.outcome === 'not_accepted' ? 'not_sent' : 'unknown' })),
    // Private provider ingress (src/auth-mediation-provider-ingress.mjs): opaque records for the child's F26 session; providerOpen stays pending for the session.
    providerOpen: ({ handle }) => call('provider-open', { handle }),
    providerData: ({ handle, bytes }) => call('provider-data', { handle, bytes }),
    providerClose: ({ handle }) => call('provider-close', { handle }),
    // F26 direct entry (status only): a failure before the child accepted the call is unavailable; after dispatch a lost reply is indeterminate (the credential may have been released). Never retried.
    directEntry: ({ botId, device, account, field }) => call('direct-entry', { device, account, field, botId, via: 'mcp' }).then(
      result => ({ status: DIRECT_ENTRY_STATUS.has(result?.status) ? result.status : 'indeterminate' }),
      error => ({ status: error?.outcome === 'not_accepted' ? 'unavailable' : 'indeterminate' })),
    status: () => call('status', {}).catch(() => ({ state: 'unavailable' })),
  }
}

// Parent-only port for the retention run's `audit` data owner (README "Retention archive port"); not on the facade a seat path receives.
export function createAuthMediationRetention({ controller }) {
  const call = makeCall(controller)
  return {
    list: () => call('retention.list', {}),
    read: ({ item_id, offset, name }) => call('retention.read', clean({ item_id, offset, name })),
    archived: ({ item_id, name, bytes }) => call('retention.archived', { item_id, name, bytes }),
  }
}

// Parent-only port for the built-in browser's Google auto-login (docs/architecture/modules/integration/README.md "Built-in browser auto-login wiring"). It is a separate object on purpose:
// the facade above is what the MCP tools, the caller sockets and the relay receive, so nothing on a seat path can reach this method. Only application-services hands it to the browser service.
export function createAuthMediationBrowserLogin({ controller }) {
  const call = makeCall(controller)
  return { browserLogin: ({ item, origin }) => call('browserLogin.acquire', { item, origin }) }
}

// Parent-only port for the diagram gate's private fetch (auth-mediation README F30): it answers with a raw token, so it is handed to the Lattice effect diagrams.credential alone.
export function createAuthMediationRepoRead({ controller }) {
  const call = makeCall(controller)
  return { repoRead: ({ repository }) => call('repoRead.acquire', { repository }) }
}

// Parent-only port for an OpenCode credit seat (auth-mediation README F31): it answers with the raw Gemini API key, so only the execution launch gets it.
// Nothing is cached; a module release without the method, or an unreachable child, is the outcome 'error'.
export function createAuthMediationGeminiKey({ controller }) {
  const call = makeCall(controller)
  return { geminiKey: () => call('geminiKey.acquire', {}).catch(() => ({ ok: false, outcome: 'error' })) }
}

// Parent-only port for browser_sign_in (auth-mediation README F29): the login of the Bot the body authenticated, under that Bot's own grant. Handed to the browser service alone.
export function createAuthMediationSeatBrowserLogin({ controller }) {
  const call = makeCall(controller)
  return { seatBrowserLogin: ({ botId, item, origin }) => call('browserLogin.acquireForBot', { botId, item, origin }) }
}
