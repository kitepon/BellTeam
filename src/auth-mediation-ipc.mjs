import { createModuleEndpoint } from './module-ipc.mjs'
import { queueStore } from './auth-mediation/queue-store.mjs'
import { AUTH_MEDIATION_STATE_COMPATIBILITY, AUTH_MEDIATION_PROTOCOL_VERSION, validAuthMediationGeneration, authMediationError, authMediationObject,
  validateAuthMediationRequest, validateAuthMediationEffect, validateAuthMediationEffectResult, validateAuthMediationControl,
  validateAuthMediationControlResult, validateAuthMediationReady, validateAuthMediationResult, authMediationWireError, HTTP_LINE_CEILING, HTTP_ANSWER_SECONDS } from './auth-mediation-protocol.mjs'

// An http call carries a base64 body in and a base64 body out: the business payload ceiling of this module's IPC is the one http line ceiling (protocol file).
const PAYLOAD_LIMIT = HTTP_LINE_CEILING

const failure = (code, outcome = 'unknown', status = 503) => Object.assign(new Error(code), { code, outcome, status })
const check = value => { if (!value) throw failure('AUTH_MEDIATION_IPC_INVALID') }
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no }); promise.catch(() => {})
  return { promise, resolve, reject }
}
const acknowledged = value => authMediationObject(value, ['acknowledged']) && value.acknowledged === true

// A root call may legitimately last as long as the MCP run it carries (timeoutSec) plus the runner's own start and stop; every other call stays short.
// direct-entry waits for the provider (up to the reservation's 120 s); provider-open lives as long as its session (F26 closes an idle one after 150 s).
const WAITS = new Set(['direct-entry', 'provider-open', 'provider-data', 'provider-close'])
const LONG = { 'direct-entry': 150000, 'provider-open': 200000, http: HTTP_ANSWER_SECONDS * 1000 } // http: no fixed total deadline (protocol file); the child bounds a silent upstream
export const authMediationRootTimeout = (method, params) => LONG[method] ?? (method === 'resolve' && params?.via === 'mcp' ? ((params.timeoutSec ?? 600) * 1000) + 30000 : 60000)
// The only effect that waits on a command is seat.run, which already carries its own deadline (timeoutMs).
const MAX_QUEUED = 256 // accepted root calls (running + waiting); beyond it the call is refused at once
export const authMediationEffectTimeout = (method, params) => method === 'seat.run' ? params.timeoutMs + 20000 : 30000

export function createAuthMediationParentChannel(child, { generation, onEffect }) {
  check(validAuthMediationGeneration(generation) && typeof onEffect === 'function')
  const ready = deferred()
  let readySeen = false, channel
  const fail = () => ready.reject(failure('AUTH_MEDIATION_IPC_DISCONNECTED'))
  channel = createModuleEndpoint(child, {
    errorPrefix: 'AUTH_MEDIATION', payloadLimit: PAYLOAD_LIMIT,
    validateResult: (kind, method, value) => {
      if (kind === 'control') { validateAuthMediationControlResult(method, value); return true }
      check(kind === 'root')
      validateAuthMediationResult(method, value)
    },
    onDisconnect: fail,
    onRequest: message => {
      if (message.kind === 'control') {
        check(message.method === 'ready' && !readySeen)
        validateAuthMediationReady(message.params)
        readySeen = true
        return () => { ready.resolve(message.params); return { acknowledged: true } }
      }
      // An effect is valid only inside a root call that is still pending on this channel.
      check(message.kind === 'effect' && authMediationObject(message.context, ['operation']) && channel.pending.get(message.context.operation)?.kind === 'root')
      validateAuthMediationEffect(message.method, message.params)
      return async () => {
        try {
          const value = await onEffect(message.method, message.params)
          validateAuthMediationEffectResult(message.method, value)
          return value
        } catch { throw authMediationError('AUTH_MEDIATION_EFFECT_FAILED', 503) }
      }
    },
  })
  return { ready: ready.promise,
    request: (method, params) => {
      try {
        validateAuthMediationRequest(method, params, { generation })
        return channel.call('root', method, params, { generation }, { timeout: authMediationRootTimeout(method, params) })
      } catch (error) {
        const rejected = Promise.reject(error); rejected.catch(() => {})
        Object.defineProperty(rejected, 'completion', { value: rejected })
        return rejected
      }
    },
    control: (method, params = {}, timeout = 5000) => {
      validateAuthMediationControl(method, params)
      if (method === 'initialize') check(params.generation === generation)
      return channel.call('control', method, params, null, { timeout })
    },
    reaped: () => { channel.reaped(); fail() },
    dispose: () => { channel.fail(); fail() },
    snapshot: () => channel.snapshot(),
  }
}

