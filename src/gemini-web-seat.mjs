// gw05 (docs/architecture/modules/execution/gemini-web-seat.md): a gemini-web seat has no Aiterm session. Its turn is one call of the
// gemini-web module's port; execution keeps the delivery callbacks, the stop, the wait for the Owner's Google login and the seatStream relay.
import { stoppedError } from './bot-execution-errors.mjs'
import { sendText } from './execution-transport.mjs'
import { forkFailureReason } from './aiterm-transport.mjs'

export const GEMINI_WEB = 'gemini-web'
export const GEMINI_WEB_LOGIN = 'GEMINI_WEB_LOGIN'
export const GEMINI_WEB_RATE_LIMITED = 'GEMINI_WEB_RATE_LIMITED'
// turn()'s answer for a steer whose turn ended before anything was typed: submit routes the same job again.
export const REROUTE = Symbol('gemini-web-reroute')
export const UPDATE_STOP_NOTICE = 'BellTeamの更新で、このターンを中断しました。入力は届いている可能性があるため、自動では送り直しません。'
const NOTICE = 'Gemini Webにログインしてください。ログインが済むと続きを送ります'

const unavailable = message => Object.assign(new Error(message), { code: 'GEMINI_WEB_UNAVAILABLE', status: 503, effect: 'not_started' })
export const rateLimitWait = (notice, resetAt, switching = false) => Object.assign(new Error(`BOT_RATE_LIMIT_WAIT: ${notice ?? 'the Gemini Web model is limited'}`),
  { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt, switching })
