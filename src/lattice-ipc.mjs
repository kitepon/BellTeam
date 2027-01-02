import { createModuleEndpoint } from './module-ipc.mjs'
import { LATTICE_STATE_COMPATIBILITY, LATTICE_PROTOCOL_VERSION, validLatticeGeneration, latticeError, latticeObject,
  validateLatticeRequest, validateLatticeEffect, validateLatticeEffectResult, validateLatticeControl,
  validateLatticeControlResult, validateLatticeReady, validateLatticeResult, latticeWireError, latticeRunReads, latticeRunCancels, latticeCancelled, latticeWriteLane, LATTICE_READ_METHODS } from './lattice-protocol.mjs'

const failure = (code, outcome = 'unknown', status = 503) => Object.assign(new Error(code), { code, outcome, status })
const check = value => { if (!value) throw failure('LATTICE_IPC_INVALID') }
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no }); promise.catch(() => {})
  return { promise, resolve, reject }
}
const READS = new Set(LATTICE_READ_METHODS)
const passed = new Map([['LATTICE_DECISIONS_REFUSED', 409], ['LATTICE_DECISIONS_GONE', 404], ['LATTICE_DECISIONS_UNAVAILABLE', 503]])
const acknowledged = value => latticeObject(value, ['acknowledged']) && value.acknowledged === true

// nudge holds the sweep's clone dispatch, which starts tasks before it answers: an effect is only accepted while its root call is pending.
const LONG_CALLS = Object.freeze({ run: 70000, 'tasks.start': 70000, 'tasks.release': 70000, nudge: 5 * 60_000, 'retention.list': 70000, 'retention.export': 31 * 60_000, 'retention.remove': 11 * 60_000, 'diagrams.read': 195_000, 'diagrams.build': 195_000 })
export function createLatticeParentChannel(child, { generation, onEffect }) {
  check(validLatticeGeneration(generation) && typeof onEffect === 'function')
  const ready = deferred()
  let readySeen = false, channel
  const releases = new Map()
  const fail = () => ready.reject(failure('LATTICE_IPC_DISCONNECTED'))
  channel = createModuleEndpoint(child, {
    errorPrefix: 'LATTICE',
    validateResult: (kind, method, value) => {
      if (kind === 'control') { validateLatticeControlResult(method, value); return true }
      check(kind === 'root')
      validateLatticeResult(method, value)
    },
    onDisconnect: fail,
    onRequest: message => {
      if (message.kind === 'control') {
        check(message.method === 'ready' && !readySeen)
        validateLatticeReady(message.params)
        readySeen = true
        return () => { ready.resolve(message.params); return { acknowledged: true } }
      }
      // An effect is valid only inside a root call that is still pending on this channel.
      check(message.kind === 'effect' && latticeObject(message.context, ['operation']) && channel.pending.get(message.context.operation)?.kind === 'root')
      validateLatticeEffect(message.method, message.params)
      // Answered here: it is about this channel's own write lane, never the body.
      if (message.method === 'lane.release') return () => { releases.get(message.context.operation)?.(); return {} }
      return async () => {
        try {
          const value = await onEffect(message.method, message.params)
          validateLatticeEffectResult(message.method, value)
          return value
        } catch (error) {
          // The child needs refused (skip one Owner card) apart from unavailable (end the tick); nothing else leaks (README L18).
          throw passed.has(error?.code) ? latticeError(error.code, passed.get(error.code)) : latticeError('LATTICE_EFFECT_FAILED', 503)
        }
      }
    },
  })
  return { ready: ready.promise,
    request: (method, params, { signal } = {}) => {
      try {
        validateLatticeRequest(method, params, { generation })
        // run may spend a 60 s CLI budget plus setup, so it outlives the default root timeout.
        // README L31: each outlives the child's CLI limit for it.
        const timeout = LONG_CALLS[method] ?? 60000
        const cancellable = signal && (method === 'diagrams.read' || (method === 'run' && latticeRunCancels(params)))
        if (cancellable && signal.aborted) {
          const done = Promise.resolve(latticeCancelled())
          return Object.defineProperty(done.then(value => value), 'completion', { value: done })
        }
        let id
        const released = deferred()
        const context = callId => { id = callId; releases.set(callId, released.resolve); return { generation } }
        // laneFree: the child released the write lane, or the call is over (an older child never releases).
        const track = root => {
          const forget = () => releases.delete(id)
          root.completion.then(forget, forget)
          const laneFree = Promise.race([released.promise, root.completion]); laneFree.catch(() => {})
          return Object.defineProperty(root, 'laneFree', { value: laneFree })
        }
        if (!cancellable) return track(channel.call('root', method, params, context, { timeout }))
        // Best effort: a child of the previous version refuses the unknown control and the run finishes as before.
        const cancel = () => { channel.call('control', 'cancel', { id }, null, { timeout: 5000 }).catch(() => {}) }
        // The id exists only once the call is issued (it may wait for a root slot), and the cancel frame must follow the call's own.
        const root = channel.call('root', method, params, context, { timeout,
          beforeSend: () => { if (signal.aborted) queueMicrotask(cancel); else signal.addEventListener('abort', cancel, { once: true }) } })
        const unlisten = () => signal.removeEventListener('abort', cancel)
        root.completion.then(unlisten, unlisten)
        return track(root)
      } catch (error) {
        const rejected = Promise.reject(error); rejected.catch(() => {})
        Object.defineProperty(rejected, 'completion', { value: rejected })
        return rejected
      }
    },
    control: (method, params = {}, timeout = 5000) => {
      validateLatticeControl(method, params)
      if (method === 'initialize') check(params.generation === generation)
      return channel.call('control', method, params, null, { timeout })
    },
    reaped: () => { channel.reaped(); fail() },
    dispose: () => { channel.fail(); fail() },
    snapshot: () => channel.snapshot(),
  }
}

