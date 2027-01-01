import { open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BellTeamMessenger, forkSeatLabel } from './messenger.mjs'
import { receiptNext } from './conversation-receipt.mjs'
import { CLONE_ID, isCloneNumber, splitCloneAddress } from './direct-log-record.mjs'
import { ConversationStore } from './conversation-store.mjs'
import { memberIdentity } from './member-identity.mjs'
import { returnedExecutionError } from './execution-error.mjs'
import { readImageBytes } from './message-assets.mjs'
import { requireFiles, resolveOrigin } from './origin-reference.mjs'
import { createRunner } from './diagrams/runner.mjs'
import waitMachine from './receipt-wait.machine.json' with { type: 'json' }
import routeMachine from './receipt-route.machine.json' with { type: 'json' }

// A caller's invalid input answers 4xx at the HTTP edge (forward.md); an unlisted code stays a server fault (500).
const refusals = { MESSAGE_REQUIRED: 400, MESSAGE_INPUT_INVALID: 400, USER_TO_USER_NOT_ALLOWED: 400, SENDER_NOT_FOUND: 404 }
const fail = code => { throw Object.assign(new Error(code), { code }, refusals[code] ? { status: refusals[code] } : {}) }

// clone-route.md: both cloneRoute calls end within this; the module IPC default (60 s) would hold main deliveries.
export function withinCloneDeadline(promise, ms = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('CLONE_ROUTE_TIMEOUT'), { code: 'CLONE_ROUTE_TIMEOUT' })), ms)
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

// One parent instance owns this log; child writers use its registered append effect.
const remoteKeys = 'botId,code,deliveryId,schema,terminalId'
// Closed proof from execution (remote-seat.md); bound to this receipt's ID and target, else null.
export function remoteSeatNotStarted(error, deliveryId, botId) {
  const value = error?.remoteSeatNotStarted
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === remoteKeys
    && value.schema === 'bellteam.remote-seat-not-started.v1' && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(value.code)
    && typeof value.terminalId === 'string' && value.terminalId.length > 0 && value.terminalId.length <= 128 && !value.terminalId.includes('\0')
    && value.deliveryId === deliveryId && value.botId === botId ? value : null
}

export const RATE_LIMIT_WAIT = 'BOT_RATE_LIMIT_WAIT' // execution error code, effect=not_started, resetAt ISO string
const MAX_WAIT_MS = 6 * 60 * 60 * 1000 // unknown/too-far resetAt re-asks once per 6 h; execution answers the wait again if still limited
export class DurableMessageReceipts extends BellTeamMessenger {
  constructor({ root, dispatch, onPending = () => {}, onError = error => console.error(error), onLogCorruption = null, machineRow = null, deferred = () => false, cloneRoute = null, cloneRouteDeadlineMs, judgeLimitWait = null, judgeLimitWaitMs = 1000, ...options }) {
    const logPath = options.logPath ?? join(root, 'logs/direct-messages.jsonl')
    // log-append.md: the parent's reads report an isolated bad line to diagnostics, not only stderr.
    super({ ...options, logPath, // a471-reply-bubble-not-found: the parent holds the machine stream, so its store reads a me-<seq>-<part> row (reply / forward of a seat's bubble).
    ...((onLogCorruption || machineRow) && !options.store ? { store: new ConversationStore({ logPath, ...(onLogCorruption ? { onCorruption: onLogCorruption } : {}), ...(machineRow ? { machineRow } : {}) }) } : {}),
      onMessage: record => { if (!this.childRecords.has(record)) this.report(() => options.onMessage?.(record)) } })
    if (typeof dispatch !== 'function') fail('SAVED_DISPATCH_REQUIRED')
    this.dispatch = dispatch
    // a413: a target whose seat waits on its user (open question dialog) is not asked again until its owner releases it.
    this.deferred = deferred
    this.onPending = onPending
    this.onError = onError
    this.claims = new Map()
    this.lanes = new Map()
    this.executionSources = new Map()
    this.childRecords = new WeakSet()
    this.backoff = new Map() // receipt-wait.machine.json: deliveryId or clone lane botId#cloneId -> { state, failures, notBefore }; no entry = none; memory only, a restart tries once
    this.judgeLimitWait = judgeLimitWait
    this.judgeLimitWaitMs = judgeLimitWaitMs
    this.cloneRoute = cloneRoute
    this.cloneRouteDeadlineMs = cloneRouteDeadlineMs
    this.toMain = new Map() // receipt-route.machine.json in main: deliveryId -> { state, route }; the row then belongs to the main lane
    this.releases = new Map() // clone lane -> release count, so a release during an attempt is not lost
    this.cloneTurns = new Map()
  }