const busyRefusal = botId => Object.assign(new Error(`この席は前のターンを実行中です。終わってから届けます (${botId})`),
  { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started', awaitingReason: 'SEAT_TURN_RUNNING' })
// wait-contract.md "Turn-end failure": a sent turn that ran out of time or hit the limit ended on Gemini's side, not in our tracking.
const markTurnEnd = error => {
  if (error?.code !== 'GEMINI_WEB_REPLY_TIMEOUT' && error?.code !== GEMINI_WEB_RATE_LIMITED) return
  const limited = error.code === GEMINI_WEB_RATE_LIMITED
  Object.assign(error, { turnCompleted: true, waitOutcome: limited ? 'rate_limited' : 'error', failureCategory: limited ? 'rate_limited' : 'other' })
}
// gemini-web-seat.md "Nothing typed yet": a browser lost before anything was typed; the receipt keeps the same ID queued.
const BROWSER_LOST = new Set(['BROWSER_CDP_CLOSED', 'BROWSER_SIDECAR_UNAVAILABLE', 'BROWSER_RUNTIME_UPDATING'])
const browserWait = (error, botId) => {
  try { process.stderr.write(`BellTeam gemini-web waits for the browser: ${botId} ${error.code}\n`) } catch { /* logging only */ }
  return Object.assign(new Error(`ブラウザの再起動を待ってから届けます (${botId})`, { cause: error }), { code: 'BOT_BROWSER_WAIT', status: 503, effect: 'not_started' })
}
// A turn refused with one of these is asked again under the same ID, so it runs no turn-end report (gemini-web-seat.md "Turn-end report").
const REQUEUED = new Set(['BOT_AWAITING_USER', 'BOT_RATE_LIMIT_WAIT', 'BOT_BROWSER_WAIT', 'BOT_UPDATE_HOLD'])
const loginRefusal = (notice, botId) => Object.assign(new Error(`${notice ?? NOTICE} (${botId})`),
  { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started', awaitingReason: GEMINI_WEB_LOGIN })

export class GeminiWebSeats {
  // port: {ready, watch, run, stop, steer?} or null; seatStream: conversation's {ingest} or null; jobsOf(botId): the running DeliveryJobs of that Bot.
  constructor({ port = null, imageTray = null, seatStream = null, assertBrowserInput = () => {}, emitQueue = () => {}, emitChange = () => {}, imageFiles, removeImages, jobsOf = () => [], onWork = () => {}, limits = null, now = () => new Date().toISOString() } = {}) {
    Object.assign(this, { port, imageTray, seatStream, assertBrowserInput, emitQueue, emitChange, imageFiles, removeImages, jobsOf, onWork, limits, now })
    this.running = new Set() // botIds whose port.run is in flight: the one fact AitermTransport.runningState reads (this seat has no Aiterm observation)
    this.waits = new Map() // botId -> {code, action, terminalId: null, at}: the Owner has not logged in to Gemini yet
    this.tails = new Set() // botIds with a turn in flight (one turn at a time per Bot)
    this.ends = new Map() // botId -> promise settled when that turn's finally has cleared tails/running (BR-N2: a drain after a stop must not meet SEAT_TURN_RUNNING)
    this.refused = new Set() // botIds that turned a delivery away while busy: the turn's end re-drains the queue
    this.mains = new Map() // botId -> the job of the turn in tails
    this.reports = new Map() // botId -> startedAt of the oldest delivered turn whose report has not run yet
    this.steers = new Map() // steer job -> {pasted, halted} (gemini-web-seat.md "Steer into a running turn")
    this.streams = new Map() // botId -> {launch, n, cursor, tail}
    this.launches = 0
    this.forkRuns = new Map() // sessionName -> {botId, abort, ended}: running forks (fork.md "gemini-web"); never mixed with the main's tails/running/waits/streams
    this.unwatch = port?.watch?.(change => this.changed(change)) ?? null
  }

  owns(bot) { return bot?.harness === GEMINI_WEB }

  // Same fact as machineStreams.displays for the Aiterm seats (gemini-web-seat.md "One chat item per reply"): the chat is drawn from the stream.
  displays() { return this.seatStream?.displayFromStream === true && typeof this.seatStream?.ingest === 'function' }

  notice(botId) {
    const wait = this.waits.get(botId)
    return wait ? { code: wait.code, action: wait.action, terminalId: null, at: wait.at } : null
  }

  // The login wait: BOT_AWAITING_USER, not_started. The durable receipt keeps the same ID queued; `watch` ready drains it.
  gate(bot) {
    if (!this.port) throw unavailable('Gemini Webの席はこの本体では使えません')
    const ready = this.port.ready(bot.id)
    if (ready?.state !== 'login_required') { this.clear(bot.id); return }
    const held = this.waits.get(bot.id), action = ready.notice ?? NOTICE
    this.waits.set(bot.id, { code: GEMINI_WEB_LOGIN, action, terminalId: null, at: held?.action === action ? held.at : this.now() })
    if (held?.action !== action) this.emitChange()
    throw loginRefusal(action, bot.id)
  }

  clear(botId) { if (this.waits.delete(botId)) this.emitChange() }

  changed(change) {
    for (const botId of [...this.waits.keys()]) {
      if (change?.botId && change.botId !== botId) continue
      if (change?.state !== 'ready') continue
      this.clear(botId)
      this.emitQueue({ bot: { id: botId } })
    }
  }

  async turn(job, message, options) {
    const { check, images = [], files = [], onStatus, onAnswer, onTurnEnd, transcript, accepted } = options
    const bot = job.bot
    if (!this.port) throw unavailable('Gemini Webの席はこの本体では使えません')
    // Nothing is typed until accept() / paste(): a failure before that is a not-started launch failure.
    job.inputMayHaveStarted = false
    job.deliveryStage = 'BOT_LAUNCH_FAILED'
    // browser-runtime restart hold (update-hold.md H8): refused before anything is typed, the row stays queued.
    this.assertBrowserInput()
    // A busy seat refuses at once like an Aiterm seat with a running turn: the durable row stays queued (waiting here would hold it dispatching, orphaned by a Body swap).
    if (this.tails.has(bot.id)) {
      // port.steer has no file input: a message with an attachment waits for the turn's end.
      if (this.port.steer && !files.length) return this.steer(job, message, options)
      this.refused.add(bot.id)
      throw busyRefusal(bot.id)
    }
    this.tails.add(bot.id)
    this.mains.set(bot.id, job)
    let end
    this.ends.set(bot.id, new Promise(resolve => { end = resolve }))
    let temporary = [], turnToken = null, completed = false, requeued = false
    const startedAt = this.now()
    try {
      check()
      this.gate(bot)
      // Images with bytes go to the port in memory: a 0600 /tmp file of this uid is unreadable to the port's uid (EACCES). Only path-only images and non-image files use temporary files.
      const inline = images.filter(image => typeof image.data === 'string').map(image => ({ data: image.data, mime: image.mime || 'image/png' }))
      temporary = await this.imageFiles(images.filter(image => typeof image.data !== 'string'), files)
      // IT-01: the tool-image tray of this main turn; a fork never opens one (forkInquiry).
      turnToken = this.imageTray?.beginTurn(bot.id) ?? null
      const stream = this.stream(bot.id)
      this.running.add(bot.id); this.onWork(bot.id)
      // Accepted at the first event, and the port's `sent` event is the first one (the page is open and signed in, the text goes in next): a login lost before that is not counted as sent and the receipt queues it (README section 4). No timer: a cold page can take longer than any bound to find itself signed out.
      // 'running' is reported only once the port has sent (the first event), never before port.run: a receipt that saw 'running' counts the delivery as started and would not re-queue a pre-send login refusal (orphaned running rows).
      let started = false, running = null
      const accept = () => {
        started = true
        job.inputMayHaveStarted = true
        job.deliveryStage = 'BOT_DELIVERY_FAILED'
        running = Promise.resolve(onStatus?.('running')).then(() => accepted())
        running.catch(() => {}) // surfaced at the await below once the turn ends; a refused status write must not become an unhandled rejection
      }
      let result
      try {
        result = await this.port.run({ botId: bot.id, projectRoot: bot.projectRoot, text: sendText(message, temporary, { paths: false }),
          images: [...inline, ...temporary.filter(file => !file.attachment).map(file => file.path)],
          files: temporary.filter(file => file.attachment).map(file => ({ path: file.path, ...file.attachment })),
          mode: 'main', ...settingsOf(bot), signal: job.controller.signal, emit: event => { if (!started) accept(); this.project(stream, event) } })
      } catch (error) {
        if (error?.code === 'ABORT_ERR' || job.stopped) throw stoppedError()
        if (error?.code === 'GEMINI_WEB_AUTH_REQUIRED') {
          this.waits.set(bot.id, { code: GEMINI_WEB_LOGIN, action: NOTICE, terminalId: null, at: this.now() }); this.emitChange()
          // Before the first event or 3 s nothing counts as sent and the receipt queues it. After that tools may have run: it fails visibly, never sent twice.
          if (!started) throw loginRefusal(undefined, bot.id)
        }
        if (error?.code === GEMINI_WEB_RATE_LIMITED && this.limits) {
          const { resetAt, switching } = await this.limits.record(bot, error)
          // Nothing typed: the receipt keeps the same ID and the next delivery takes the fallback. After sent it fails visibly.
          if (!started) {
            // Not a discard: an aborted tray would swallow the images of the fallback seat that takes this delivery next.
            turnToken = null
            await this.imageTray?.forget(bot.id)
            throw rateLimitWait(error.notice, resetAt, switching)
          }
        }
        if (started) markTurnEnd(error)
        else if (BROWSER_LOST.has(error?.code)) {
          turnToken = null
          await this.imageTray?.forget(bot.id)
          throw browserWait(error, bot.id)
        }
        throw error
      } finally {
        this.running.delete(bot.id); this.onWork(bot.id); this.project(stream, null); await stream.tail
        // A failed turn too: acceptance settles before the failure path reads it.
        if (running) await running.catch(() => {})
      }
      if (!started) accept()
      await running
      const text = typeof result?.text === 'string' ? result.text : ''
      if (!transcript && onAnswer && !this.displays() && text.trim()) await onAnswer(text)
      await onStatus?.('delivered')
      completed = true
      if (onTurnEnd && !this.reports.has(bot.id)) this.reports.set(bot.id, startedAt)
      return transcript ? text : { delivery: 'delivered' }
    } catch (error) {
      requeued = REQUEUED.has(error?.code)
      throw error
    } finally {
      await this.removeImages(temporary).catch(() => {})
      this.tails.delete(bot.id)
      this.mains.delete(bot.id)
      this.ends.delete(bot.id); end()
      if (this.refused.delete(bot.id)) this.emitQueue({ bot: { id: bot.id } })
      const tray = () => (turnToken !== null ? this.endTray(bot.id, turnToken, completed) : 0)
      // Only this turn's own onTurnEnd is called (an earlier delivery's lease is gone), and never ahead of an image follow-up or into a running turn.
      const report = followUps => {
        const since = this.reports.get(bot.id)
        if (since === undefined || !onTurnEnd || requeued || job.stopped || followUps || this.tails.has(bot.id)) return
        this.reports.delete(bot.id)
        onTurnEnd({ startedAt: since, endedAt: this.now() })
      }
      // A transcript (Owner) turn returns its reply text to the caller, so tray and report wait one macrotask: the reply row precedes the attachment row. shortcut: setImmediate is ordering, not a guarantee; upgrade if the caller exposes its reply-row completion.
      // A failed Owner turn leaves the pending report: conversation drops a failed turn's callback.
      if (!transcript) report(await tray())
      else if (!completed) await tray()
      else setImmediate(() => Promise.resolve(tray()).then(report).catch(error => process.stderr.write(`BellTeam gemini-web turn report: ${bot.id}: ${error?.code ?? error?.message}\n`)))
    }
  }

  // A delivery into the running turn: it adds no turn, and the running turn delivers the answer.
  async steer(job, message, { check, images = [], onStatus, accepted }) {
    const botId = job.bot.id, main = this.mains.get(botId), state = { pasted: false, halted: null }
    this.steers.set(job, state)
    job.steered = true
    this.onWork(botId)
    let temporary = [], running = null
    const paste = () => {
      if (state.halted || state.pasted) return
      state.pasted = true
      job.inputMayHaveStarted = true
      job.deliveryStage = 'BOT_DELIVERY_FAILED'
      running = Promise.resolve(onStatus?.('running')).then(() => accepted({ delivery: 'steered' }))
      running.catch(() => {}) // surfaced at the await below
    }
    try {
      check()
      const inline = images.filter(image => typeof image.data === 'string').map(image => ({ data: image.data, mime: image.mime || 'image/png' }))
      temporary = await this.imageFiles(images.filter(image => typeof image.data !== 'string'), [])
      if (state.halted) return await this.requeue(job, state, main, check)
      try {
        await this.port.steer({ botId, text: sendText(message, temporary, { paths: false }), images: [...inline, ...temporary.map(file => file.path)], onReady: paste })
      } catch (error) {
        if (!state.pasted) {
          if (!state.halted && error?.code !== 'GEMINI_WEB_NOT_STEERABLE') throw BROWSER_LOST.has(error?.code) ? browserWait(error, botId) : error
          return await this.requeue(job, state, main, check)
        }
        await running.catch(() => {})
        if (job.stopRequested || job.stopped || error?.code === 'ABORT_ERR' || error?.code === 'GEMINI_WEB_STOPPED') { job.markStopped(); throw stoppedError() }
        markTurnEnd(error)
        throw error
      }
      paste()
      await running
      if (job.stopped) throw stoppedError()
      await onStatus?.('delivered', null, null, { steered: true })
      return { delivery: 'steered' }
    } finally {
      this.steers.delete(job)
      await this.removeImages(temporary).catch(() => {})
    }
  }

  // Nothing was typed. After the running turn's own status write and release (bounded), the job is routed again, or stays queued.
  async requeue(job, state, main, check) {
    const botId = job.bot.id
    // A direct turn() caller has no job.completion: the turn's own end stands in.
    await this.settled([main?.completion ? main : { completion: this.ends.get(botId) }])
    if (!state.halted && !job.steerRerouted && !this.tails.has(botId)) {
      job.steerRerouted = true
      job.steered = false
      return REROUTE
    }
    if (this.tails.has(botId)) this.refused.add(botId)
    // Only an update hold is told apart (its release drains at once); another refusal here must not turn the queued row stopped.
    try { this.assertBrowserInput(); check() } catch (error) { if (error?.code === 'BOT_UPDATE_HOLD') throw error }
    throw busyRefusal(botId)
  }

  // IT-01: only after tails/ends are cleared, so the follow-up the tray sends never meets SEAT_TURN_RUNNING. A flush failure never rejects a delivered turn.
  // Resolves the number of images sent as a follow-up.
  async endTray(botId, token, completed) {
    return (completed ? this.imageTray.flushTurn(botId, token) : this.imageTray.discardTurn(botId, token))
      .then(result => result?.delivered ?? 0)
      .catch(error => { process.stderr.write(`BellTeam gemini-web image tray: ${botId}: ${error?.code ?? error?.message}\n`); return 0 })
  }

  // fork.md "gemini-web": a disposable, stateless fork of the Bot's chat (ask_readonly). It touches none of tails/running/waits/streams/seatStream:
  // the main's turn, login wait and chat are the main's. `forks` is the transport's activity.forks (the fork seat registry SK01/SK04), `track(background)` its lifetime.
  // Resolves { delivery: 'running', forkId } once the page sent the first input; refusals before that are not_started (409, never 503 for a login).
  async forkInquiry(bot, envelope, { forkId, sessionName, row, forks, onStatus = null, onAnswer = null, onTurnEnd = null, track = () => {} }) {
    if (!this.port) throw unavailable('Gemini Webの席はこの本体では使えません')
    this.assertBrowserInput()
    this.gate(bot)
    const limited = this.limits?.current(bot)
    if (limited) throw Object.assign(rateLimitWait(undefined, limited.resetAt), { status: 409 })
    const startedAt = this.now(), abort = new AbortController()
    let sent, ended
    const first = new Promise(resolve => { sent = resolve })
    this.forkRuns.set(sessionName, { botId: bot.id, abort, ended: new Promise(resolve => { ended = resolve }) })
    forks.set(sessionName, { botId: bot.id, forkId, row })
    const cleanup = () => { this.forkRuns.delete(sessionName); forks.delete(sessionName); ended(); this.onWork(bot.id) }
    const settled = this.port.run({ botId: bot.id, sessionName, text: envelope, mode: 'fork', ...settingsOf(bot), signal: abort.signal,
      emit: event => { if (event?.kind === 'sent') sent() } }).then(result => ({ result }), error => ({ error }))
    const early = await Promise.race([first.then(() => null), settled])
    if (early?.error) {
      cleanup()
      if (early.error.code === 'GEMINI_WEB_AUTH_REQUIRED') throw loginRefusal(undefined, bot.id)
      if (early.error.code === GEMINI_WEB_RATE_LIMITED) await this.limits?.record(bot, early.error)
      throw Object.assign(early.error, { effect: 'not_started', status: early.error.status ?? 409 })
    }
    try { await onStatus?.('running') } catch (error) { abort.abort(); await settled; cleanup(); throw error }
    track((async () => {
      try {
        const { result, error } = await settled
        if (error) throw error
        if (typeof result?.text === 'string' && result.text.trim()) await onAnswer?.(result.text)
        await onStatus?.('delivered')
        onTurnEnd?.({ startedAt, endedAt: this.now() })
      } catch (error) {
        process.stderr.write(`BellTeam gemini-web fork: turn failed: ${sessionName}: ${error?.message}\n`)
        await Promise.resolve(onStatus?.('failed', { code: 'FORK_FAILED', delivery_error: { code: 'FORK_FAILED' }, reason: forkFailureReason(error) })).catch(() => {})
      } finally { cleanup() }
    })())
    this.onWork(bot.id)
    return { delivery: 'running', forkId }
  }

  // update-hold.md H9/H11: Chromium must not go away under a fork's CDP call, so an update stop aborts the Bot's forks and waits (bounded) for their cleanup. An Owner stop leaves forks alone.
  async stopForks(botId, ms = 5_000) {
    const mine = [...this.forkRuns.values()].filter(run => run.botId === botId)
    for (const run of mine) run.abort.abort()
    let timer
    try { await Promise.race([Promise.all(mine.map(run => run.ended)), new Promise(resolve => { timer = setTimeout(resolve, ms) })]) } finally { clearTimeout(timer) }
  }

  // BR-N2 (update-hold.md H9): resolves when the Bot's turn has fully unwound, or after ms (a stuck turn must not hold a browser job).
  async unwound(botId, ms = 5_000) {
    let timer
    try { await Promise.race([this.ends.get(botId), new Promise(resolve => { timer = setTimeout(resolve, ms) })]) } finally { clearTimeout(timer) }
  }

  // Stop: the driver presses Gemini's stop button; the running turns end as stopped.
  // reason 'update' (H11): the row also says a BellTeam update interrupted it, and stop waits (bounded) until each job's stopped status is saved, so a caller answering after it never races the write.
  async stop(bot, { reason } = {}) {
    this.reports.delete(bot.id)
    const jobs = this.jobsOf(bot.id), held = new Set()
    // A steer not yet typed is halted, not stopped: the driver refuses it and its delivery stays queued.
    const halt = job => {
      const steer = this.steers.get(job)
      if (steer && !steer.pasted) { steer.halted = true; held.add(job) }
      return held.has(job)
    }
    for (const job of jobs) if (!halt(job)) { if (reason === 'update') job.stopNotice = UPDATE_STOP_NOTICE; job.requestStop(Promise.resolve()) }
    try { await this.port?.stop(bot.id) } finally { for (const job of this.jobsOf(bot.id)) if (!halt(job)) job.markStopped() }
    if (reason === 'update') { await this.settled(jobs); await this.stopForks(bot.id) }
  }

  async settled(jobs, ms = 5_000) {
    let timer
    try { await Promise.race([Promise.allSettled(jobs.map(job => job.completion)), new Promise(resolve => { timer = setTimeout(resolve, ms) })]) } finally { clearTimeout(timer) }
  }

  stream(botId) {
    let held = this.streams.get(botId)
    if (!held) this.streams.set(botId, held = { botId, launch: this.newLaunch(), n: 0, cursor: null, tail: Promise.resolve() })
    return held
  }

  // The counter keeps a renewed launch distinct from the previous one within the same millisecond.
  newLaunch() { return `gw-${Date.parse(this.now()) || 0}-${++this.launches}` }

  // One envelope per event (null = the turn ended: a state-only envelope). Claude stream-json shaped lines, harness identity unknown.
  project(stream, event) {
    const port = this.seatStream
    if (!port?.ingest) return
    const line = event ? lineOf(event) : null
    if (event && !line) return
    const send = async () => {
      if (line) stream.n += 1
      const after = `${stream.launch}:${stream.n}`
      const answer = await port.ingest({ botId: stream.botId, session: `gemini-web:${stream.botId}`, launch_id: stream.launch, cursor_from: stream.cursor, cursor_after: after,
        lines: line ? [line] : [], state: { state: line ? 'busy' : 'idle', reason: null, pending: [] } })
      if (answer?.status !== 'resync') { stream.cursor = after; return true }
      // Another writer moved the chat's cursor (a harness switch). Nothing was stored, and only a new launch may start again from cursor_from null.
      Object.assign(stream, { launch: this.newLaunch(), n: 0, cursor: null })
      return false
    }
    stream.tail = stream.tail.then(async () => {
      if (!await send() && !await send()) process.stderr.write(`BellTeam gemini-web seatStream: ${stream.botId}: resync twice, line not stored\n`)
    }).catch(error => process.stderr.write(`BellTeam gemini-web seatStream: ${stream.botId}: ${error?.code ?? error?.message}\n`))
  }

  // Deletion or an explicit close: the Bot's login notice and stream state go with it.
  forget(botId) { this.clear(botId); this.streams.delete(botId); this.reports.delete(botId); Promise.resolve(this.imageTray?.forget(botId)).catch(() => {}) }

  close() { this.unwatch?.() }
}

// The job's live model and runtimeMode go to the page module unchanged (gemini-web-seat.md "Models and settings"); a Bot with no model leaves the picker as it is. No reasoningEffort: Task mode has no thinking level.
// shortcut: the retired one-slot placeholder id 'gemini-web' counts as no model, drop it once no saved profile carries it.
const settingsOf = bot => ({
  ...(bot.model && bot.model !== GEMINI_WEB ? { model: bot.model } : {}),
  runtimeMode: bot.runtimeMode ?? 'turbo',
})

function lineOf(event) {
  const block = event.kind === 'text' ? { type: 'text', text: String(event.text ?? '') }
    : event.kind === 'tool_use' ? { type: 'tool_use', id: event.id, name: event.name, input: event.input ?? {} } : null
  if (block) return JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [block] } })
  if (event.kind === 'tool_result') return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: event.id, content: String(event.output ?? '') }] } })
  return null
}