// Root calls run at most `limit` side by side; the rest wait in order. A burst (the top of the hour: many agent clients at once) is queued, never refused as "not running".
export function createSlots(limit) {
  let busy = 0; const queue = []
  return { acquire: () => busy < limit ? (busy++, Promise.resolve()) : new Promise(resolve => queue.push(resolve)),
    release: () => { const next = queue.shift(); if (next) next(); else busy-- } }
}

export function createAuthMediationChildChannel({ dispatcher, event = process, versionId = process.argv[2] === 'builtin' ? null : process.argv[2] }) {
  let generation = null, accepting = false, quiesced = false, epoch = 0, orphaned = false, readySent = false, channel
  const active = new Set(), slots = createSlots(8)
  const drain = async () => { while (active.size) await Promise.allSettled([...active]) }
  const close = () => channel.close()
  const orphan = () => {
    if (orphaned) return
    orphaned = true; accepting = false; epoch++
    const timer = setTimeout(() => { if (event === process) process.exit(1) }, 60000)
    void dispatcher.disconnect().then(drain).catch(() => { if (event === process) process.exitCode = 1 })
      .finally(() => { clearTimeout(timer); channel.close() })
  }
  channel = createModuleEndpoint(event, {
    errorPrefix: 'AUTH_MEDIATION', payloadLimit: PAYLOAD_LIMIT,
    validateResult: (kind, method, value) => kind === 'effect' ? (validateAuthMediationEffectResult(method, value), true)
      : kind === 'control' && method === 'ready' && acknowledged(value),
    onDisconnect: orphan,
    afterResponse: async message => {
      if (message.kind !== 'control') return
      if (message.method === 'initialize') await ready()
      if (message.method === 'exit') close()
    },
    onRequest: message => {
      if (message.kind === 'control') {
        validateAuthMediationControl(message.method, message.params)
        if (message.method === 'initialize') {
          check(generation === null); generation = message.params.generation
        }
        const current = message.method === 'resume' ? ++epoch : epoch
        if (message.method === 'quiesce') accepting = false
        return async () => {
          if (message.method === 'quiesce') {
            await drain()
            if (current !== epoch) return { quiesced: false }
          }
          if (message.method === 'exit') check(quiesced && active.size === 0)
          const value = await dispatcher.control(message.method, message.params)
          if (message.method === 'resume') { accepting = true; quiesced = false }
          if (message.method === 'quiesce' && current === epoch) quiesced = value.quiesced === true
          return value
        }
      }
      check(message.kind === 'root' && message.context?.generation === generation)
      if (!accepting || active.size >= MAX_QUEUED) throw failure('AUTH_MEDIATION_NOT_ACCEPTED', 'not_accepted')
      dispatcher.validateRequest(message.method, message.params, message.context)
      quiesced = false
      const done = deferred(); active.add(done.promise)
      // Root calls run side by side (at most 8, more wait in order; MAX_QUEUED accepted in all): a long MCP run must not hold up the socket callers. Each may call the parent's providers only through this bound effect.
      // shortcut: concurrent admin verbs are serialized inside the service, other calls share only the item cache and the append-only audit.

      const effect = async (method, params) => {
        const value = await channel.call('effect', method, params, { operation: message.id }, { timeout: authMediationEffectTimeout(method, params) })
        validateAuthMediationEffectResult(method, value)
        return value
      }
      const run = async () => {
        const queued = Date.now(), held = !WAITS.has(message.method); if (held) await slots.acquire() // waiting on the provider holds no run slot: the provider's own data calls must always get in
        try {
          return await queueStore.run({ wait_ms: Date.now() - queued }, () => dispatcher.dispatch(message.method, message.params, message.context, effect))
        } catch (error) { throw Object.assign(new Error('AUTH_MEDIATION_OPERATION_FAILED'), authMediationWireError(error, 'unknown')) } finally { if (held) slots.release() }
      }
      run.finish = () => { active.delete(done.promise); done.resolve() }
      return run
    },
  })
  const ready = () => {
    check(!readySent && generation !== null); readySent = true
    return channel.call('control', 'ready', { versionId, protocolVersion: AUTH_MEDIATION_PROTOCOL_VERSION,
      stateCompatibility: AUTH_MEDIATION_STATE_COMPATIBILITY }, null, { timeout: 5000 })
  }
  return { ready, close, snapshot: () => channel.snapshot() }
}