  async appendFromChild(record) {
    this.childRecords.add(record)
    try { await this.append(record) } finally { this.childRecords.delete(record) }
  }

  report(operation) {
    const report = error => {
      try { Promise.resolve(this.onError(error)).catch(failure => console.error(failure)) }
      catch (failure) { console.error(failure) }
    }
    try { Promise.resolve(operation()).catch(report) }
    catch (error) { report(error) }
  }

  async receive(input, { membersLease } = {}) {
    const allowed = ['from', 'target', 'message', 'image', 'images', 'executionSource', 'askerSeat', 'cloneId', 'replyTo', 'replyQuote', 'forward', 'share', 'files', 'repeatable', 'roomSend']
    if (!input || Object.keys(input).some(key => !allowed.includes(key))) fail('MESSAGE_INPUT_INVALID')
    const { from, message: comment, images: sent = input.image ? [input.image] : [], replyTo, replyQuote, forward, share, files: sentFiles } = input
    // lattice README "AI stop" S2: set by the chart sweep on a prompt a later sweep makes again.
    const { repeatable } = input
    if (repeatable !== undefined && typeof repeatable !== 'boolean') fail('MESSAGE_INPUT_INVALID')
    // rooms.md "一回の送信は一行": the mark the Owner's room post puts on every recipient's row.
    const { roomSend } = input
    if (roomSend !== undefined && (typeof roomSend !== 'string' || !roomSend || roomSend.length > 64 || from !== 'user' || input.target === 'user')) fail('MESSAGE_INPUT_INVALID')
    const address = splitCloneAddress(input.target)
    const target = address.botId, cloneId = address.cloneId ?? input.cloneId ?? null
    if (cloneId !== null && (!CLONE_ID.test(cloneId) || target === 'user' || (input.cloneId !== undefined && input.cloneId !== cloneId))) fail('MESSAGE_INPUT_INVALID')
    await this.bots.refresh?.(membersLease === undefined ? undefined : { membersLease })
    if (!['user', 'scheduler'].includes(from) && !this.bots.has(from)) fail('SENDER_NOT_FOUND')
    if (target === 'user' && from === 'user') fail('USER_TO_USER_NOT_ALLOWED')
    if (target !== 'user' && !this.bots.has(target)) fail('BOT_NOT_FOUND')
    if (typeof comment !== 'string' || !Array.isArray(sent)) fail('MESSAGE_REQUIRED')
    if (target !== 'user') await this.requireAccess({ from, target })
    if ((replyTo !== undefined || replyQuote !== undefined) && (from !== 'user' || target === 'user' || replyTo === undefined)) fail('MESSAGE_INPUT_INVALID')
    if ((forward !== undefined || share !== undefined || sentFiles !== undefined) && (from !== 'user' || target === 'user')) fail('MESSAGE_INPUT_INVALID')
    // forward.md: the same origin and file handling as Messenger.prepareUserTurn; refusals carry a 4xx status.
    let images = sent
    const files = sentFiles === undefined ? [] : requireFiles(sentFiles)
    const origin = await resolveOrigin({ message: comment, forward, share, replyTo, images, forwardSource: this.forwardSource, nameOf: id => memberIdentity(this.bots, id).name })
    const message = origin ? origin.message : comment
    if (!message.length && !images.length && !origin?.copy.length && !files.length) fail('MESSAGE_REQUIRED')
    const reply = replyTo === undefined ? null : await this.replyReference(target, replyTo, replyQuote)
    const deliveryId = this.deliveryId()
    if (images.length && !this.assets) fail('IMAGE_STORAGE_REQUIRED')
    if ((origin?.copy.length || files.length) && !this.assets) fail('IMAGE_STORAGE_REQUIRED')
    // 'scheduler' is no Bot: its assets live under the target's dir (see messenger.prepareDirect).
    const owner = from === 'scheduler' ? target : from
    const imageAssets = images.length ? await this.assets.saveAll({ owner, id: deliveryId, images }) : []
    const fileAssets = files.length ? await this.assets.saveFiles({ owner, id: deliveryId, files }) : []
    const copied = origin?.copy.length ? await this.assets.copyAll({ owner, id: deliveryId, sources: origin.copy }) : null
    if (copied) images = [...images, ...copied.images]
    // askerSeat is bound by the seat MCP (SK08); the saved from_seat makes the dispatch envelope read 「（分身）」.
    const fromSeat = forkSeatLabel(input.askerSeat)
    // clone-chat.md: the display number is stamped once, here, so 「→ 分身N」 survives fold and restart.
    const number = cloneId ? await this.cloneNumberOf(target, cloneId) : undefined
    const label = { ...(fromSeat ? { from_seat: fromSeat } : {}), ...(cloneId ? { to_seat: { kind: 'clone', clone_id: cloneId, ...(isCloneNumber(number) ? { number } : {}) } } : {}) }
    const record = { ...this.record({ deliveryId, from, target, message, images, imageAssets: [...imageAssets, ...(copied?.assets ?? [])], fileAssets,
      delivery: target === 'user' ? 'delivered' : 'queued', label, replyTo: reply, origin: origin?.origin }), durable_receipt: true, ...(repeatable ? { repeatable } : {}), ...(roomSend ? { room_send: roomSend } : {}) }
    if (input.executionSource) this.executionSources.set(deliveryId, input.executionSource)
    let receipt
    try { receipt = await this.saveReceipt(record) }
    catch (error) { this.executionSources.delete(deliveryId); throw error }
    // limit-wait.md "Part 2": only a Bot sender reads this, to ask somebody else in time.
    if (receipt.delivery !== 'queued' || !this.bots.has(from)) return receipt
    const waiting = await this.limitWaitOf(target, cloneId)
    return waiting ? { ...receipt, waiting: { code: RATE_LIMIT_WAIT, resetAt: waiting.resetAt ?? null } } : receipt
  }

