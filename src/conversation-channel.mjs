import { createConversationStreams, encodeConversationJson, conversationJsonBytes, readConversationJson } from './conversation-streams.mjs'
import { createConversationInputBudget } from './conversation-input.mjs'
import { createRunner } from './diagrams/runner.mjs'
import lifecycleMachine from './conversation-channel.machine.json' with { type: 'json' }
import { follow } from './conversation/step.mjs'
import callMachine from './conversation-call.machine.json' with { type: 'json' }
import entryMachine from './conversation-call-entry.machine.json' with { type: 'json' }
import { MESSAGE_MAX_BYTES } from './message-assets.mjs'
import { MODULE_CONCURRENCY } from './module-ipc.mjs'
import { conversationCallbackFailureFields, normalizeConversationCallbackError } from './conversation/callbacks.mjs'

export const conversationChannelError = (code, outcome = 'unknown', status = 503) => Object.assign(new Error(code), { code, outcome, status })
export const channelCheck = value => { if (!value) throw conversationChannelError('CONVERSATION_IPC_INVALID') }
export const exactChannelKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === keys.split(',').sort().join(',')
const deferred = () => { const d = Promise.withResolvers(); d.promise.catch(() => {}); return d }
const kinds = new Set(['root', 'effect', 'callback', 'event', 'diagnostic', 'control'])
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(value)
export function normalInputPending(error) {
  const value = error?.normalInputPending
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0')
  return error?.code === 'BOT_SESSION_UNCONFIRMED' && error.effect === 'not_started'
    && exactChannelKeys(value, 'schema,deliveryId,botId,sessionId,launchId,stage,effect,reason')
    && value.schema === 'bellteam.normal-input-pending.v1'
    && ['deliveryId', 'botId', 'sessionId'].every(key => id(value[key]))
    && value.stage === 'before_execution_registration' && value.effect === 'not_started'
    && (value.reason === 'session_absent' && value.launchId === null
      || value.reason === 'session_not_ready' && typeof value.launchId === 'string' && /^[a-f0-9]{32}$/u.test(value.launchId))
    ? value : null
}
const safeError = (error, side) => {
  const candidate = error?.code ?? error?.message?.split(':')[0]
  const pending = normalInputPending(error)
  return { code: code(candidate) ? candidate : 'CONVERSATION_OPERATION_FAILED',
    // A parent effect's proven non-start crosses as not_accepted: the child refuses an `effect` key without pending proof.
    outcome: error?.outcome === 'not_accepted' || side === 'parent' && error?.effect === 'not_started' ? 'not_accepted' : 'unknown',
    status: Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 503,
    // Retained v1 children accept only the original three error fields.
    ...(side === 'child' ? conversationCallbackFailureFields(normalizeConversationCallbackError(error)) : {}),
    ...(side === 'child' && pending ? { effect: 'not_started', normalInputPending: pending } : {}) }
}
const CALL_ID_WINDOW = 2048
const exitFailureCodes = new Set(['IPC_INVALID', 'IPC_DISCONNECTED', 'IPC_TIMEOUT', 'IPC_ACK_TIMEOUT', 'IPC_SEND_FAILED',
  'CHILD_EXITED', 'BACKGROUND_UNCONFIRMED', 'DELIVERY_RELEASE_UNCONFIRMED', 'PROTOCOL_UNCONFIRMED'].map(code => `CONVERSATION_${code}`))
