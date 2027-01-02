import { DurableMessageReceipts, withinCloneDeadline } from './durable-message-receipts.mjs'
import { directEnvelope, userEnvelope } from './messenger.mjs'
import { normalInputPending } from './conversation-channel.mjs'
import { diagnosticCauseCodes, diagnosticFailureDetails, failureCode } from './diagnostic-report-context.mjs'
import { mcpRequestContext, sendOutcomeUnknown } from './mcp-request-context.mjs'
import { returnedExecutionError, returnedExecutionFailure } from './execution-error.mjs'
import { returnedMcpError } from './returned-mcp-error.mjs'
import { readMemberSummary } from './members-facade.mjs'
import { aitermFailureCause } from './agent-launch-error.mjs'
import { failedSendStep } from './execution-failure-report.mjs'
import { createRunner } from './diagrams/runner.mjs'
import lifecycleMachine from './direct-receipt.machine.json' with { type: 'json' }

const directFailureCodes = new Set([...diagnosticCauseCodes,
  'BOT_SESSION_UNCONFIRMED', 'BOT_INPUT_NOT_READY', 'BOT_SEND_OUTCOME_UNKNOWN', 'AGENT_SESSION_REQUIRED',
  'BOT_LAUNCH_FAILED', 'BOT_SEND_FAILED', 'BOT_DELIVERY_FAILED', 'BOT_BROWSER_WAIT',
  'BOT_NOT_FOUND', 'AI_GLOBAL_PAUSED', 'MEMBERS_NOT_ACCEPTED', 'CONVERSATION_NOT_ACCEPTED',
  'CONVERSATION_RECOVERY_UNAVAILABLE', 'DISPATCH_ACCEPTANCE_UNAVAILABLE', 'CONTINUATION_SUPERSEDED', 'BOT_MEMORY_PRESSURE',
  'CONFIGURATION_UNAVAILABLE', 'CONFIGURATION_PREPARATION_UNCONFIRMED', 'CONFIGURATION_NOT_APPLIED',
  'EXECUTION_UNCONFIRMED', 'AGENT_RESUME_UNAVAILABLE', -32602, -32601, -32603,
])
const safeCode = value => directFailureCodes.has(value) ? value : null
// a413: how long a Bot whose seat waits on a question dialog is left alone before the saved message is asked again.
const AWAITING_REVIEW_MS = 60_000

// BugHub 95f155b7: one diagnostic code per stage, so a fingerprint (code:module) has one owner and can close.
// Accepted-then-lost keeps the original code, so its records, counts and history stay.
function stageCode(error, context) {
  if (context?.accepted === true) return 'SERVER_TURN_TRACKING_FAILED'
  // a444n (BugHub b740c850): the words may already be in the CLI and the receipt ends unknown, not resent: not a send failure.
  if (context?.outcome === 'unknown') return 'SERVER_DELIVERY_OUTCOME_UNKNOWN'
  if (context?.stage === 'preflight') return 'SERVER_DELIVERY_PREFLIGHT_FAILED'
  if (error?.code === 'BOT_LAUNCH_FAILED') return 'SERVER_DELIVERY_LAUNCH_FAILED'
  if (error?.code === 'BOT_SEND_FAILED') return 'SERVER_DELIVERY_SEND_FAILED'
  return 'SERVER_DELIVERY_FAILED'
}

const swapNotStarted = error => { const proof = returnedExecutionError(error?.executionError); return proof?.code === 'EXECUTION_STALE_GENERATION' && proof.effect === 'not_started' }

