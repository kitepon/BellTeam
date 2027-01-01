import callMachine from './module-ipc-call.machine.json' with { type: 'json' }

// The state after the event, or undefined when the machine has no such transition.
const callState = (state, event) => callMachine.states[state].on?.[event]?.target
export const MODULE_PAYLOAD_LIMIT = 16 * 1024 * 1024
export const MODULE_ENVELOPE_LIMIT = 64 * 1024
export const MODULE_BUFFER_LIMIT = 64 * 1024 * 1024
// 部品ごとの同時処理数。溜める量はMODULE_BUFFER_LIMITが抑えるので、件数はUIの同時読取りを妨げない大きさにする。
export const MODULE_CONCURRENCY = 64
const MEMBERS_PAYLOAD_LIMIT = MODULE_PAYLOAD_LIMIT, MEMBERS_ENVELOPE_LIMIT = MODULE_ENVELOPE_LIMIT, MEMBERS_BUFFER_LIMIT = MODULE_BUFFER_LIMIT
const lanes = new Set(['root', 'effect', 'callback', 'projection', 'diagnostic', 'control'])
const business = kind => ['root', 'effect', 'callback', 'projection'].includes(kind)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keys = (value, names) => object(value) && Object.keys(value).sort().join(',') === names.split(',').sort().join(',')
const idValid = value => Number.isSafeInteger(value) && value > 0
const codeValid = value => typeof value === 'string' && /^[A-Z_0-9]{1,100}$/.test(value)
const safeError = (error, outcome) => ({ code: codeValid(error?.code) ? error.code : 'MODULE_OPERATION_FAILED',
  outcome, status: Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 503 })
const validError = value => keys(value, 'code,outcome,status') && codeValid(value.code)
  && ['unknown', 'not_accepted'].includes(value.outcome) && Number.isInteger(value.status) && value.status >= 400 && value.status <= 599
const size = value => { try { return Buffer.byteLength(JSON.stringify(value)) } catch { return Infinity } }
// The exact bytes of a frame whose payload (`params` or `value`) is already measured: the envelope is written out without it.
// A payload is then written out once per side to be measured, not once per check (a call and its result were 11 times).
export const moduleFrameBytes = (message, key, bytes) => size({ ...message, [key]: undefined }) + bytes + key.length + 4