// Closed set for the parent-side line: the child's exit codes plus the stream and call failures that make the parent close the channel.
const parentFailureCodes = new Set([...exitFailureCodes, 'CONVERSATION_STREAM_IDLE', 'CONVERSATION_STREAM_ABORTED', 'CONVERSATION_STREAM_INVALID', 'CONVERSATION_STREAM_BUSY', 'CONVERSATION_STREAM_UNCONSUMED', 'CONVERSATION_IPC_INVALID', 'CONVERSATION_JSON_INVALID', 'CONVERSATION_BODY_TOO_LARGE'])
const historyMethods = ['history.listMessages', 'history.listRoomMessages', 'history.page', 'history.recentBatch', 'history.recentRooms']
const streamLane = kind => ['control', 'effect', 'event', 'diagnostic'].includes(kind) ? 'continuation' : kind
// The announced length and the bytes that follow it. A plain value is encoded once and the same bytes serve both;
// a value only the incremental encoder can write is measured by a first pass and encoded again when it is sent, as before.
async function encodedBody(value) {
  const bytes = conversationJsonBytes(value)
  if (bytes) return { length: bytes.length, chunks: () => [bytes] }
  let length = 0
  for await (const chunk of encodeConversationJson(value)) length += chunk.length
  return { length, chunks: () => encodeConversationJson(value) }
}

