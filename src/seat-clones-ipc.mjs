import { createModuleEndpoint } from './module-ipc.mjs'
import { SEAT_CLONES_PROTOCOL_VERSION, SEAT_CLONES_STATE_COMPATIBILITY, seatClonesObject, validSeatClonesGeneration,
  validateSeatClonesRequest, validateSeatClonesEffect, validateSeatClonesEffectResult, validateSeatClonesControl,
  validateSeatClonesControlResult, validateSeatClonesReady } from './seat-clones-protocol.mjs'

const failure = (code, outcome = 'unknown', status = 503) => Object.assign(new Error(code), { code, outcome, status })
const check = value => { if (!value) throw failure('SEAT_CLONES_IPC_INVALID') }
const acknowledged = value => seatClonesObject(value, ['acknowledged']) && value.acknowledged === true
// A sweep, a fold capture or a stop of many clones runs commands; lease and route calls only touch memory.
const LONG_METHODS = new Set(['tick', 'onCloneTurn', 'foldAck', 'stopAll', 'resumeAll', 'stopBot', 'removeBot', 'dispatch'])
const LONG_MS = 10 * 60_000

// Effects may run outside any root call: a clone launch outlives the dispatch that asked for it.
export function createSeatClonesParentChannel(child, { generation, onEffect }) {
  check(validSeatClonesGeneration(generation) && typeof onEffect === 'function')
  let resolveReady, rejectReady, readySeen = false
  const ready = new Promise((yes, no) => { resolveReady = yes; rejectReady = no }); ready.catch(() => {})
  const fail = () => rejectReady(failure('SEAT_CLONES_IPC_DISCONNECTED'))
  const channel = createModuleEndpoint(child, {
    errorPrefix: 'SEAT_CLONES',
    validateResult: (kind, method, value) => {
      if (kind === 'control') { validateSeatClonesControlResult(method, value); return true }
      check(kind === 'root')
    },
    onDisconnect: fail,
    onRequest: message => {
      if (message.kind === 'control') {
        check(message.method === 'ready' && !readySeen)
        validateSeatClonesReady(message.params)
        readySeen = true
        return () => { resolveReady(message.params); return { acknowledged: true } }
      }
      check(message.kind === 'effect' && message.context?.generation === generation)
      validateSeatClonesEffect(message.method, message.params)
      return async () => {
        try { return { ok: true, value: await onEffect(message.method, message.params) ?? null } }
        catch (error) {
          // The manager decides on code, effect and permanent, which the plain IPC error drops.
          return { ok: false, error: { code: error?.code ?? null, message: String(error?.message ?? ''), effect: error?.effect ?? null,
            permanent: error?.permanent === true, resetAt: error?.resetAt ?? null } }
        }
      }
    },
  })
  return { ready,
    request: (method, params) => {
      try {
        validateSeatClonesRequest(method, params, { generation })
        return channel.call('root', method, params, { generation }, { timeout: LONG_METHODS.has(method) ? LONG_MS : 60000 })
      } catch (error) {
        const rejected = Promise.reject(error); rejected.catch(() => {})
        Object.defineProperty(rejected, 'completion', { value: rejected })
        return rejected
      }
    },
    control: (method, params = {}, timeout = 5000) => {
      validateSeatClonesControl(method, params)
      if (method === 'initialize') check(params.generation === generation)
      return channel.call('control', method, params, null, { timeout })
    },
    reaped: () => { channel.reaped(); fail() },
    dispose: () => { channel.fail(); fail() },
    snapshot: () => channel.snapshot(),
  }
}

export function createSeatClonesChildChannel({ dispatcher, event = process, versionId = process.argv[2] === 'builtin' ? null : process.argv[2] }) {
  let generation = null, accepting = false, orphaned = false, readySent = false, channel
  const orphan = () => {
    if (orphaned) return
    orphaned = true; accepting = false
    const timer = setTimeout(() => { if (event === process) process.exit(1) }, 60000)
    void dispatcher.disconnect().finally(() => { clearTimeout(timer); channel.close() })
  }
  const effect = async (method, params) => {
    const answer = await channel.call('effect', method, params, { generation }, { timeout: LONG_MS })
    validateSeatClonesEffectResult(answer)
    if (answer.ok) return answer.value
    const { code, message, effect: outcome, permanent, resetAt } = answer.error
    throw Object.assign(new Error(message || code || 'SEAT_CLONES_EFFECT_FAILED'), { code: code ?? 'SEAT_CLONES_EFFECT_FAILED',
      ...(outcome ? { effect: outcome } : {}), permanent, ...(resetAt ? { resetAt } : {}) })
  }
  channel = createModuleEndpoint(event, {
    errorPrefix: 'SEAT_CLONES',
    validateResult: (kind, method, value) => kind === 'effect' ? true : kind === 'control' && method === 'ready' && acknowledged(value),
    onDisconnect: orphan,
    afterResponse: async message => {
      if (message.kind !== 'control') return
      if (message.method === 'initialize') await ready()
      if (message.method === 'exit') channel.close()
    },
    onRequest: message => {
      if (message.kind === 'control') {
        validateSeatClonesControl(message.method, message.params)
        if (message.method === 'initialize') { check(generation === null); generation = message.params.generation }
        if (message.method === 'quiesce') accepting = false
        return async () => {
          const value = await dispatcher.control(message.method, message.params, effect)
          if (message.method === 'resume') accepting = true
          return value
        }
      }
      check(message.kind === 'root' && message.context?.generation === generation)
      if (!accepting) throw failure('SEAT_CLONES_NOT_ACCEPTED', 'not_accepted')
      validateSeatClonesRequest(message.method, message.params, message.context)
      // Not serialized here: the manager has its own lock, and lease calls must never wait behind a sweep.
      // Started when the frame arrives, so stopAll and resumeAll keep their call order.
      const done = dispatcher.dispatch(message.method, message.params)
      done.catch(() => {})
      return () => done
    },
  })
  const ready = () => {
    check(!readySent && generation !== null); readySent = true
    return channel.call('control', 'ready', { versionId, protocolVersion: SEAT_CLONES_PROTOCOL_VERSION,
      stateCompatibility: SEAT_CLONES_STATE_COMPATIBILITY }, null, { timeout: 5000 })
  }
  return { ready, close: () => channel.close(), snapshot: () => channel.snapshot() }
}