// These credits cover unsent frames and received frames waiting to enter a dispatcher.
export function createModuleEndpoint(endpoint, { validateResult, onRequest, onDisconnect, afterResponse = async () => {},
  afterResult, streamed = false, errorPrefix = 'MODULE', statusCodes, payloadLimit = MODULE_PAYLOAD_LIMIT }) {
  // Per-endpoint business payload ceiling: the one in-memory ceiling of an endpoint that carries a whole image (auth-mediation http op, 100 MiB as base64): protects the body parent from out-of-memory (INC-OOM 2026-11-10).
  // The default keeps every other module as it was; the queued-bytes credit grows by one extra full request and one extra reply, for this endpoint only.
  if (!Number.isSafeInteger(payloadLimit) || payloadLimit < MODULE_PAYLOAD_LIMIT) throw new Error('MODULE_PAYLOAD_LIMIT_INVALID')
  const MEMBERS_PAYLOAD_LIMIT = payloadLimit, MEMBERS_BUFFER_LIMIT = MODULE_BUFFER_LIMIT + 2 * (payloadLimit - MODULE_PAYLOAD_LIMIT)
  // Root frames stop here so that frames which cannot wait (effect results, callbacks, root results) still find room for one.
  const ROOT_BUFFER_LIMIT = MEMBERS_BUFFER_LIMIT - (MODULE_PAYLOAD_LIMIT + MODULE_ENVELOPE_LIMIT)
  const membersError = (code, outcome = 'unknown', status = 503) => Object.assign(new Error(code.replace(/^MEMBERS/u, errorPrefix)), { code: code.replace(/^MEMBERS/u, errorPrefix), outcome, status })
  const check = (value, code = 'MEMBERS_IPC_INVALID') => { if (!value) throw membersError(code, 'not_accepted') }
  let sequence = 0, incoming = 0, dead = false, queued = 0, controlQueued = 0
  const pending = new Map(), running = new Set(), settling = new Set(), waiting = [], replies = []
  const safeWireError = (error, outcome) => { const value = safeError(error, outcome); if (value.code === 'MODULE_OPERATION_FAILED') value.code = `${errorPrefix}_OPERATION_FAILED`; if (statusCodes && !statusCodes.includes(value.status)) value.status = 503; return value }
  const counts = { root: 0, effect: 0, callback: 0, projection: 0, diagnostic: 0, control: 0 }
  const reserve = (kind, bytes) => {
    const large = business(kind)
    check(Number.isFinite(bytes) && bytes <= (large ? MEMBERS_PAYLOAD_LIMIT + MEMBERS_ENVELOPE_LIMIT : MEMBERS_ENVELOPE_LIMIT), 'MEMBERS_IPC_MESSAGE_LIMIT')
    check((large ? queued : controlQueued) + bytes <= (large ? MEMBERS_BUFFER_LIMIT : 1024 * 1024), 'MEMBERS_IPC_CAPACITY')
    if (large) queued += bytes; else controlQueued += bytes
    let held = true
    return () => {
      if (!held) return
      held = false
      if (!large) { controlQueued -= bytes; return }
      queued -= bytes
      // Never pump from inside a release: issue() releases its own pre-check before the call is counted.
      wake()
    }
  }
  const send = (message, bytes) => new Promise((resolve, reject) => {
    let release
    try {
      check(!dead && endpoint.connected, 'MEMBERS_IPC_DISCONNECTED')
      release = reserve(message.kind ?? 'control', bytes ?? size(message))
      endpoint.send(message, error => { release(); error ? reject(membersError('MEMBERS_IPC_SEND_FAILED')) : resolve() })
    } catch (error) { release?.(); reject(error) }
  })
  // The final frame of a root (success or error) waits for room in FIFO order: the work is done, and a dropped reply would keep the caller's root place for good.
  // The envelope of headroom is left for the small frames that cannot wait.
  const replyFits = bytes => queued + bytes + MEMBERS_ENVELOPE_LIMIT <= MEMBERS_BUFFER_LIMIT
  const sendResult = (frame, bytes) => {
    if (frame.kind !== 'root' || dead || !endpoint.connected) return send(frame, bytes)
    bytes ??= size(frame)
    if (!replies.length && replyFits(bytes)) return send(frame, bytes)
    return new Promise((resolve, reject) => replies.push({ frame, bytes, resolve, reject }))
  }
  const errorReply = (message, error, outcome) => sendResult({ type: 'result', kind: message.kind, id: message.id,
    ok: false, error: safeWireError(error, outcome) }).catch(() => {})
  const fail = () => {
    if (dead) return
    dead = true
    for (const reply of replies.splice(0)) reply.reject(membersError('MEMBERS_IPC_DISCONNECTED'))
    for (const entry of waiting.splice(0)) entry.reject(membersError('MEMBERS_IPC_DISCONNECTED', 'not_accepted'))
    for (const task of pending.values()) task.reject(membersError('MEMBERS_IPC_DISCONNECTED'))
    onDisconnect?.()
  }
  const protocolFailure = () => { fail(); if (endpoint.connected) endpoint.disconnect() }
  // root calls beyond MODULE_CONCURRENCY or the byte budget wait in FIFO order instead of failing; every exit that frees a slot or bytes, or removes a waiter, pumps.
  const fits = bytes => queued + bytes + MEMBERS_ENVELOPE_LIMIT <= ROOT_BUFFER_LIMIT
  const pump = () => {
    while (!dead && replies.length && replyFits(replies[0].bytes)) {
      const { frame, bytes, resolve, reject } = replies.shift()
      send(frame, bytes).then(resolve, reject)
    }
    while (!dead && !replies.length && waiting.length && counts.root < MODULE_CONCURRENCY && fits(waiting[0].bytes)) waiting.shift().start()
  }
  const wake = () => { if (waiting.length || replies.length) setImmediate(pump) }
  // The next waiter is issued one turn later so the peer has also freed the slot it just answered from.
  const freeSlot = kind => { counts[kind]--; if (kind === 'root') wake() }
  const call = (kind, method, params, context, { timeout = 60000, beforeSend } = {}) => {
    let complete, incomplete, resolve, reject
    const completion = new Promise((yes, no) => { complete = yes; incomplete = no }); completion.catch(() => {})
    const result = new Promise((yes, no) => { resolve = yes; reject = no })
    Object.defineProperty(result, 'completion', { value: completion })
    const limit = business(kind) ? kind === 'projection' ? 1 : MODULE_CONCURRENCY : 16
    let id, task
    let bytes
    const admissible = () => {
      check(lanes.has(kind) && !dead && endpoint.connected, 'MEMBERS_IPC_DISCONNECTED')
      // Stringified once per call: a waiting head is re-checked on every flush.
      bytes ??= size(params)
      check(object(params) && bytes <= (business(kind) ? MEMBERS_PAYLOAD_LIMIT : MEMBERS_ENVELOPE_LIMIT), 'MEMBERS_IPC_MESSAGE_LIMIT')
    }
    const issue = remaining => {
    try {
      admissible()
      check(counts[kind] < limit, 'MEMBERS_IPC_CAPACITY')
      check(sequence < Number.MAX_SAFE_INTEGER, 'MEMBERS_IPC_SEQUENCE')
      id = ++sequence
      if (typeof context === 'function') context = context(id)
      const message = { type: 'call', kind, id, method, params, ...(context ? { context } : {}) }
      const total = moduleFrameBytes(message, 'params', bytes)
      check(total - bytes <= MEMBERS_ENVELOPE_LIMIT, 'MEMBERS_IPC_MESSAGE_LIMIT')
      // Reserve before exposing acceptance: a rejected frame has never been attempted.
      const release = reserve(kind, total); release()
      task = { id, kind, method, context, state: callMachine.initial, resolve, reject, complete, incomplete }
      counts[kind]++; pending.set(id, task)
      task.deadline = setTimeout(() => reject(membersError('MEMBERS_IPC_TIMEOUT')), remaining)
      beforeSend?.(completion, context)
      void send(message, total).catch(error => reject(membersError(error.code)))
    } catch (error) {
      if (task) { task.state = callState(task.state, 'ISSUE_FAILED'); clearTimeout(task.deadline); pending.delete(id); freeSlot(kind) }
      reject(error); incomplete(error)
    }
    }
    if (kind !== 'root') { issue(timeout); return result }
    try { admissible() } catch (error) { reject(error); incomplete(error); return result }
    if (!waiting.length && !replies.length && counts.root < limit && fits(bytes)) { issue(timeout); return result }
    // The caller's deadline counts from this call, so a long wait shortens the time left once issued; a call still waiting at the deadline never reached the peer.
    const deadline = Date.now() + timeout
    const entry = { bytes, start: () => { clearTimeout(entry.timer); issue(Math.max(1, deadline - Date.now())) },
      reject: error => { clearTimeout(entry.timer); reject(error); incomplete(error) } }
    entry.timer = setTimeout(() => { waiting.splice(waiting.indexOf(entry), 1); entry.reject(membersError('MEMBERS_IPC_TIMEOUT', 'not_accepted')); wake() }, timeout)
    waiting.push(entry)
    return result
  }
  endpoint.on('message', message => {
    if (streamed && ['open', 'data', 'credit', 'end', 'closed', 'abort', 'rejected', 'control'].includes(message?.type)) return
    try {
      check(object(message) && lanes.has(message.kind))
      // null = the frame has no payload key, or an undefined one, which only the whole frame can measure.
      const payload = message.type === 'call' ? 'params' : message.type === 'result' && message.ok === true ? 'value' : null
      const payloadBytes = payload && message[payload] !== undefined ? size(message[payload]) : null
      const total = payloadBytes === null ? size(message) : moduleFrameBytes(message, payload, payloadBytes)
      check(total <= (business(message.kind) ? MEMBERS_PAYLOAD_LIMIT + MEMBERS_ENVELOPE_LIMIT : MEMBERS_ENVELOPE_LIMIT))
      if (message.type === 'accepted' || message.type === 'result') {
        const task = pending.get(message.id)
        check(task && task.kind === message.kind && callState(task.state, 'RESULT'))
        if (message.type === 'accepted') {
          check(keys(message, 'type,kind,id') && callState(task.state, 'ACCEPT'))
          task.state = callState(task.state, 'ACCEPT'); return
        }
        check(typeof message.ok === 'boolean' && keys(message, message.ok ? 'type,kind,id,ok,value' : 'type,kind,id,ok,error'))
        check(message.ok ? task.state === 'accepted' : validError(message.error) && (!statusCodes || statusCodes.includes(message.error.status))
          && !(task.state === 'accepted' && message.error.outcome === 'not_accepted'))
        let unreadable = null
        if (message.ok) {
          check(payloadBytes !== null && payloadBytes <= (business(task.kind) ? MEMBERS_PAYLOAD_LIMIT : MEMBERS_ENVELOPE_LIMIT))
          // a399: a well-framed result this side cannot read fails that call only; the two halves ship apart, the channel stays.
          try { if (validateResult(task.kind, task.method, message.value) === false) throw null }
          catch (error) { unreadable = Object.assign(membersError(error?.code ?? 'MEMBERS_RESULT_INVALID'), { status: error?.status ?? 503 }) }
        }
        clearTimeout(task.deadline)
        task.state = callState(task.state, 'RESULT')
        const finish = error => {
          if (!pending.delete(message.id)) return
          task.state = callState(task.state, 'SETTLED')
          freeSlot(task.kind)
          if (error) task.incomplete(error); else task.complete(message.value)
        }
        if (unreadable) { task.reject(unreadable); finish(unreadable) }
        else if (message.ok) {
          const body = afterResult?.(task, message.value)
          task.resolve(message.value)
          if (body === undefined) finish()
          else {
            const completion = Promise.resolve(body).then(() => { if (!dead) finish() }, () => { protocolFailure() })
            settling.add(completion)
            void completion.finally(() => settling.delete(completion))
          }
        } else {
          const error = Object.assign(new Error(message.error.code), message.error)
          task.reject(error); finish(error)
        }
        return
      }
      check(message.type === 'call' && idValid(message.id) && message.id > incoming)
      check(keys(message, business(message.kind) && message.kind !== 'projection' ? 'type,kind,id,method,params,context'
        : message.kind === 'projection' ? 'type,kind,id,method,params,context' : 'type,kind,id,method,params'))
      incoming = message.id
      check(object(message.params) && payloadBytes <= (business(message.kind) ? MEMBERS_PAYLOAD_LIMIT : MEMBERS_ENVELOPE_LIMIT))
      let release
      try { release = reserve(message.kind, total) }
      catch (error) { void errorReply(message, error, 'not_accepted'); return }
      let operation
      try { operation = onRequest(message) }
      catch (error) { release(); void errorReply(message, error, 'not_accepted'); return }
      const task = (async () => {
        try {
          await send({ type: 'accepted', kind: message.kind, id: message.id })
          let value
          try { value = operation(); release(); value = await value }
          catch (error) { release(); await errorReply(message, error, 'unknown'); return }
          const frame = { type: 'result', kind: message.kind, id: message.id, ok: true, value: value ?? null }, bytes = size(frame.value)
          check(bytes <= (business(message.kind) ? MEMBERS_PAYLOAD_LIMIT : MEMBERS_ENVELOPE_LIMIT), 'MEMBERS_IPC_MESSAGE_LIMIT')
          await sendResult(frame, moduleFrameBytes(frame, 'value', bytes))
          await afterResponse(message, value)
        } finally { release(); operation.finish?.() }
      })()
      running.add(task)
      void task.catch(error => errorReply(message, error, 'unknown')).finally(() => running.delete(task))
    } catch { protocolFailure() }
  })
  endpoint.on('disconnect', fail)
  endpoint.on('error', fail)
  return { call, pending, counts, running, send, fail,
    drainIncoming: async () => {
      while (running.size || settling.size) await Promise.allSettled([...running, ...settling])
    },
    // Only the OS/stdio barrier may terminate completions after IPC loss.
    reaped: () => {
      fail()
      for (const task of pending.values()) {
        task.state = callState(task.state, 'REAPED')
        clearTimeout(task.deadline)
        task.incomplete(membersError('MEMBERS_CHILD_EXITED'))
      }
      pending.clear()
    },
    close: () => { fail(); if (endpoint.connected) endpoint.disconnect() },
    snapshot: () => ({ ...counts, queuedBytes: queued, controlBytes: controlQueued }),
  }
}

