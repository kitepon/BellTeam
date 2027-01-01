// aiterm-mcp docs/architecture/seat-changes.md: one machine's seat rows, kept from a pty_list that waits for changes.
const WAIT_MS = 10_000 // below FRESH_MS, so a quiet machine is confirmed before its rows age out
const FRESH_MS = 15_000
const RETRY_MS = 5_000
const CALL_SLACK_MS = 30_000

const failure = code => Object.assign(new Error(code), { code })

export class SeatFeed {
  // call(args, options) = one pty_list of this machine. mark() stamps the start of a call; onChange() = a waiting call answered.
  // held = a terminal's feed: list() never waits for the machine, so a slow one delays no other member's judgment.
  constructor({ call, mark = () => 0, onChange = () => {}, now = Date.now, waitMs = WAIT_MS, freshMs = FRESH_MS, retryMs = RETRY_MS, held = false }) {
    Object.assign(this, { call, mark, onChange, now, waitMs, freshMs, retryMs, held })
    this.rows = new Map() // session_id -> the whole row as Aiterm sent it
    this.unreadable = []
    this.aside = new Map() // session_id -> launch_id that our own launch or close made stale
    this.cursor = null
    this.confirmed = null // last valid answer: at = its arrival (freshness), mark = the start of its call (ordering)
    this.legacy = false // this Aiterm answers without a cursor: every read is a call, as before
    this.meta = undefined
    this.epoch = 0
    this.running = null
    this.stopped = false
    this.abort = null
    this.waiters = []
  }

  // The current table. `meta` is the request _meta (own work exclusions); another one makes Aiterm send the whole list.
  async list(meta) {
    if (this.stopped) throw failure('AITERM_SEAT_FEED_STOPPED')
    if (this.legacy && !this.held) return this.#direct(meta)
    if (JSON.stringify(meta ?? null) !== JSON.stringify(this.meta ?? null)) { this.meta = meta; this.abort?.abort() }
    const first = this.confirmed || this.held ? null : new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
    this.running ??= this.#pump()
    await first
    if (this.legacy && !this.held) return this.#direct(meta)
    if (!this.confirmed || this.now() - this.confirmed.at >= this.freshMs) throw failure('AITERM_SEAT_FEED_STALE')
    const out = [...this.aside.keys()].filter(id => this.rows.get(id)?.launch_id === this.aside.get(id))
    const unread = new Set([...out, ...this.unreadable])
    const rows = [...this.rows.values()]
    // all = the whole table for the held seat list; null while a stale row of our own change is still in it.
    return { sessions: rows.filter(row => !unread.has(row.session_id)), unread: [...unread], all: out.length ? null : rows,
      at: this.confirmed.at, mark: this.confirmed.mark }
  }

  async #direct(meta) {
    const at = this.now(), mark = this.mark()
    const result = await this.call({ wait_ms: 0 }, { meta })
    // The machine's Aiterm was updated: it gives a cursor now, so the next read waits again.
    if (typeof result?.structuredContent?.cursor === 'string') { this.legacy = false; this.confirmed = null }
    const sessions = result?.structuredContent?.sessions
    return { result, sessions, unread: [], all: sessions, at, mark }
  }

  // Our own agent_launch or non-hibernate pty_close: the row held now is the old launch and is not applied again.
  setAside(session) {
    const old = this.rows.get(session)?.launch_id
    if (old) this.aside.set(session, old)
    return (ok, launchId) => {
      if (!ok) { this.aside.delete(session); this.refresh() }
      else if (launchId && launchId === old) this.aside.delete(session)
    }
  }

  // The next call goes without a cursor: the whole list once.
  refresh() {
    this.epoch++
    this.cursor = null
    this.abort?.abort()
  }

  async stop() {
    this.stopped = true
    this.abort?.abort()
    this.#settle(failure('AITERM_SEAT_FEED_STOPPED'))
    await this.running
  }

  async #pump() {
    await null // running is assigned before the loop can end
    while (!this.stopped && (this.held || !this.legacy)) {
      const abort = this.abort = new AbortController()
      try {
        const epoch = this.epoch, mark = this.mark(), cursor = this.cursor
        const result = await this.call({ wait_ms: this.legacy ? 0 : this.waitMs, ...(cursor ? { cursor } : {}) },
          { meta: this.meta, signal: abort.signal, ...(cursor ? { timeoutMs: this.waitMs + CALL_SLACK_MS } : {}) })
        if (this.stopped || epoch !== this.epoch) continue
        this.#apply(result?.structuredContent)
        this.confirmed = { at: this.now(), mark }
        this.#settle()
        // Every answer, empty ones too: the judgment renews the held seat list from the confirmed table.
        // A held feed's first answer too: the judgment went on without it.
        if (cursor || this.held) this.onChange()
        // Without a cursor the call does not wait, so the held feed paces itself.
        if (this.legacy && this.held) await this.#pause(abort.signal)
      } catch (error) {
        if (abort.signal.aborted) continue
        this.#settle(error)
        await this.#pause(abort.signal)
      }
    }
    this.running = null
  }

  #pause(signal) {
    return new Promise(resolve => {
      if (signal.aborted) return resolve()
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(done, this.retryMs)
      timer.unref?.()
      signal.addEventListener('abort', done, { once: true })
    })
  }

  #apply(data) {
    if (!Array.isArray(data?.sessions)) throw failure('AITERM_SEAT_FEED_INVALID')
    this.legacy = typeof data.cursor !== 'string'
    if (this.legacy && !this.held) return
    const full = data.full !== false, gone = Array.isArray(data.gone) ? data.gone : []
    const unreadable = Array.isArray(data.unreadable_sessions) ? data.unreadable_sessions : []
    if (full) this.rows = new Map()
    for (const id of gone) { this.rows.delete(id); this.aside.delete(id) }
    for (const row of data.sessions) {
      if (typeof row?.session_id !== 'string') continue
      this.rows.set(row.session_id, row)
      if (this.aside.get(row.session_id) !== row.launch_id) this.aside.delete(row.session_id)
    }
    this.unreadable = unreadable
    this.cursor = this.legacy ? null : data.cursor
  }

  #settle(error) {
    for (const waiter of this.waiters.splice(0)) error ? waiter.reject(error) : waiter.resolve()
  }
}