// Only conversation envelopes live here; byte/credit/UTF8 handling is Epi's shared stream implementation.
export function createConversationPeer(endpoint, { side, accept, validateResult, onControl, onDisconnect, afterResponse = async () => {} }) {
  let sequence = side === 'parent' ? -1 : 0, sent = 0, received = 0, ordinaryStreams = 0
  const pending = new Map(), running = new Map(), counts = Object.fromEntries([...kinds].map(kind => [kind, 0]))
  const inbound = { ...counts }, waiters = new Set(), budget = createConversationInputBudget(), incomingWork = new Set()
  let streams, exitOriginReported = false, announced = Promise.resolve()
  // Older senders may emit call ids slightly out of order (process.md "呼び出し封筒idの順序"): accept the sender's
  // parity once, within a bounded window below the highest accepted id; replays and stale ids still fail.
  let highestCall = 0
  const acceptedCalls = new Set()
  const freshCall = id => {
    if (!Number.isSafeInteger(id) || id <= 0 || id % 2 !== (side === 'child' ? 1 : 0)
      || id <= highestCall - CALL_ID_WINDOW || acceptedCalls.has(id)) return false
    acceptedCalls.add(id); highestCall = Math.max(highestCall, id)
    if (acceptedCalls.size > CALL_ID_WINDOW) for (const old of acceptedCalls) if (old <= highestCall - CALL_ID_WINDOW) acceptedCalls.delete(old)
    return true
  }
  const exitOrigin = (origin, cause) => {
    if (side !== 'child' || exitOriginReported) return
    exitOriginReported = true
    try {
      const failureCode = exitFailureCodes.has(cause?.code) ? cause.code : null
      process.stderr.write(`${JSON.stringify({ code: 'CONVERSATION_CHILD_EXIT_ORIGIN', origin, failureCode })}\n`)
    } catch {}
  }
  if (side === 'child') endpoint.once('disconnect', () => exitOrigin('parent_disconnect'))
  const trackIncoming = run => {
    const work = (async () => run())()
    incomingWork.add(work)
    void work.finally(() => incomingWork.delete(work)).catch(() => {})
    return work
  }
  // The parent side of the same record: the Body's own closed cause line, because the child can only say parent_disconnect.
  const parentCause = cause => {
    if (side !== 'parent' || !cause || cause.code === 'CONVERSATION_IPC_DISCONNECTED') return
    try { console.error(JSON.stringify({ code: 'CONVERSATION_PARENT_PEER_FAILED', failureCode: parentFailureCodes.has(cause.code) ? cause.code : 'OTHER', reason: parentFailureCodes.has(cause.code) ? 'known' : 'unlisted' })) } catch {}
  }
  const wake = () => { for (const resolve of waiters) resolve(); waiters.clear() }
  const release = (record, outbound) => {
    if (record.released) return
    record.released = true; (outbound ? counts : inbound)[record.kind]--; wake()
  }
  const finishEntry = entry => {
    if (entry.machine.value === 'finished') return
    entry.machine.send({ type: 'FINISH' }); running.delete(entry.id); release(entry, false); entry.finish?.()
  }
  // open / closing / dead: conversation-channel.machine.json. The runner hands the actions the event that ended the channel.
  const lifecycle = createRunner(lifecycleMachine, { actions: {
    teardown: ({ error }) => teardown(error),
    shut: () => { streams.close(); if (endpoint.connected) endpoint.disconnect() },
  } })
  const dead = () => lifecycle.value === 'dead'
  const fail = cause => {
    if (!dead()) lifecycle.send({ type: 'FAIL', error: cause ?? conversationChannelError('CONVERSATION_IPC_DISCONNECTED') })
  }
  const teardown = error => {
    exitOrigin('peer_failure', error)
    parentCause(error)
    for (const task of pending.values()) { clearTimeout(task.timer); task.result.reject(error); task.admitted.reject(error); task.acknowledgement.reject(error) }
    for (const entry of running.values()) if (entry.machine.value === 'received') finishEntry(entry)
    for (const entry of running.values()) entry.replyReady?.reject(error)
    streams?.close()
    if (endpoint.connected) endpoint.disconnect()
    wake(); onDisconnect?.(error)
  }
  const control = (operation, capability) => streams.control({ type: 'control', operation, seq: sent++, capability })
  const write = async (chunks, meta) => {
    const ordinary = !['callback', 'continuation'].includes(meta.lane)
    if (ordinary) {
      while (ordinaryStreams >= 4 || streams.snapshot().sending >= 8) { await new Promise(resolve => waiters.add(resolve)); channelCheck(!dead()) }
      ordinaryStreams++
    }
    try { return await streams.write(chunks, meta) }
    finally { if (ordinary) ordinaryStreams--; wake() }
  }
  const touch = task => {
    clearTimeout(task.timer)
    if (task.machine.value.deadline === 'native') return
    if (task.timeout > 0) {
      task.timer = setTimeout(() => {
        let continuation
        if (side === 'parent' && task.kind === 'root' && (task.method === 'fork.ask' || task.method === 'user.turn' && task.machine.value.admission === 'admitted')) {
          try { continuation = task.getNativeContinuation?.() } catch {}
        }
        if (!(continuation instanceof Promise)) {
          // channel.md "No acknowledgement timer": both promises end at the deadline (admitted is a no-op once resolved).
          const error = conversationChannelError('CONVERSATION_IPC_TIMEOUT')
          task.machine.send({ type: 'EXPIRED' })
          task.result.reject(error); task.admitted.reject(error); return
        }
        task.machine.send({ type: 'NATIVE_WAIT' })
        const settled = () => {
          task.machine.send({ type: 'NATIVE_SETTLED' })
          if (!dead() && pending.get(task.id) === task) touch(task)
        }
        continuation.then(settled, settled)
      }, task.timeout)
      task.timer.unref?.()
    }
  }
  const finish = async (task, error, value) => {
    try { await task.body.promise } catch (cause) { if (cause.outcome !== 'not_accepted') { fail(cause); return }; error ??= cause }
    if (dead()) return
    pending.delete(task.id); release(task, true)
    clearTimeout(task.timer)
    if (error) { task.result.reject(error); task.admitted.reject(error); task.completion.reject(error) }
    else { task.result.resolve(value); task.completion.resolve(value) }
  }
  const reply = async (entry, value) => {
    if (entry.kind === 'control') return control(entry.id, { type: 'control-result', value })
    entry.replyReady = deferred()
    entry.machine.send({ type: 'ANSWER' })
    // No deadline: an error after a sent result breaks the peer's protocol. Only channel failure ends this wait.
    const acknowledged = async metadata => { await control(entry.id, metadata); await entry.replyReady.promise }
    if (historyMethods.includes(entry.method)) {
      channelCheck(value?.[Symbol.asyncIterator])
      await acknowledged({ type: 'result', kind: entry.kind, stream: 'history', length: null })
      await write(encodeConversationJson(value), { lane: 'history', operation: entry.id })
    } else {
      const lane = entry.kind === 'root' ? 'result' : 'continuation', { length, chunks } = await encodedBody(value)
      await acknowledged({ type: 'result', kind: entry.kind, stream: lane, length })
      await write(chunks(), { lane, operation: entry.id, length })
    }
  }
  const execute = async (entry, params) => {
    entry.machine.send({ type: 'RUN' })
    try {
      const result = entry.run(params)
      if (entry.kind === 'root' && entry.method === 'user.turn') {
        channelCheck(result?.accepted instanceof Promise)
        void result.accepted.then(async value => {
          validateResult('accepted', entry.method, value)
          await control(entry.id, { type: 'admitted', value }); release(entry, false)
        }, () => {}).catch(error => fail(error))
      }
      const value = await result
      await reply(entry, value)
      await afterResponse(entry, value)
    } catch (error) {
      if (!dead()) await control(entry.id, { type: 'error', kind: entry.kind, error: safeError(error, side) }).catch(fail)
    } finally { finishEntry(entry) }
  }
  streams = createConversationStreams(endpoint, {
    maxBody: MESSAGE_MAX_BYTES + 64 * 1024, // README.md "画像の上限": the root body of a 100 MiB data image
    onFailure: fail,
    onControl: frame => trackIncoming(async () => {
      channelCheck(!dead())
      channelCheck(frame.seq === received++)
      const value = frame.capability, id = frame.operation
      if (value?.type === 'call') {
        channelCheck(exactChannelKeys(value, value.stream ? 'type,kind,method,context,source,stream,length' : 'type,kind,method,context,source,stream,params')
          && kinds.has(value.kind) && typeof value.method === 'string' && value.method.length <= 128 && freshCall(id))
        if (inbound[value.kind] >= (['root', 'effect', 'callback', 'event'].includes(value.kind) ? MODULE_CONCURRENCY : 16)) {
          await control(id, { type: 'error', kind: value.kind, error: safeError(conversationChannelError('CONVERSATION_IPC_CAPACITY', 'not_accepted'), side) }); return
        }
        const entry = { ...value, id, released: false }
        let operation
        try { operation = accept(entry) }
        catch (error) { await control(id, { type: 'error', kind: value.kind, error: { ...safeError(error, side), outcome: 'not_accepted' } }); return }
        entry.run = operation; entry.finish = operation.finish
        // What follows what on the receiving side: conversation-call-entry.machine.json.
        entry.machine = follow(entryMachine)
        inbound[entry.kind]++; running.set(id, entry)
        await control(id, { type: 'accepted', kind: entry.kind })
        if (!entry.stream && !dead()) void trackIncoming(() => execute(entry, entry.params)).catch(fail)
      } else if (value?.type === 'accepted') {
        channelCheck(exactChannelKeys(value, 'type,kind'))
        const task = pending.get(id); channelCheck(task && task.kind === value.kind && task.machine.value.ack === 'sent')
        task.machine.send({ type: 'ACCEPTED' }); task.acknowledgement.resolve(); touch(task)
      } else if (value?.type === 'admitted') {
        channelCheck(exactChannelKeys(value, 'type,value'))
        const task = pending.get(id); channelCheck(task?.kind === 'root' && task.method === 'user.turn' && task.machine.value.ack === 'accepted' && task.machine.value.admission === 'waiting')
        validateResult('accepted', task.method, value.value)
        task.machine.send({ type: 'ADMITTED' }); task.admitted.resolve(value.value); release(task, true); touch(task)
      } else if (value?.type === 'control-result') {
        channelCheck(exactChannelKeys(value, 'type,value'))
        const task = pending.get(id); channelCheck(task?.kind === 'control' && task.machine.value.ack === 'accepted' && task.machine.value.reply === 'awaiting')
        validateResult(task.kind, task.method, value.value, task); task.machine.send({ type: 'CONTROL_RESULT' })
        void finish(task, null, value.value)
      } else if (value?.type === 'result') {
        channelCheck(exactChannelKeys(value, 'type,kind,stream,length'))
        const task = pending.get(id); channelCheck(task && task.kind === value.kind && task.machine.value.ack === 'accepted' && task.machine.value.reply === 'awaiting')
        channelCheck(value.stream === (task.kind === 'root' ? historyMethods.includes(task.method) ? 'history' : 'result' : 'continuation'))
        task.reply = value; task.machine.send({ type: 'RESULT' }); touch(task)
        await control(id, { type: 'result-ready', kind: task.kind })
      } else if (value?.type === 'result-ready') {
        channelCheck(exactChannelKeys(value, 'type,kind'))
        const entry = running.get(id)
        channelCheck(entry?.kind === value.kind && entry.machine.value === 'replying')
        entry.machine.send({ type: 'READY' }); entry.replyReady.resolve()
      } else if (value?.type === 'error') {
        const { mcp_error, native_launch, delivery_error, effect, normalInputPending: proof, ...base } = value.error ?? {}
        channelCheck(exactChannelKeys(value, 'type,kind,error') && exactChannelKeys(base, 'code,outcome,status')
          && code(value.error.code) && ['unknown', 'not_accepted'].includes(value.error.outcome)
          && Number.isInteger(value.error.status) && value.error.status >= 400 && value.error.status <= 599)
        conversationCallbackFailureFields({ code: 'CONVERSATION_CALLBACK_FAILED',
          ...(Object.hasOwn(value.error, 'delivery_error') ? { delivery_error } : {}),
          ...(Object.hasOwn(value.error, 'mcp_error') ? { mcp_error } : {}),
          ...(Object.hasOwn(value.error, 'native_launch') ? { native_launch } : {}) })
        if (Object.hasOwn(value.error, 'effect') || Object.hasOwn(value.error, 'normalInputPending'))
          channelCheck(Boolean(normalInputPending(value.error)))
        const task = pending.get(id); channelCheck(task && task.kind === value.kind && task.machine.value.reply === 'awaiting')
        task.reply = value; task.machine.send({ type: 'ERROR' })
        const error = Object.assign(new Error(value.error.code), value.error)
        if (task.machine.value.ack === 'sent') task.acknowledgement.reject(error)
        void finish(task, error)
      } else await onControl?.(value)
    }),
    onOpen: meta => {
      const entry = running.get(meta.operation)
      if (entry && entry.stream === meta.lane && entry.length === meta.length && entry.machine.value === 'received') {
        if (!budget.claim(meta)) {
          finishEntry(entry)
          void control(entry.id, { type: 'error', kind: entry.kind, error: safeError(conversationChannelError('CONVERSATION_INPUT_BUSY', 'not_accepted'), side) }).catch(fail)
          return false
        }
        entry.machine.send({ type: 'BODY_OPEN' }); return true
      }
      const task = pending.get(meta.operation)
      if (task?.machine.value.reply === 'replying' && task.reply.stream === meta.lane && task.reply.length === meta.length) { task.machine.send({ type: 'BODY_OPEN' }); return true }
      return false
    },
    onStream: (meta, chunks) => trackIncoming(async () => {
      const entry = running.get(meta.operation)
      if (entry && entry.stream === meta.lane) {
        try { await execute(entry, await (meta.lane === 'root' ? budget.read(meta, chunks) : readConversationJson(chunks))) }
        finally { budget.release(meta); finishEntry(entry) }
      } else {
        const task = pending.get(meta.operation); channelCheck(task?.machine.value.reply === 'receiving')
        let value
        if (meta.lane === 'history') {
          channelCheck(typeof task.onChunk === 'function')
          for await (const chunk of chunks) { await task.onChunk(chunk); touch(task) }
          value = { streamed: true }
        } else { value = await readConversationJson(chunks); validateResult(task.kind, task.method, value, task) }
        task.machine.send({ type: 'BODY' })
        void finish(task, null, value)
      }
    }),
  })
  endpoint.on('error', fail)
  function call(kind, method, params, { context = null, source = null, beforeSend, onChunk, getNativeContinuation, timeout = 60000 } = {}) {
    const task = { id: sequence += 2, kind, method, params, context, source, timeout, onChunk, getNativeContinuation,
      result: deferred(), completion: deferred(), admitted: deferred(), body: deferred(), acknowledgement: deferred(), released: false,
      // What follows what on the sending side: conversation-call.machine.json (four regions, each a fact of its own).
      machine: follow(callMachine) }
    const result = task.result.promise
    result.completion = task.completion.promise
    if (kind === 'root' && method === 'user.turn') result.accepted = task.admitted.promise
    try {
      channelCheck(lifecycle.value === 'open' && endpoint.connected && kinds.has(kind))
      if (counts[kind] >= (['root', 'effect', 'callback', 'event'].includes(kind) ? MODULE_CONCURRENCY : 16))
        throw conversationChannelError('CONVERSATION_IPC_CAPACITY', 'not_accepted')
      if (typeof context === 'function') task.context = context(task.id)
      beforeSend?.(task.completion.promise, task.context, task.id)
      pending.set(task.id, task)
      // The receiver requires increasing call ids, and measuring a body takes a params-sized number of ticks:
      // each call frame waits for the frame of the call issued before it.
      const previous = announced, turn = deferred(); announced = turn.promise
      void (async () => {
        counts[kind]++
        const inline = ['event', 'diagnostic'].includes(kind) || kind === 'control' && method !== 'initialize'
        const lane = inline ? null : streamLane(kind)
        let length = null, chunks, sent
        try {
          if (!inline) ({ length, chunks } = await encodedBody(params))
          await previous
          touch(task)
          sent = control(task.id, { type: 'call', kind, method, context: task.context, source, stream: lane,
            ...(inline ? { params } : { length }) })
        } finally { turn.resolve() }
        await sent
        await task.acknowledgement.promise
        if (lane) await write(chunks(), { lane, operation: task.id, length })
        task.body.resolve()
      })().catch(error => {
        task.body.reject(error)
        const reported = task.reply?.type === 'error' ? Object.assign(new Error(task.reply.error.code), task.reply.error) : error
        task.result.reject(reported); task.admitted.reject(reported)
        if (error.outcome !== 'not_accepted') fail(error)
        else if (task.machine.value.ack === 'sent') void finish(task, error)
      })
    } catch (error) { task.body.reject(error); task.result.reject(error); task.admitted.reject(error); task.completion.reject(error) }
    return result
  }
  return { call, control: capability => control(1, capability), pending, running,
    async childClosed(waitEffects) {
      channelCheck(side === 'parent')
      fail()
      await Promise.all([...pending.values()].filter(task => task.kind === 'callback').map(async task => {
        await waitEffects(task.id)
        if (pending.get(task.id) !== task) return
        pending.delete(task.id); release(task, true)
        task.completion.reject(conversationChannelError('CONVERSATION_CHILD_EXITED'))
      }))
    },
    async drainIncoming() { while (incomingWork.size) await Promise.allSettled([...incomingWork]) },
    progress: id => { const task = pending.get(id); if (task) touch(task) },
    reaped() { fail(); for (const task of pending.values()) task.completion.reject(conversationChannelError('CONVERSATION_CHILD_EXITED')); pending.clear() },
    close(origin) {
      if (origin === 'exit' || origin === 'exitWriter') exitOrigin(origin === 'exit' ? 'exit_control' : 'exit_writer_control')
      // A second close, or a close of a dead channel, changes nothing.
      lifecycle.send({ type: 'CLOSE' })
    },
    fail, snapshot: () => ({ ...counts, inbound: { ...inbound }, pending: pending.size, running: running.size, ...streams.snapshot() }),
  }
}
