import { isDeepStrictEqual as same } from 'node:util'
import { performance } from 'node:perf_hooks'
import { HARNESS_TABLE } from './members/harness-table.mjs'

const TTL = 600_000
// While a Bot works, its summary is re-read at most this often and re-run only when its input changed (current-work.md "Live refresh").
const REFRESH = 30_000
const DTO_LIMIT = 160
const TRANSIENT = new Set(['SEAT_PROCESS_FAILED', 'SEAT_PROCESS_START_FAILED', 'BACKGROUND_SUMMARY_WORKER_EXIT', 'BACKGROUND_SUMMARY_TIMEOUT', 'BACKGROUND_SUMMARY_RESULT_INVALID'])
const fields = ['botId', 'sessionId', 'launchId', 'inputRevision', 'deliveryId', 'context', 'contextId']
const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join() === [...names].sort().join()
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const allowed = context => ['owner', 'bot', 'scheduler'].includes(context?.actor?.kind)
  && ['user.post', 'user.turn', 'direct.post', 'room.post'].includes(context?.rootMethod)
const fail = () => { throw new Error('BACKGROUND_SUMMARY_INVALID') }
// One clean line. The member card's public DTO holds 1-160 characters (current-work-contract.mjs): a longer phrase is cut there with
// an ellipsis instead of being dropped (Owner 2026-12-04); the request label (limit Infinity) wraps any length.
export function backgroundSummaryText(value, { limit = DTO_LIMIT } = {}) {
  if (typeof value !== 'string') fail()
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/gu, ' ').trim()
  if (!text) fail()
  const chars = [...text]
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}
function configuration(value) {
  if (!exact(value, ['revision', 'selection'])) fail()
  if ((value.revision === null) !== (value.selection === null)
    || value.revision !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.revision)) fail()
  if (value.selection !== null && (!value.revision || !exact(value.selection, ['harness', 'model', 'reasoningEffort'])
    || !id(value.selection.harness) || !id(value.selection.model) || typeof value.selection.reasoningEffort !== 'string' || value.selection.reasoningEffort.length > 256)) fail()
  // A choice of a newer version (an AI this table does not have) reads as not chosen, like usage's saved record.
  if (value.selection && !Object.hasOwn(HARNESS_TABLE, value.selection.harness)) return { revision: null, selection: null }
  // Any CLI row stays readable, also one that is not offered (Antigravity): the runner refuses it.
  if (value.selection && !HARNESS_TABLE[value.selection.harness].runsCli) fail()
  return structuredClone(value)
}