export function directFailureReport(error, context) {
  const request = mcpRequestContext(error)
  const pending = normalInputPending(error)
  const execution = returnedExecutionError(error?.executionError)
  const executionFailure = context?.accepted === true && context.stage === 'status' && returnedExecutionFailure(error?.execution_failure)
  const boundPending = pending && context && pending.deliveryId === context.delivery_id && pending.botId === context.target
  // BugHub 3beb1932 r16: a status-stage failure object carries no Aiterm answer; the thrown error's closed tokens come in the context.
  const thrown = context?.thrown_cause
  const thrownCause = /^[A-Z][A-Z0-9_]{2,63}$/u.test(thrown?.cause ?? '') ? thrown.cause : null
  return { code: stageCode(error, context), module: 'conversation', diagnostic_log: JSON.stringify({
    delivery_id: /^[a-f0-9-]{36}$/u.test(context?.delivery_id ?? '') ? context.delivery_id : null,
    target: /^bot-[a-z0-9_-]{1,64}$/u.test(context?.target ?? '') ? context.target : null,
    stage: ['status', 'preflight', 'acceptance', 'completion'].includes(context?.stage) ? context.stage : null,
    code: safeCode(error?.code), cause_code: safeCode(failureCode(error?.cause)) ?? (failureCode(error) === 'MCP_REQUEST_TIMEOUT' ? 'MCP_REQUEST_TIMEOUT' : thrownCause ?? (thrown?.code !== error?.code ? safeCode(thrown?.code) : null)),
    returned: typeof error?.aitermResponseReturned === 'boolean' ? error.aitermResponseReturned : thrown?.returned ?? null,
    ...(thrown?.native_reason ? { native_reason: thrown.native_reason } : {}),
    tool: request?.tool ?? null, request_phase: request?.phase ?? null,
    effect: boundPending ? 'not_started' : execution?.effect ?? null,
    outcome: request?.outcome ?? null,
    // BugHub 7681ba25 b740c850 3beb1932 95f155b7: the cause was null for every delivery stage; the Aiterm error captureMcpError already cleaned (no inputs, no secrets) names it.
    mcp_error: returnedMcpError(error),
    ...failedSendStep(context),
    ...(executionFailure ? { execution_failure: executionFailure } : {}),
    // BugHub 8c23f7cd: an agent_launch whose answer was lost has no text (private tool); its error type and known-cause tokens name the kind.
    failure: thrown?.failure ?? diagnosticFailureDetails(error),
    ...(context?.evidence && context.outcome !== 'unknown' ? { evidence: context.evidence, evidence_code: /^[A-Z][A-Z0-9_]{2,63}$/u.test(context.evidence_code ?? '') ? context.evidence_code : thrownCause, evidence_effect: ['not_started', 'possible'].includes(context.evidence_effect) ? context.evidence_effect : null, remote_proof: context.remote_proof === true } : {}),
  }) }
}