export function createLatticeChildChannel({ dispatcher, event = process, versionId = process.argv[2] === 'builtin' ? null : process.argv[2] }) {
  let generation = null, accepting = false, quiesced = false, epoch = 0, orphaned = false, readySent = false, channel
  const lanes = new Map(), active = new Set(), readRuns = new Map()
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
    errorPrefix: 'LATTICE',
    validateResult: (kind, method, value) => kind === 'effect' ? (validateLatticeEffectResult(method, value), true)
      : kind === 'control' && method === 'ready' && acknowledged(value),
    onDisconnect: orphan,
    afterResponse: async message => {
      if (message.kind !== 'control') return
      if (message.method === 'initialize') await ready()
      if (message.method === 'exit') close()
    },
    onRequest: message => {
      if (message.kind === 'control') {
        validateLatticeControl(message.method, message.params)
        // Answered beside everything else, also while quiescing: it only shortens the drain.
        if (message.method === 'cancel') {
          const controller = readRuns.get(message.params.id)
          controller?.abort(latticeError('LATTICE_CANCELLED', 499))
          return () => ({ cancelled: !!controller })
        }
        if (message.method === 'initialize') {
          check(generation === null); generation = message.params.generation
        }
        const current = message.method === 'resume' ? ++epoch : epoch
        if (message.method === 'quiesce') accepting = false
        return async () => {
          if (message.method === 'quiesce') {
            await Promise.all([dispatcher.stopListRefresh?.(), drain()])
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
      // No count cap: callers beyond the 64 root slots already wait in module-ipc; CLI children are not gated (lattice-child.md, CHILD_NOT_ACCEPTED).
      if (!accepting) throw failure('LATTICE_NOT_ACCEPTED', 'not_accepted')
      dispatcher.validateRequest(message.method, message.params, message.context)
      quiesced = false
      // Writes of one lane run one at a time in arrival order, lanes beside each other; reads never wait behind a write (README L3; incident 2026-11-14:
      // a ~40 s `todo add` on a large plan held every list and chart read; f20: and every write of every other chart). Each call reaches the parent only through its bound effect.
      const write = !(READS.has(message.method) || (message.method === 'run' && latticeRunReads(message.params))), done = deferred(), lane = write ? latticeWriteLane(message.method, message.params) : null, before = write ? lanes.get(lane) : null
      // The lane frees when the core releases it (lane.release) or the call ends; the drain still waits for `done`.
      const freed = deferred()
      if (write) lanes.set(lane, freed.promise)
      active.add(done.promise)
      // Only a read gets a controller, so a write cannot be cancelled whatever the parent sends.
      const controller = message.method === 'diagrams.read' || (message.method === 'run' && latticeRunCancels(message.params)) ? new AbortController() : null
      if (controller) readRuns.set(message.id, controller)
      const effect = async (method, params) => {
        if (method === 'lane.release') freed.resolve()
        const value = await channel.call('effect', method, params, { operation: message.id }, { timeout: method === 'clones.dispatch' ? 120_000 : 30000 })
        validateLatticeEffectResult(method, value)
        return value
      }
      const run = async () => {
        try {
          if (before) await before
          const value = await dispatcher.dispatch(message.method, message.params, message.context, effect, controller?.signal)
          return controller?.signal.aborted ? latticeCancelled() : value
        } catch (error) {
          if (controller?.signal.aborted) return latticeCancelled()
          throw Object.assign(new Error('LATTICE_OPERATION_FAILED'), latticeWireError(error, 'unknown')) }
      }
      run.finish = () => { readRuns.delete(message.id); active.delete(done.promise); if (lanes.get(lane) === freed.promise) lanes.delete(lane); freed.resolve(); done.resolve() }
      return run
    },
  })
  const ready = () => {
    check(!readySent && generation !== null); readySent = true
    return channel.call('control', 'ready', { versionId, protocolVersion: LATTICE_PROTOCOL_VERSION,
      stateCompatibility: LATTICE_STATE_COMPATIBILITY }, null, { timeout: 5000 })
  }
  return { ready, close, snapshot: () => channel.snapshot() }
}