  // Asked after the save and bounded: a failed or slow judge leaves the plain queued answer.
  async limitWaitOf(botId, cloneId) {
    if (!this.judgeLimitWait) return null
    let timer
    const late = new Promise(resolve => { timer = setTimeout(resolve, this.judgeLimitWaitMs, null) })
    try { return await Promise.race([this.judgeLimitWait(botId, { cloneId }), late]) }
    catch { return null }
    finally { clearTimeout(timer) }
  }

  // A label only: an unavailable clone list leaves the row unnumbered and never refuses the send.
  async cloneNumberOf(botId, cloneId) {
    try { return (await withinCloneDeadline(this.cloneRoute.listActive(botId), this.cloneRouteDeadlineMs)).find(row => row.cloneId === cloneId)?.cloneNumber }
    catch { return undefined }
  }

  // Appends and fsyncs the directory, which also commits a newly created log name.
  async appendDurable(record) {
    await this.append(record)
    const directory = await open(dirname(this.logPath), 'r')
    try { await directory.sync() } finally { await directory.close() }
  }

  async saveReceipt(record) {
    for (const asset of record.image_assets ?? []) {
      const file = await open(join(this.assets.directory(asset.owner), asset.file), 'r')
      try { await file.sync() } finally { await file.close() }
      const directory = await open(this.assets.directory(asset.owner), 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
    await this.appendDurable(record)
    if (record.target !== 'user') this.report(() => this.onPending(record.delivery_id))
    return { delivery: record.delivery, delivery_id: record.delivery_id, from: record.from, target: record.target }
  }

  sendmessage(input, options) { return this.receive(input, options) }
  enqueueUserTurn(input, options) {
    if (input.recordUser === false) fail('UNRECORDED_TURN_REQUIRES_LEGACY_PORT')
    const { recordUser: _recordUser, ...message } = input
    return this.receive({ ...message, from: 'user' }, options)
  }

  async receiveCallBridge(input) {
    const { event, session_id: sessionId, target_id: target, source_system: sourceSystem, source_id: sourceId,
      source_label: sourceLabel, message, reply_required: replyRequired = true, seq = null } = input
    if (Object.keys(input).some(key => !['event', 'session_id', 'target_id', 'source_system', 'source_id', 'source_label', 'message', 'reply_required', 'seq'].includes(key))
      || !['session.message', 'session.reply'].includes(event)
      || [sessionId, target, sourceSystem, sourceId, sourceLabel].some(value => typeof value !== 'string' || !value)
      || typeof message !== 'string' || !message || typeof replyRequired !== 'boolean'
      || seq !== null && !Number.isFinite(seq)) fail('CALL_MESSAGE_INVALID')
    await this.bots.refresh?.()
    if (!this.bots.has(target)) fail('BOT_NOT_FOUND')
    const from = `call-bridge:${sourceSystem}:${sourceId}`
    await this.requireAccess({ from, target })
    return this.saveReceipt({ schema: 'bellteam.direct-message.v1', delivery_id: this.deliveryId(), at: this.now(),
      from, target, from_identity: { id: from, name: sourceLabel, system: sourceSystem, position: sourceSystem, role: '通話相手' },
      target_identity: memberIdentity(this.bots, target), message, image: false, delivery: 'queued', durable_receipt: true,
      session_id: sessionId, call_event: event, call_seq: seq, call_reply_required: replyRequired })
  }

  // clone-chat.md port: one interim or final word of a clone's turn, drawn in the Bot's chat and delivered to nobody.
  // accepted = the row is fsynced; the same id is never saved twice.
  recordCloneTurn(botId, input = {}) {
    const { cloneId, number, turnId, kind, seq, text, at } = input
    const time = typeof at === 'string' ? Date.parse(at) : NaN
    if (typeof botId !== 'string' || !botId || !CLONE_ID.test(cloneId ?? '') || (number !== undefined && !isCloneNumber(number))
      || typeof turnId !== 'string' || !/^[^\s\0]{1,200}$/u.test(turnId) || !['interim', 'answer'].includes(kind)
      || !Number.isSafeInteger(seq) || seq < 0 || typeof text !== 'string' || !text || Number.isNaN(time)) {
      return Promise.reject(Object.assign(new Error('MESSAGE_INPUT_INVALID'), { code: 'MESSAGE_INPUT_INVALID', status: 400 }))
    }
    const id = `clone-${cloneId}-${turnId}-${kind}-${seq}`
    const save = async () => {
      if (await this.store.hasInterim(botId, id)) return { accepted: true, id }
      await this.bots.refresh?.()
      if (!this.bots.has(botId)) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
      await this.appendDurable({ schema: 'bellteam.interim-word.v1', id, at: new Date(time).toISOString(), bot: botId, group_id: turnId, text,
        ...(kind === 'answer' ? { kind } : {}), from_seat: { kind: 'clone', clone_id: cloneId, ...(number === undefined ? {} : { number }) },
        from_identity: memberIdentity(this.bots, botId) })
      return { accepted: true, id }
    }
    const key = `${botId}\0${id}`
    const attempt = (this.cloneTurns.get(key) ?? Promise.resolve()).catch(() => {}).then(save)
    this.cloneTurns.set(key, attempt)
    const clear = () => { if (this.cloneTurns.get(key) === attempt) this.cloneTurns.delete(key) }
    attempt.then(clear, clear)
    return attempt
  }

  // SC4a release: the route of this clone stopped being `wait`; ask its queued rows again now.
  releaseCloneDeliveries(botId, cloneId) {
    const lane = `${botId}#${cloneId}`
    this.releases.set(lane, (this.releases.get(lane) ?? 0) + 1)
    this.endWait(lane, 'LANE_RELEASED')
    this.report(() => this.onPending(lane))
  }

  laneOf(record) {
    return record.to_seat && !this.toMain.has(record.delivery_id) ? `${record.target}#${record.to_seat.clone_id}` : record.target
  }

  // Resolved before the row is marked dispatching, so a waiting clone writes no status rows.
  async resolveCloneRoute(record) {
    const moved = this.toMain.get(record.delivery_id)?.route
    if (moved) return moved
    if (!this.bots.has(record.target)) await this.bots.refresh?.()
    let route = { route: 'main', taskKeys: [], state: null }
    if (this.cloneRoute && this.bots.has(record.target)) {
      try { route = await withinCloneDeadline(this.cloneRoute.resolveTarget(record.target, record.to_seat.clone_id), this.cloneRouteDeadlineMs) }
      catch { return { route: 'wait' } }
    }
    if (route?.route === 'clone' && typeof route.sessionName === 'string' && route.sessionName) return route
    return route?.route === 'main' ? route : { route: 'wait' }
  }

  async pending() {
    return this.store.durableQueued()
  }

  dispatchSaved(deliveryId) {
    if (typeof deliveryId !== 'string' || !deliveryId) return Promise.reject(new Error('DELIVERY_ID_REQUIRED'))
    if (this.claims.has(deliveryId)) return this.claims.get(deliveryId)
    this.claimWatch?.add(deliveryId)
    const attempt = this.runSaved(deliveryId)
    this.claims.set(deliveryId, attempt)
    const clear = () => this.claims.delete(deliveryId)
    attempt.then(clear, clear)
    return attempt
  }

  // lattice README "AI stop" S3, called at resume before the first drain: close the queued rows a later sweep makes again.
  // Each row is taken through `claims`, so an attempt still in flight cannot write `queued` over `stopped`.
  async settleRepeatable() {
    const settled = []
    // A row in an attempt reads `dispatching` now and may go back to `queued`: take every claim alive during the read too.
    const ids = this.claimWatch = new Set(this.claims.keys())
    for (const row of await this.pending()) ids.add(row.delivery_id)
    this.claimWatch = null
    for (const id of ids) {
      if ((await this.store.durableOf(id))[0]?.repeatable !== true) continue // never changes on a saved row
      while (this.claims.has(id)) await this.claims.get(id).catch(() => {}) // no await between this and claims.set
      const claim = (async () => {
        const delivery = (await this.store.durableOf(id))[0].delivery
        if (delivery !== 'queued') return { delivery_id: id, delivery, dispatched: false }
        await this.appendDeliveryStatus(id, receiptNext({ type: 'SETTLE' }, delivery))
        this.endWait(id, 'SETTLED')
        this.executionSources.delete(id)
        this.settleRoute(id)
        settled.push(id)
        return { delivery_id: id, delivery: 'stopped', dispatched: false }
      })()
      this.claims.set(id, claim)
      try { await claim } finally { this.claims.delete(id) }
    }
    return settled
  }

  async runSaved(deliveryId) {
    const matches = await this.store.durableOf(deliveryId)
    const originals = await this.store.byId(deliveryId)
    if (originals.length !== 1) fail('DURABLE_RECEIPT_NOT_FOUND')
    if (matches.length !== 1 || matches[0].durable_receipt !== true) fail('DURABLE_RECEIPT_NOT_FOUND')
    const record = matches[0]
    if (record.delivery !== 'queued') { this.endWait(deliveryId, 'SETTLED'); this.settleRoute(deliveryId); return { delivery_id: deliveryId, delivery: record.delivery, dispatched: false } }
    // A v4 clone fold handoff left unsent: its turn would ask for the removed clone_fold_ack; the fold now writes a task note.
    if (deliveryId.startsWith('handoff-')) { await this.appendDeliveryStatus(deliveryId, receiptNext({ type: 'SETTLE' }, record.delivery)); return { delivery_id: deliveryId, delivery: 'stopped', dispatched: false } }
    let route = null
    let cloneLane = null
    if (record.to_seat) {
      const lane = `${record.target}#${record.to_seat.clone_id}`
      const moved = this.toMain.has(deliveryId)
      route = await this.resolveCloneRoute(record)
      if (route.route === 'wait') {
        this.delayAsk(lane)
        return { delivery_id: deliveryId, delivery: 'queued', dispatched: false }
      }
      if (route.route === 'main' && !moved) {
        // The main lane sends it, in saved order and under the main seat's holds.
        this.routeToMain(deliveryId, route)
        this.endWait(lane, 'HANDED_OFF')
        this.report(() => this.onPending(deliveryId))
        return { delivery_id: deliveryId, delivery: 'queued', dispatched: false }
      }
      if (route.route === 'clone') cloneLane = lane
    }
    await this.appendDeliveryStatus(deliveryId, receiptNext({ type: 'DISPATCH' }, record.delivery))
    let observed = false
    const callbacks = this.notificationCallbacks(record.target, deliveryId, record.session_id ? 'call' : 'direct')
    const prepared = { target: record.target, deliveryId, startedAt: this.now(), turnEndByExecution: record.from === 'user' && !cloneLane }
    // Never awaited by execution: the Owner turn's report waits here for the saved reply row, so its window holds the reply.
    const replySaved = Promise.withResolvers()
    const turnEnd = window => void replySaved.promise.then(() => this.onTurnEnd({ botId: record.target, context: 'owner', ...window, endedAt: this.now() }))
    let result
    try {
      const options = {
        record,
        ...(route ? { route } : {}),
        ...(this.executionSources.has(deliveryId) ? { executionSource: this.executionSources.get(deliveryId) } : {}),
        // Saved assets are private to UID1001; execution creates its own seat-readable temporary copy.
        images: await Promise.all((record.image_assets ?? []).map(async asset => ({ mime: asset.mime,
          data: (await readImageBytes({ path: join(this.assets.directory(asset.owner), asset.file) }, this.assets.maxBytes)).toString('base64') }))),
        files: await Promise.all((record.file_assets ?? []).map(async asset => ({ name: asset.name, mime: asset.mime,
          data: (await readFile(join(this.assets.directory(asset.owner), asset.file))).toString('base64') }))),
        queue: { context: 'direct', contextId: record.target, groupId: deliveryId, from: record.from,
          fromName: record.from_identity?.name ?? record.from, target: record.target, message: record.message,
          ...(record.session_id ? { call: { sessionId: record.session_id, event: record.call_event, seq: record.call_seq } } : {}) },
        callbacks: { ...callbacks,
          onStatus: (status, error, tracking, mark) => {
            observed ||= ['running', 'steered', 'delivered'].includes(status) || tracking?.admission === 'accepted'
            if (!['running', 'steered', 'delivered', 'failed', 'stopped'].includes(status)) fail('DISPATCH_STATUS_INVALID')
            return callbacks.onStatus(status, error, tracking, mark)
          },
          onStreamReply: () => { prepared.stream = true }, // a471: the answer row of a machine seat's turn is labelled stream:true (not drawn), as in messenger.startUserTurn
          ...(prepared.turnEndByExecution ? { onTurnEnd: turnEnd } : {}),
          onUserComplete: async reply => { const saved = await this.finishUserTurn(prepared, reply); replySaved.resolve(); return saved },
        },
      }
      result = await this.dispatch(options)
      if (!['running', 'steered', 'delivered'].includes(result?.delivery)) fail('DISPATCH_RESULT_INVALID')
    } catch (error) {
      const latest = (await this.store.durableOf(deliveryId))[0]
      const saved = latest?.delivery
      // A saved failed status stays failed only when Aiterm's typed frame proves the input never started, so the
      // history shows undelivered; an unproven failure after invocation stays unknown and is never replayed.
      const executionError = returnedExecutionError(error?.executionError)
      const staleTerminal = !observed && saved === 'failed' && executionError?.code === 'EXECUTION_STALE_GENERATION'
        && executionError.effect === 'not_started'
      const unsent = saved === 'failed' && executionError?.effect === 'not_started'
      // durable-receipt.md: a remote launch refused before anything started waits queued for terminals' available.
      const remoteWaiting = !observed && ['failed', 'dispatching'].includes(saved) && remoteSeatNotStarted(error, deliveryId, record.target)
      // A target Bot that no longer exists never comes back: the unstarted receipt ends failed (no ask, no backoff).
      const gone = !observed && error?.effect === 'not_started' && /^BOT_NOT_FOUND\b/.test(error?.code ?? error?.message ?? '')
      const delivery = gone ? 'failed' : staleTerminal || remoteWaiting ? 'queued' : !observed && error?.effect === 'not_started' ? 'queued'
        : unsent || (observed && saved !== 'dispatching') ? saved : 'unknown'
      if (latest?.delivery !== delivery) await this.appendDeliveryStatus(deliveryId, receiptNext({ type: 'DISPATCH_ERROR', value: delivery }, saved))
      if (delivery !== 'queued') this.executionSources.delete(deliveryId)
      // BugHub 3beb1932: a plain not-started launch refusal has no release event, so its next ask waits longer each time;
      // hold, awaiting-user, stale-swap and remote proofs keep their own release events and are asked at once.
      // rate-limit-wait: a known-limited harness with no fallback holds the receipt queued until resetAt (or releaseRateLimitWait).
      // A clone row has no queue-change release of its own, so every other queued refusal of it takes the lane's growing wait.
      const key = cloneLane ?? deliveryId
      if (delivery === 'queued' && !observed && error?.code === RATE_LIMIT_WAIT) this.waitUntilReset(key, record.target, error.resetAt)
      else if (delivery === 'queued' && (cloneLane || (!observed && !staleTerminal && !remoteWaiting && !['BOT_UPDATE_HOLD', 'BOT_AWAITING_USER'].includes(error?.code)))) this.delayAsk(key)
      else this.endWait(key, delivery === 'queued' ? 'HANDED_OFF' : 'SETTLED')
      if (delivery !== 'queued') this.settleRoute(deliveryId)
      return { delivery_id: deliveryId, delivery, dispatched: false }
    }
    // A synchronous completion callback may already have saved a terminal status.
    const latest = (await this.store.byId(deliveryId))[0]
    if (latest.delivery === 'dispatching') await this.appendDeliveryStatus(deliveryId, receiptNext({ type: 'RESULT', value: result.delivery }, latest.delivery))
    this.executionSources.delete(deliveryId)
    this.endWait(cloneLane ?? deliveryId, 'SETTLED') // accepted: the wait ends
    this.settleRoute(deliveryId)
    return { delivery_id: deliveryId, delivery: result.delivery, dispatched: true }
  }

  routeToMain(deliveryId, route) {
    const state = createRunner(routeMachine)
    state.send({ type: 'ROUTED_MAIN' })
    this.toMain.set(deliveryId, { state, route })
  }

  settleRoute(deliveryId) {
    this.toMain.get(deliveryId)?.state.send({ type: 'SETTLED' })
    this.toMain.delete(deliveryId)
  }

  // A new entry per wait, so a spent timer of an earlier one cannot end this one.
  startWait(key, type, data) {
    const state = this.backoff.get(key)?.state ?? createRunner(waitMachine)
    state.send({ type })
    const entry = { state, ...data }
    this.backoff.set(key, entry)
    return entry
  }

  waitTimer(key, entry) {
    entry.notBefore = 0
    if (this.backoff.get(key) === entry) entry.state.send({ type: 'TIMER' })
    this.report(() => this.onPending(key))
  }

  endWait(key, type) {
    const entry = this.backoff.get(key)
    if (!entry) return
    entry.state.send({ type })
    if (entry.state.value === 'none') this.backoff.delete(key)
  }

  // 1 s, doubling to 60 s; the timer asks once when the wait ends, the drain skips the ID until then.
  delayAsk(deliveryId) {
    const failures = (this.backoff.get(deliveryId)?.failures ?? 0) + 1
    const wait = Math.min(1000 * 2 ** (failures - 1), 60_000)
    const entry = this.startWait(deliveryId, 'DELAY', { failures, notBefore: Date.now() + wait })
    // The timer clock can fire before Date.now() reaches notBefore: end the wait here, or the drain skips the ID and this spent timer never asks again.
    setTimeout(() => this.waitTimer(deliveryId, entry), wait).unref?.()
  }

  // Holds one ID without calling execution until resetAt; memory only (a restart tries once, and execution answers the wait again).
  // Self-exit: resetAt elapsing (timer), releaseRateLimitWait (slot/fallback freed or Owner reset), acceptance or any terminal status.
  waitUntilReset(deliveryId, target, resetAt) {
    const at = Date.parse(resetAt)
    const wait = Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 1000), MAX_WAIT_MS) : MAX_WAIT_MS
    clearTimeout(this.backoff.get(deliveryId)?.timer)
    const entry = this.startWait(deliveryId, 'RATE_LIMITED', { failures: 0, notBefore: Date.now() + wait, target })
    entry.timer = setTimeout(() => this.waitTimer(deliveryId, entry), wait) // same early-timer rule as delayAsk
    entry.timer.unref?.()
  }