// One parent instance owns all runs, including cancellation until actual settlement.
export class TeamBackgroundSummary {
  constructor({ configuration: readConfiguration, readInput, run, notify = () => {}, enabled = () => true,
    now = () => new Date().toISOString(), monotonic = () => performance.now() }) {
    if (![readConfiguration, readInput, run, notify, enabled].every(value => typeof value === 'function')) fail()
    this.configuration = readConfiguration; this.readInput = readInput; this.run = run; this.notify = notify
    this.enabled = enabled; this.now = now; this.monotonic = monotonic
    this.settings = { revision: null, selection: null }; this.records = new Map(); this.queue = new Map()
    this.requests = new Map(); this.requestQueue = new Set()
    // Two lanes (member cards, request labels) so neither starves the other; the worker pool bounds both to two processes.
    this.activeCard = null; this.activeRequest = null; this.cardDraining = null; this.requestDraining = null
    this.closed = false; this.timer = null; this.refreshTimer = null
    this.refused_ = null
  }
  refusedRevision() { return this.refused_ }
  // current-work.md "Tool-free Grok and Cursor runs": one run on a fixed text with no user data, only Cursor lists models the plan refuses.
  async refused(selection, { signal } = {}) {
    if (selection?.harness !== 'cursor' || this.closed) return false
    try {
      if (this.enabled() === false) return false
      await this.run(selection, JSON.stringify({ text: '接続確認', progress: '' }), { signal, purpose: 'work' })
      return false
    } catch (error) { return error?.code === 'BACKGROUND_SUMMARY_MODEL_UNAVAILABLE' }
  }
  get draining() {
    return this.cardDraining || this.requestDraining ? Promise.all([this.cardDraining, this.requestDraining]) : null
  }
  abortActive(revision = null) {
    for (const active of [this.activeCard, this.activeRequest])
      if (active && (revision === null || active.revision && active.revision !== revision)) active.controller.abort()
  }
  changed(botId) { try { this.notify(botId) } catch {} }
  dropped(botId, stage, error = null) {
    // No text or summary is written; this line is the only trace of an attempt that produced nothing.
    const code = /^[A-Z][A-Z0-9_]{0,99}$/u.test(error?.code ?? '') ? error.code : error ? 'UNKNOWN' : 'none'
    try { process.stderr.write(`BellTeam background summary: ${botId} ${stage} ${code}\n`) } catch {}
  }
  clear(record) {
    record.summary = null; record.summaryUpdatedAt = null; record.summaryStatus = 'missing'; record.summaryMono = null
  }
  configure(value) {
    const next = configuration(value)
    if (same(next, this.settings)) return
    this.settings = next
    this.refused_ = null
    this.abortActive(next.revision)
    this.run.recycle?.()
    for (const record of this.records.values()) {
      this.clear(record); this.changed(record.input.botId)
      if (this.current(record)) this.queue.set(record.input.botId, record)
    }
    this.schedule(); this.start()
  }
  current(record) {
    if (this.closed || this.records.get(record.input.botId) !== record) return false
    try { return record.authority.assertCurrent(record.input) !== false && this.enabled() !== false } catch { return false }
  }
  accept(input, authority) {
    if (!exact(input, fields) || !fields.every(key => id(input[key])) || !/^[a-f0-9]{32}$/u.test(input.launchId)
      || !['direct', 'room'].includes(input.context) || !allowed(authority?.context)
      || typeof authority?.assertCurrent !== 'function' || this.closed) return
    const old = this.records.get(input.botId)
    if (old && same(old.input, input)) return
    if (this.activeCard?.record?.input.botId === input.botId) this.activeCard.controller.abort()
    const record = { input: Object.freeze({ ...input }), authority, lastKey: null, lastRun: null }
    this.clear(record); this.records.set(input.botId, record)
    this.queue.set(input.botId, record); this.changed(input.botId); this.watch(); this.start()
  }
  invalidate(botId, inputRevision = null) {
    const record = this.records.get(botId)
    if (!record || inputRevision !== null && record.input.inputRevision !== inputRevision) return
    this.records.delete(botId); this.queue.delete(botId)
    if (this.activeCard?.record === record) this.activeCard.controller.abort()
    this.changed(botId); this.schedule(); this.watch()
  }
  // One summary of what a Bot asked, per delivery group, never re-run (current-work.md "Request summary").
  request(key, text, { current, ready }) {
    if (this.closed || !id(key) || this.requests.has(key) || typeof current !== 'function' || typeof ready !== 'function'
      || typeof text !== 'string' || !text.trim() || [...text].length > 4000) return
    this.requests.set(key, { text, current, ready, summary: null })
    this.requestQueue.add(key); this.start()
  }
  requestSummary(key) { return this.requests.get(key)?.summary ?? null }
  forgetRequest(key) {
    this.requests.delete(key); this.requestQueue.delete(key)
    if (this.activeRequest?.requestKey === key) this.activeRequest.controller.abort()
  }
  snapshot(botId, sessionId, fallback) {
    const record = this.records.get(botId)
    if (!record) return { ...fallback, summary: null, summaryStatus: 'missing', summaryUpdatedAt: null, source: null }
    if (record.input.sessionId !== sessionId || !this.current(record)) {
      this.invalidate(botId)
      return { ...fallback, summary: null, summaryStatus: 'missing', summaryUpdatedAt: null, source: null }
    }
    this.expire(record)
    return { state: fallback.state, summary: record.summary, summaryStatus: record.summaryStatus,
      summaryUpdatedAt: record.summaryUpdatedAt, observedAt: fallback.observedAt,
      source: record.summaryStatus === 'missing' ? null : 'background_agent' }
  }
  expire(record) {
    if (record.summaryStatus === 'current' && this.monotonic() - record.summaryMono >= TTL) {
      record.summary = null; record.summaryStatus = 'stale'; this.changed(record.input.botId)
    }
  }
  schedule() {
    clearTimeout(this.timer); this.timer = null
    if (this.closed) return
    const deadlines = [...this.records.values()].filter(record => record.summaryStatus === 'current').map(record => record.summaryMono + TTL)
    if (!deadlines.length) return
    this.timer = setTimeout(() => { for (const record of this.records.values()) this.expire(record); this.schedule() },
      Math.max(1, Math.min(...deadlines) - this.monotonic()))
    this.timer.unref?.()
  }
  // Live refresh: a Bot that still works gets its summary re-read every REFRESH; the run is skipped when the input is unchanged.
  watch() {
    if (this.closed || !this.records.size) { clearInterval(this.refreshTimer); this.refreshTimer = null; return }
    if (this.refreshTimer) return
    this.refreshTimer = setInterval(() => this.refresh(), REFRESH)
    this.refreshTimer.unref?.()
  }
  refresh() {
    for (const [botId, record] of this.records) {
      if (record.summaryStatus !== 'current' || this.queue.has(botId) || this.activeCard?.record === record
        || this.monotonic() - (record.lastRun ?? -Infinity) < REFRESH || !this.current(record)) continue
      this.queue.set(botId, record)
    }
    this.start()
  }
  start() { this.startCards(); this.startRequests() }
  startCards() {
    if (this.cardDraining || this.closed || !this.queue.size) return
    this.cardDraining = this.drainQueue().finally(() => { this.cardDraining = null; if (this.queue.size && !this.closed) this.startCards() })
    this.cardDraining.catch(() => {})
  }
  startRequests() {
    if (this.requestDraining || this.closed || !this.requestQueue.size) return
    this.requestDraining = this.drainRequests().finally(() => { this.requestDraining = null; if (this.requestQueue.size && !this.closed) this.startRequests() })
    this.requestDraining.catch(() => {})
  }
  // One transient worker failure gets one more try; an abort, a closed engine and every other failure end the attempt.
  async summarize(selection, material, options, limit) {
    const revision = this.settings.revision
    const settle = refused => { if (revision === this.settings.revision) this.refused_ = refused ? revision : null }
    for (let attempt = 0; ; attempt++) {
      try {
        const text = backgroundSummaryText(await this.run(selection, material, options), { limit })
        settle(false)
        return text
      } catch (error) {
        if (error?.code === 'BACKGROUND_SUMMARY_MODEL_UNAVAILABLE') settle(true)
        if (attempt || options.signal.aborted || this.closed || !TRANSIENT.has(error?.code)) throw error
      }
    }
  }
  async drainQueue() {
    while (this.queue.size && !this.closed) {
      const [botId, record] = this.queue.entries().next().value
      this.queue.delete(botId)
      const controller = new AbortController(), active = { record, controller, revision: null }
      this.activeCard = active
      let stage = 'configuration'
      try {
        const fresh = configuration(await this.configuration())
        this.configure(fresh)
        // configure may coalesce the same record; this iteration owns its attempt.
        if (this.queue.get(botId) === record) this.queue.delete(botId)
        active.revision = fresh.revision
        if (!fresh.selection || !this.current(record) || controller.signal.aborted) continue
        const revision = fresh.revision
        stage = 'read'
        record.lastRun = this.monotonic()
        const input = await this.readInput(record.input, record.authority)
        if (!input || !exact(input, [...fields, 'text', 'progress']) || !fields.every(key => input[key] === record.input[key])
          || typeof input.text !== 'string' || !input.text.trim() || [...input.text].length > 4000
          || typeof input.progress !== 'string' || [...input.progress].length > 1000) { this.dropped(botId, 'read_empty'); continue }
        if (!this.current(record) || controller.signal.aborted || this.settings.revision !== revision) continue
        // Unchanged work: no model run, but the summary is verified current again, so a long healthy turn never expires.
        const key = JSON.stringify([input.text, input.progress])
        if (record.summaryStatus === 'current' && record.lastKey === key) { record.summaryMono = this.monotonic(); this.schedule(); continue }
        stage = 'run'
        const material = { text: input.text, progress: input.progress }
        const summary = await this.summarize(fresh.selection, JSON.stringify(material), { signal: controller.signal }, DTO_LIMIT)
        stage = 'result'
        stage = 'configuration'
        const latest = configuration(await this.configuration())
        this.configure(latest)
        if (!this.current(record) || controller.signal.aborted || !same(fresh, latest)) continue
        // The previous summary stays visible until this one replaces it; a failed refresh never clears it.
        record.summary = summary; record.summaryStatus = 'current'; record.summaryUpdatedAt = this.now(); record.summaryMono = this.monotonic()
        record.lastKey = key
        this.changed(botId); this.schedule()
      } catch (error) {
        if (!controller.signal.aborted && !this.closed) this.dropped(botId, stage, error)
      } finally { if (this.activeCard === active) this.activeCard = null }
    }
  }
  async drainRequests() {
    while (this.requestQueue.size && !this.closed) await this.drainRequest()
  }
  async drainRequest() {
    const key = this.requestQueue.values().next().value
    this.requestQueue.delete(key)
    const entry = this.requests.get(key)
    if (!entry) return
    const controller = new AbortController(), active = { record: null, requestKey: key, controller, revision: null }
    this.activeRequest = active
    const live = () => {
      if (this.closed || controller.signal.aborted || this.requests.get(key) !== entry) return false
      try { return entry.current() !== false && this.enabled() !== false } catch { return false }
    }
    let stage = 'configuration'
    try {
      const fresh = configuration(await this.configuration())
      this.configure(fresh)
      active.revision = fresh.revision
      if (!fresh.selection || !live()) return
      stage = 'run'
      const options = { signal: controller.signal, purpose: 'request' }
      const summary = await this.summarize(fresh.selection, JSON.stringify({ text: entry.text }), options, Infinity)
      if (!live() || this.settings.revision !== fresh.revision) return
      entry.summary = summary
      try { entry.ready() } catch {}
    } catch (error) {
      // Never retried: one attempt per request.
      if (!controller.signal.aborted && !this.closed) this.dropped('request', stage, error)
    } finally { if (this.activeRequest === active) this.activeRequest = null }
  }
  async close() {
    this.closed = true; this.queue.clear(); this.requests.clear(); this.requestQueue.clear(); this.abortActive()
    clearTimeout(this.timer); this.timer = null; clearInterval(this.refreshTimer); this.refreshTimer = null
    for (const botId of this.records.keys()) this.changed(botId)
    this.records.clear()
    await this.draining
    await this.run.close?.()
  }
}