// Durable receive is independent of AI admission; only saved new IDs reach execution.
export function createDirectReceiptAssembly({ root, bots, assets, legacy, conversation, transport, aiControl,
  exchangeMutex, executionReady = () => true, environmentReady = null, forwardSource = async () => null, onMessage, onError = error => console.error(error), onLogCorruption = null, machineRow = null, cloneRoute = null, routing = null, seatClones = null }) {
  // message-receipt.md "Close at Body shutdown": stop() ends dispatching, close() ends writing. Neither awaits a turn.
  let requested = false, draining = null, unwatchQueue = null, stopped = null
  const lifecycle = createRunner(lifecycleMachine)
  const stopping = () => lifecycle.value === 'stopping' || lifecycle.value === 'closed'
  const stopSignal = new AbortController()
  const holdError = () => Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', effect: 'not_started' })
  const gate = () => { if (stopping()) throw holdError() }
  // setup.sh may run for minutes and is not aborted by SIGTERM: stop() ends only this wait.
  const untilStop = waiting => new Promise((resolve, reject) => {
    const abort = () => reject(holdError())
    stopSignal.signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(waiting).then(resolve, reject).finally(() => stopSignal.signal.removeEventListener('abort', abort))
  })
  // BugHub 3beb1932: a delivery's refused launch is asked again with a growing wait; each stage is filed once per delivery, not once per ask. Memory only.
  const filed = new Set()
  // a413 (durable-receipt.md "A seat awaiting its user"): a Bot whose seat refused for an open question dialog is skipped by the drain
  // until its turn ends (queue change, Bot idle) or AWAITING_REVIEW_MS passes. Memory only; a restart tries once.
  const awaiting = new Map()
  const saves = new Set(), drains = new Set()
  const report = (error, context) => { try { Promise.resolve(onError(error, context)).catch(console.error) } catch (failure) { console.error(failure) } }
  const ready = () => !stopping() && !aiControl.paused && executionReady()
  const releaseAwaiting = botId => { clearTimeout(awaiting.get(botId)); awaiting.delete(botId) }
  const awaitUser = botId => {
    clearTimeout(awaiting.get(botId))
    const timer = setTimeout(() => { awaiting.delete(botId); requestDrain() }, AWAITING_REVIEW_MS)
    timer.unref?.()
    awaiting.set(botId, timer)
  }
  const requestDrain = () => {
    if (stopping()) return
    requested = true
    if (lifecycle.value === 'idle' || draining) return
    draining = Promise.resolve().then(async () => {
      await exchangeMutex.waitForIdle()
      requested = false
      if (!ready()) return
      // The request cycle ends once the lanes are kicked off: a lane waiting on one target's acceptance never
      // delays the next request, which drains another target at once. Lanes stay tracked for close.
      const lanes = receipts.drain().catch(report)
      drains.add(lanes)
      lanes.finally(() => drains.delete(lanes))
    }).catch(report).finally(() => { draining = null; if (requested) requestDrain() })
  }
  const queueChanged = change => {
    // Eternity RP-02: the release of a job refused with BOT_AWAITING_USER is not the seat's turn end; only an unflagged change wakes the receipt.
    if (stopping() || !Array.isArray(change?.botIds) || change.awaitRefused === true) return
    for (const botId of change.botIds) {
      try {
        if (transport.isIdle(botId)) { releaseAwaiting(botId); requestDrain(); return }
      } catch (error) {
        if (error?.code !== 'EXECUTION_NOT_ACCEPTING') report(error)
      }
    }
  }
  // seat-clones SC4 list: decoration on main-seat envelopes; omitted when absent, empty or failing.
  const activeClones = async botId => {
    if (!cloneRoute) return ''
    try {
      const rows = await withinCloneDeadline(cloneRoute.listActive(botId))
      const tasks = row => row.taskKeys.join('、') || 'タスクなし'
      // A kept clone is over: listed apart and without a reply address, which would only lead back to this seat.
      const running = rows.filter(row => row.state !== 'kept').map(row => `- ${botId}#${row.cloneId}（${tasks(row)}、${row.state}）`)
      const kept = rows.filter(row => row.state === 'kept').map(row => `- 分身${row.cloneNumber ?? ''} ${row.cloneId}（${[tasks(row), row.reason, row.branch && `ブランチ ${row.branch}`, row.target && `取り込み先 ${row.target}`].filter(Boolean).join('、')}）`)
      return [running.length && `進行中の分身（返信は sendmessage の target にその宛先を指定）:\n${running.join('\n')}`,
        kept.length && `作業場所が残っている分身（返信の宛先はありません）:\n${kept.join('\n')}`].filter(Boolean).join('\n\n')
    } catch { return '' }
  }
  const dispatch = async ({ record, route = null, images, files = [], queue, callbacks, executionSource }) => {
    const toClone = route?.route === 'clone'
    let invoked = false, reported = false, held = null
    const reportOnce = (error, stage, accepted = false, evidence = error) => {
      if (reported || stopping()) return
      reported = true
      // The harness ended a turn the transport followed to its end (wait-contract "Turn-end failure"): not a tracking failure.
      if (error?.turnCompleted === true) return
      // opencode-seat.md: a refusal the user was told in words how to solve (a switch off, a sign-in, a key) is not a fault; only its thrown error carries the row.
      if (evidence?.openCodeRow) return
      // A deliberate stop (explicit restart/stop, Owner pause of all AI) is recorded by the 'stopped' status, not a tracking failure (BugHub 95f155b7, 19f8721f).
      if (error?.code === 'BOT_STOPPED' || error?.code === 'AI_GLOBAL_PAUSED') return
      // update-hold.md H2: refused before any input, so it stays queued; also covers an Owner turn's completion rejection.
      if (error?.code === 'BOT_UPDATE_HOLD' || error?.code === 'BOT_AWAITING_USER' || error?.code === 'BOT_RATE_LIMIT_WAIT' || error?.code === 'BOT_BROWSER_WAIT') return
      // a447n: a refusal by the swap (BOT_UPDATE_HOLD, or Aiterm's stale-generation frame proving not_started) is on the thrown error, not the status-stage object; durable receipts requeue on the same proof.
      if (!accepted && (evidence?.code === 'BOT_UPDATE_HOLD' || swapNotStarted(evidence))) return
      // 2026-12-10 (BugHub 3beb1932): a remote launch refused before any input (typed not_started: terminal key not loaded right after a Body swap, host not reachable)
      // carries the delivery-bound proof; the durable receipt puts the same ID back to queued and the observer/drain delivers it, so it is a designed wait, not a launch failure.
      if (!accepted && evidence?.remoteSeatNotStarted) return
      // a463: a designed refusal of the input (an image for a remote seat): the sender reads it in the failed status; not a launch or tracking failure.
      if (!accepted && evidence?.code === 'BOT_IMAGE_UNSUPPORTED') return
      // BugHub 3beb1932 (SERVER_DELIVERY_PREFLIGHT_FAILED, 2026-12-16): the target Bot was deleted after the message was saved; nothing for the server to repair.
      if (!accepted && evidence?.code === 'BOT_NOT_FOUND') return
      // harness-accounts.md "one continuation": a second delivery for an already claimed limit end is refused before any input
      // (BugHub 19f8721f: 08:51 JST 11/28, the replacement continuations ran and delivered); a designed refusal, not a delivery failure.
      if (!accepted && evidence?.code === 'CONTINUATION_SUPERSEDED' && evidence?.effect === 'not_started') return
      // a505c: a Lattice sweep prompt refused while the container's memory is full; the sweep asks again, the receipt says failed. Not a launch failure.
      if (!accepted && evidence?.code === 'BOT_MEMORY_PRESSURE') return
      // The status-stage failure object carries no mcp_request; the thrown error does (a444n).
      const unknown = !accepted && stage !== 'preflight' && sendOutcomeUnknown(evidence)
      const key = `${record.delivery_id}:${stage}:${accepted}`
      if (filed.has(key)) return
      filed.add(key)
      if (filed.size > 1000) filed.delete(filed.values().next().value) // shortcut: oldest key forgotten past 1000 deliveries, so a very old retry may file once more
      // BugHub 3beb1932 (15:53Z, Body stop, SEAT_FORWARD_UNAVAILABLE still filed after #3980): say what the thrown evidence was, so the next row shows why the proof did not apply.
      const thrown = stage === 'status' && !accepted && evidence !== error
        ? { ...aitermFailureCause(evidence), returned: typeof evidence?.aitermResponseReturned === 'boolean' ? evidence.aitermResponseReturned : null,
          code: evidence?.code, failure: diagnosticFailureDetails(evidence) } : null
      report(unknown ? evidence : error, { ...(thrown ? { thrown_cause: thrown } : {}), ...failedSendStep(evidence), delivery_id: record.delivery_id, target: record.target, stage, accepted, ...(unknown ? { outcome: 'unknown' } : {}),
        evidence: evidence === error ? 'same' : 'thrown', evidence_code: evidence?.code, evidence_effect: evidence?.effect, remote_proof: Boolean(evidence?.remoteSeatNotStarted) })
    }
    try {
      gate()
      // a149c: wait the seat's setup.sh outside the lease, so a cold start's deliveries do not fill the 64 lease slots.
      const project = bots.get(record.target)?.project
      if (project && environmentReady) { gate(); await untilStop(environmentReady(project)) }
      const outcome = await transport.membersAdmission.withLease(async membersLease => {
        const check = aiControl.admit()
        if (typeof bots.readMember === 'function') await readMemberSummary(bots, record.target, { membersLease })
        else await bots.refresh?.({ membersLease })
        const bot = bots.get(record.target)
        if (!bot) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
        check()
        // After close() a late turn writes nothing, so no status is saved without its reply row.
        const { onUserComplete, ...notificationCallbacks } = Object.fromEntries(Object.entries(callbacks).map(([name, call]) =>
          [name, typeof call === 'function' ? (...args) => lifecycle.value === 'closed' ? undefined : call.apply(callbacks, args) : call]))
        // Work summaries (message-receipt.md): who sent it, never a lease; a bridge call is not a summary root.
        const actor = record.from === 'user' ? { kind: 'owner' } : record.from === 'scheduler' ? { kind: 'scheduler' } : { kind: 'bot', botId: record.from }
        const summaryAuthority = record.session_id ? null
          : { context: Object.freeze({ actor: Object.freeze(actor), rootMethod: record.from === 'user' ? 'user.post' : 'direct.post' }), assertCurrent: () => true }
        const options = { images, ...(files.length ? { files } : {}), queue, summaryAuthority, ...notificationCallbacks,
          onStatus(status, error, tracking, mark) {
            // a413: a not-accepted failure is reported once the dispatch ends, unless it was a seat awaiting its user (kept queued).
            if (status === 'failed' && error) { if (tracking) reportOnce(error, 'status', true); else held ??= error }
            return notificationCallbacks.onStatus(status, error, tracking, mark)
          }, membersLease, admissionCheck: check,
          // Kilo i2: this receipt requeues a seat awaiting its user, so execution must not write 'failed' first.
          durableReceipt: true, ...(executionSource ? { executionSource } : {}) }
        gate()
        const clones = toClone ? '' : await activeClones(record.target)
        const finished = route?.route === 'main' && cloneRoute
          ? `（宛先の分身 ${record.to_seat.clone_id}${route.taskKeys?.length ? `（タスク ${route.taskKeys.join('、')}）` : ''}は終了しているため${route.state ? `（状態 ${route.state}）` : ''}、本体に届けました。）` : ''
        const addressed = envelope => [finished, envelope, clones].filter(Boolean).join('\n\n')
        const ownerEnvelope = () => userEnvelope(record.from_identity ?? record.from, record.message, { replyTo: record.reply_to, origin: record.origin })
        if (record.from === 'user' && !toClone) {
          gate()
          invoked = true
          const completion = transport.turn(bot, addressed(ownerEnvelope()), options)
          Promise.resolve(completion).then(reply => {
            const saved = Promise.resolve(onUserComplete(reply))
            saves.add(saved)
            return saved.finally(() => saves.delete(saved))
          }).catch(error => reportOnce(error, 'completion', true))
          if (!completion?.accepted) throw Object.assign(new Error('DISPATCH_ACCEPTANCE_UNAVAILABLE'), { code: 'DISPATCH_ACCEPTANCE_UNAVAILABLE' })
          return await completion.accepted
        }
        let envelope = record.from === 'user' ? ownerEnvelope() : directEnvelope(record.from_identity ?? record.from, record.message, { to: bot, fork: Boolean(record.from_seat), cloneNumber: record.from_seat?.number, answer: typeof record.in_reply_to === 'string',
          replyAddress: record.from_seat?.kind === 'clone' ? `${record.from}#${record.from_seat.clone_id}` : null })
        if (record.session_id) {
          const identity = record.from_identity, party = record.call_event === 'session.reply' ? 'local' : 'member'
          const hint = record.call_reply_required === false ? ''
            : `\n\n返信する時は call-bridge MCP の call_send に session_id=${record.session_id}、from_party=${party} を指定して。`
          envelope = `「${identity.name}」（${identity.system ?? identity.position}:${record.from.split(':').slice(2).join(':')}）から通話が届いています。session_id=${record.session_id}${record.call_seq == null ? '' : ` seq=${record.call_seq}`}\n\n${record.message}${hint}`
        }
        gate()
        invoked = true
        if (toClone) return await transport.notify(bot, envelope, { ...options, clone: { cloneId: record.to_seat.clone_id, sessionName: route.sessionName } })
        return await transport.notify(bot, addressed(envelope), options)
      })
      if (held) { const failure = held; held = null; reportOnce(failure, 'status', false) }
      return outcome
    } catch (error) {
      // a413: refused before any input because the seat waits on its user; the same ID stays queued and is asked again later.
      if (error?.code === 'BOT_AWAITING_USER') {
        held = null
        if (!toClone) awaitUser(record.target)
        throw Object.assign(new Error(error.message, { cause: error }), { code: error.code, status: error.status, effect: 'not_started' })
      }
      // harness-accounts.md "Known-limited hold": refused before any Aiterm call; not_started keeps the same ID queued until resetAt (null = unknown) or the release.
      if (error?.code === 'BOT_RATE_LIMIT_WAIT') { held = null; throw Object.assign(new Error(error.message, { cause: error }), { code: error.code, effect: 'not_started', resetAt: error.resetAt }) }
      // gemini-web-seat.md "Nothing typed yet": the browser was lost before any input; not_started keeps the same ID queued, no report.
      if (error?.code === 'BOT_BROWSER_WAIT') { held = null; throw Object.assign(new Error(error.message, { cause: error }), { code: error.code, effect: 'not_started' }) }
      // clone-route.md: a clone's proven refusal (CLONE_GONE, held, stopped, unknown status) stays queued and is not a launch failure.
      if (toClone && error?.effect === 'not_started') { held = null; throw error }
      if (held) { const failure = held; held = null; reportOnce(failure, 'status', false, error) }
      // update-hold.md H2: not_started keeps it queued; the hold release drains it (BugHub 95f155b7).
      if (error?.code === 'BOT_UPDATE_HOLD') throw Object.assign(new Error(error.message, { cause: error }), { code: error.code, status: error.status, effect: 'not_started' })
      reportOnce(error, invoked ? 'acceptance' : 'preflight')
      if (invoked) {
        const pending = normalInputPending(error)
        if (pending?.deliveryId === record.delivery_id && pending.botId === record.target) throw error
        throw Object.assign(new Error(error.message, { cause: error }), error, { effect: 'unknown' })
      }
      throw Object.assign(new Error(error.message, { cause: error }), { code: error.code, status: error.status, effect: 'not_started' })
    }
  }
  const receipts = new DurableMessageReceipts({ root, bots, assets, dispatch, forwardSource, onMessage, deferred: botId => stopping() || awaiting.has(botId),
    onPending: requestDrain, onError: report, onLogCorruption, machineRow, cloneRoute, routing, seatClones,
    judgeLimitWait: (botId, options) => transport.judgeLimitWait(botId, options) })
  const capture = (method, input) => conversation?.captureReceipt(method, input)
  const messenger = Object.assign(Object.create(legacy), {
    sendmessage(input, options) {
      const source = capture(input.from === 'user' ? 'user.post' : 'direct.post', input)
      const { executionSource: _untrusted, ...message } = input
      return receipts.sendmessage({ ...message, ...(source ? { executionSource: source } : {}) }, options)
    },
    enqueueUserTurn(input, options) {
      if (input.recordUser === false) return legacy.enqueueUserTurn(input, options)
      const source = capture('user.post', input)
      return receipts.enqueueUserTurn({ ...input, ...(source ? { executionSource: source } : {}) }, options)
    },
    async receiveCallBridge(input) {
      capture('call.receive', input)
      const { from: _from, ...result } = await receipts.receiveCallBridge(input)
      return result
    },
  })
  if (!conversation) {
    const onLegacyMessage = legacy.onMessage
    legacy.append = async record => { await receipts.appendFromChild(record); await onLegacyMessage(record) }
  }
  const unwatch = aiControl.watch(state => { if (!state.paused && state.state === 'enabled') requestDrain() })
  const stop = () => stopped ??= (async () => {
    lifecycle.send({ type: 'STOP' })
    stopSignal.abort()
    for (const botId of [...awaiting.keys()]) releaseAwaiting(botId)
    unwatch()
    try { unwatchQueue?.() } catch (error) { report(error) }
    await draining; await Promise.allSettled([...drains])
  })()
  return { receipts, messenger, requestDrain, stop,
    // seat-clones port clone-delivery.
    releaseCloneDeliveries: (botId, cloneId) => receipts.releaseCloneDeliveries(botId, cloneId),
    recordCloneTurn: (botId, input) => receipts.recordCloneTurn(botId, input),
    start() { if (lifecycle.value === 'idle') { lifecycle.send({ type: 'START' }); unwatchQueue = transport.watchQueue(queueChanged); requestDrain() } },
    async close() {
      await stop()
      lifecycle.send({ type: 'CLOSE' })
      await Promise.allSettled([...saves]); await receipts.appendQueue
    },
  }
}