  // Public port for execution/accounts: a limit ended early (slot or fallback free, Owner cleared it). Re-asks each waiting ID once.
  releaseRateLimitWait({ target } = {}) {
    const ids = [...this.backoff].filter(([, entry]) => ['limited', 'limitDue'].includes(entry.state.value) && (!target || entry.target === target)).map(([id]) => id)
    for (const id of ids) { clearTimeout(this.backoff.get(id).timer); this.endWait(id, 'LIMIT_RELEASED'); this.report(() => this.onPending(id)) }
    return ids
  }

  // One lane per target (per target#cloneId for clone rows): a seat's slow or failing acceptance never delays another target's saved input.
  // Inside a lane the saved order holds and each ID is attempted once; the lane keeps draining its target
  // until nothing new is queued, so a record saved meanwhile joins it instead of waiting for a new drain.
  drainTarget(target) {
    const running = this.lanes.get(target)
    // A record saved while the lane was ending is drained by a fresh lane after it, never left queued.
    if (running) return running.then(() => this.drainTarget(target), () => this.drainTarget(target))
    const seen = new Set(), results = []
    const waiting = id => this.backoff.get(id)?.notBefore > Date.now()
    // A clone lane waits as a whole, so its saved order holds; only the main lane has the awaiting-user hold.
    const clone = target.includes('#')
    const held = () => clone ? waiting(target) : this.deferred(target)
    const next = async () => held() ? undefined : (await this.pending()).find(record => this.laneOf(record) === target && !seen.has(record.delivery_id) && !waiting(record.delivery_id))
    const lane = (async () => {
      for (let record = await next(); record; record = await next()) {
        const released = this.releases.get(target)
        const result = await this.dispatchSaved(record.delivery_id)
        if (clone && result.delivery === 'queued' && !this.toMain.has(record.delivery_id)) {
          if (this.releases.get(target) !== released) { this.endWait(target, 'HANDED_OFF'); continue }
          results.push(result)
          break
        }
        seen.add(record.delivery_id)
        results.push(result)
      }
      return results
    })()
    this.lanes.set(target, lane)
    return lane.finally(() => this.lanes.delete(target))
  }

  async drain() {
    const targets = new Set((await this.pending()).map(record => this.laneOf(record)).filter(target => target.includes('#') || !this.deferred(target)))
    return (await Promise.all([...targets].map(target => this.drainTarget(target)))).flat()
  }
}
