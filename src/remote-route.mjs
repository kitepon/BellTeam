// The route of a remote seat launched on Aiterm's `remote` input (docs/architecture/modules/execution/remote-route.md,
// a532b2 stage 2, Tronie ruling B): Aiterm keeps no session map for it, so BellTeam names the route on every call.
// terminalId -> {remote, forward, revision}; session -> terminalId. A seat launched on `terminal` is never here.

import keeperMachine from './remote-keeper.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'

// The seat listener's own port, the same value as remote-seat-port.mjs (not imported: that file is not in the execution artifact).
const KEEP_MS = 60_000 // Aiterm holds a forward without a binding for 120 s from each ensure_forward call (Elegg 2026-11-23)
const TICK_MS = 5_000
const REMOTE_FOR_MS = 5_000
const CALL_MS = 35_000 // past Aiterm's own 30 s wait, so its reason reaches the log; the 120 s were renewed when it received the call
const GONE = ['TERMINAL_NOT_FOUND', 'NOT_SWITCHED'] // the terminal is no longer on this route: the held entry is not used
const LAUNCH_GRACE_MS = 60_000 // Do not evict a newly registered remote session while its SSH agent_launch is still in flight.
const AGENT_EMPTY_TRIES = 3
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

export const routeUnavailable = reason => Object.assign(new Error(`REMOTE_ROUTE_UNAVAILABLE: ${reason ?? 'UNKNOWN'}`), { code: 'REMOTE_ROUTE_UNAVAILABLE', reason })

// pty_list rows of a machine -> seat_turns rows (current-work.md): a running turn carries wait_process null, event_cursor null.
export function viewRows(sessions) {
  const rows = [], unread = []
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (typeof row?.session_id !== 'string') continue
    // A machine older than 0.70.108 ignores `include`: no turn field, or null (not readable / read by another reader) = not read.
    if (!row.turn || typeof row.turn !== 'object') { unread.push(row.session_id); continue }
    const turn = row.turn.state === 'running'
      ? { state: 'running', turn_id: row.turn.turn_id, started_at: row.turn.started_at, event_cursor: null, interim_from: row.turn.interim_from ?? null, wait_process: null }
      : row.turn
    rows.push({ session_id: row.session_id, harness: row.harness, launch_id: row.launch_id, current_command: row.current_command, turn, own_work: row.own_work ?? null, limit_end: row.limit_end })
  }
  return { rows, unread }
}

export class RemoteRoutes {
  // recorded(session) reads the transport's launch record (D5): {route: 'remote', target: 'terminalId\nprojectRoot'}.
  constructor({ terminals, recorded = async () => null, report = () => {}, port = () => Number(process.env.BELLTEAM_REMOTE_SEAT_PORT ?? 4183), now = Date.now, remoteForMs = REMOTE_FOR_MS }) {
    this.remoteForMs = remoteForMs
    this.keepers = new Map() // terminalId -> runner of remote-keeper.machine.json
    this.timer = null
    this.terminals = terminals
    this.recorded = recorded
    this.report = report
    this.port = port
    this.now = now
    this.client = null // set by RemoteSeats.route(): the Aiterm client the calls go through
    this.routes = new Map() // terminalId -> {remote, forward, revision}
    this.sessions = new Map() // session -> terminalId
    this.addedAt = new Map() // session -> ms when add() registered it (launch grace against 5 s views() eviction)
    this.resolving = new Map() // terminalId -> promise (overlapping remoteFor calls share one)
    this.kept = new Map() // terminalId -> ms the last successful keeper call was sent
    this.viewing = new Map() // terminalId -> promise of the pty_list in flight (one reader per machine)
    this.feeds = new Map() // terminalId -> SeatFeed while makeFeed is set (the observer runs)
    this.makeFeed = null
    this.readyAt = new Map() // terminalId -> ready_at of the forward keeper, from the last ensure_forward answer (stage 3 step 2: route_since)
    this.reported = new Set()
  }

  add(session, terminalId, route) {
    this.routes.set(terminalId, { remote: route.remote, forward: route.forward, revision: route.revision ?? null })
    this.sessions.set(session, terminalId)
    this.addedAt.set(session, this.now())
    if (route.readyAt) this.readyAt.set(terminalId, route.readyAt)
  }

  startFeeds(makeFeed) { this.makeFeed = makeFeed }

  async stopFeeds() {
    const feeds = [...this.feeds.values()]
    this.feeds.clear()
    this.makeFeed = null
    await Promise.all(feeds.map(feed => feed.stop()))
  }

  setAside(session) { return [...this.feeds.values()].map(feed => feed.setAside(session)) }

  feedFor(terminalId) {
    if (!this.makeFeed) return null
    let feed = this.feeds.get(terminalId)
    if (!feed) this.feeds.set(terminalId, feed = this.makeFeed(async () => this.routes.get(terminalId) ?? await this.resolve(terminalId)))
    return feed
  }

  remove(session) { this.sessions.delete(session); this.addedAt.delete(session) }

  // terminals' remoteFor, one call per terminal at a time; AGENT_EMPTY (the key is being loaded again) is retried.
  resolve(terminalId) {
    const held = this.resolving.get(terminalId)
    if (held) return held
    const run = (async () => {
      for (let attempt = 1; ; attempt++) {
        const answer = await this.terminals.connection.remoteFor?.(terminalId)
        if (answer?.remote && answer.forward) {
          const route = { remote: answer.remote, forward: answer.forward, revision: answer.revision ?? null }
          this.routes.set(terminalId, route)
          return route
        }
        if (answer?.reason !== 'AGENT_EMPTY' || attempt >= AGENT_EMPTY_TRIES) throw routeUnavailable(answer?.reason ?? 'REMOTE_FOR_UNAVAILABLE')
        await wait(1000)
      }
    })().finally(() => this.resolving.delete(terminalId))
    this.resolving.set(terminalId, run)
    return run
  }

  // The entry of a session on `remote`: held, or rebuilt from the launch record after a body restart; null = not a remote-route seat.
  // A remote-route seat whose route cannot be named throws: a call without `remote` would address no seat (no fallback to `terminal`).
  async of(session) {
    let terminalId = this.sessions.get(session)
    if (!terminalId) {
      const record = await Promise.resolve(this.recorded(session)).catch(() => null)
      if (record?.route !== 'remote' || typeof record.target !== 'string') return null
      terminalId = record.target.split('\n')[0]
      this.sessions.set(session, terminalId)
    }
    return { terminalId, ...(this.routes.get(terminalId) ?? await this.resolve(terminalId)) }
  }

  async withRoute(args) {
    if (args.remote || typeof args.session_id !== 'string') return args
    const entry = await this.of(args.session_id)
    return entry ? { ...args, remote: entry.remote } : args
  }

  // agent_stop applies one `remote` to every listed id: ids on different routes go in separate calls, one merged answer.
  async stop(call, args) {
    const groups = new Map()
    for (const id of args.session_ids) {
      const entry = await this.of(id)
      const key = entry?.terminalId ?? ''
      groups.set(key, { entry, ids: [...(groups.get(key)?.ids ?? []), id] })
    }
    if (groups.size < 2) { const [only] = groups.values(); return call({ ...args, ...(only?.entry ? { remote: only.entry.remote } : {}) }) }
    const results = await Promise.all([...groups.values()].map(({ entry, ids }) => call({ ...args, session_ids: ids, ...(entry ? { remote: entry.remote } : {}) })))
    const data = results.map(result => result?.structuredContent)
    const targets = data.flatMap(value => Array.isArray(value?.targets) ? value.targets : [])
    const statuses = data.map(value => value?.status)
    const status = statuses.every(value => value === 'idle') ? 'idle' : statuses.every(value => value === 'failed') ? 'failed'
      : statuses.some(value => value === 'failed' || value === 'partial') ? 'partial' : 'sent'
    return { ...results[0], isError: results.some(result => result?.isError), structuredContent: { ...data[0], status, targets } }
  }

  // The keeper's own timer (remote-keeper.machine.json): no seat read is waited for.
  startKeeper() {
    if (this.timer) return
    this.timer = setInterval(() => void this.keep(), TICK_MS)
    this.timer.unref?.()
    void this.keep()
  }

  stopKeeper() { clearInterval(this.timer); this.timer = null }

  async keep() {
    if (!this.client) return
    await Promise.all([...new Set(this.sessions.values())].map(terminalId => this.renew(terminalId)))
  }

  // The same ensure_forward again keeps the forward: one call per terminal at a time, due 60 s after the last successful one was sent.
  renew(terminalId) {
    const keeper = this.keepers.get(terminalId) ?? createRunner(keeperMachine)
    this.keepers.set(terminalId, keeper)
    if (keeper.value === 'held' && this.now() - this.kept.get(terminalId) >= KEEP_MS) keeper.send({ type: 'AGED' })
    if (keeper.value !== 'due') return
    keeper.send({ type: 'CALL' })
    const run = (async () => {
      try {
        const route = await this.current(terminalId)
        const args = { id: route.forward.id, remote: route.remote, to: { host: '127.0.0.1', port: this.port() } }
        const sent = this.now()
        // untracked: a keeper call is not work of the engine, so no drain or exit waits for it.
        const answer = this.client.untracked ? await this.client.untracked('ensure_forward', args, { timeoutMs: CALL_MS })
          : await this.client.call('ensure_forward', args, { timeoutMs: CALL_MS })
        if (answer?.isError) throw Object.assign(new Error('KEEP_FAILED'), { code: 'KEEP_FAILED' })
        this.kept.set(terminalId, sent)
        const ready = answer?.structuredContent?.ready_at
        if (typeof ready === 'string' && ready) this.readyAt.set(terminalId, ready); else this.readyAt.delete(terminalId)
        this.reported.delete(terminalId)
        keeper.send({ type: 'SUCCEEDED' })
      } catch (error) {
        keeper.send({ type: 'FAILED' })
        if (this.reported.has(terminalId)) return
        this.reported.add(terminalId)
        process.stderr.write(`BellTeam remote route: ${terminalId}: ${error?.code ?? 'KEEP_FAILED'}\n`)
      }
    })()
    return run
  }

  // remoteFor reads the registry, key and agent: a read that does not answer must not stop the renewal of a held entry.
  async current(terminalId) {
    let timer
    try {
      return await Promise.race([this.resolve(terminalId),
        new Promise((_, reject) => { timer = setTimeout(() => reject(routeUnavailable('REMOTE_FOR_TIMEOUT')), this.remoteForMs) })])
    } catch (error) {
      const held = this.routes.get(terminalId)
      if (!held || GONE.includes(error?.reason)) throw error
      return held
    } finally { clearTimeout(timer) }
  }

  // The seat view of the terminals that have `remote` seats: one pty_list per machine, never two at once (the span lock).
  // A machine that did not answer: its sessions are not read this time (the unread of today). meta = the exclusion list.
  // fed = the observer's read, served from the machine's SeatFeed; any other reader asks the machine.
  async views(meta, fed = false) {
    if (!this.client) return null
    const bySession = new Map()
    for (const [session, terminalId] of this.sessions) bySession.set(terminalId, [...(bySession.get(terminalId) ?? []), session])
    for (const [terminalId, feed] of this.feeds) if (!bySession.has(terminalId)) { this.feeds.delete(terminalId); void feed.stop() }
    const parts = await Promise.all([...bySession].map(([terminalId, sessions]) => {
      // A fed read answers from the held table at once: it neither waits for a direct read of the machine nor blocks one.
      const busy = !fed && this.viewing.get(terminalId)
      if (busy) return busy.then(() => ({ rows: [], unread: sessions, listed: [] }))
      const run = (async () => {
        try {
          const feed = fed ? this.feedFor(terminalId) : null
          let table = null, result = null
          if (feed) table = await feed.list(meta ?? undefined)
          else {
            const route = this.routes.get(terminalId) ?? await this.resolve(terminalId)
            result = await this.client.call('pty_list', { remote: route.remote, include: ['turn', 'own_work'] }, meta ? { meta } : {})
          }
          const listedRows = (table ? table.sessions : result?.structuredContent?.sessions) ?? []
          const seen = viewRows(listedRows)
          for (const id of table?.unread ?? []) seen.unread.push(id)
          // A valid answer without a session: the seat is gone from that machine, so it leaves the table (no turn can run).
          // Keep sessions added within LAUNCH_GRACE_MS so an in-flight SSH agent_launch / forkInquiry is never evicted mid-start.
          const known = new Set([...seen.rows.map(row => row.session_id), ...seen.unread])
          const cutoff = this.now() - LAUNCH_GRACE_MS
          for (const session of sessions) if (!known.has(session) && (this.addedAt.get(session) ?? 0) < cutoff) this.remove(session)
          // route_since = the keeper's ready_at (null/absent while not ready): the lost-route resume (remote-seat.md) reads it from the row.
          const since = this.readyAt.get(terminalId)
          return { rows: seen.rows.filter(row => sessions.includes(row.session_id)).map(row => since ? { ...row, route_since: since } : row), unread: seen.unread.filter(id => sessions.includes(id)),
            listed: listedRows.filter(row => sessions.includes(row?.session_id)), mark: table?.mark }
        } catch { return { rows: [], unread: sessions, listed: [] } }
      })().finally(() => { if (!fed) this.viewing.delete(terminalId) })
      if (!fed) this.viewing.set(terminalId, run)
      return run
    }))
    const marks = parts.map(part => part.mark).filter(Number.isInteger)
    return { rows: parts.flatMap(part => part.rows), unread: parts.flatMap(part => part.unread), listed: parts.flatMap(part => part.listed),
      ...(marks.length ? { mark: Math.min(...marks) } : {}) }
  }

  // The pinned-ssh flags of aiterm-transcript-read (Aiterm >= 0.70.112) for a seat on `remote`; [] for any other seat.
  async transcriptFlags(session) {
    const entry = await this.of(session)
    const ssh = entry?.remote?.ssh
    if (!entry) return []
    return ['--host', entry.remote.host, '--user', entry.remote.user, ...(entry.remote.port ? ['--port', String(entry.remote.port)] : []),
      '--known-hosts', ssh.known_hosts_file, ...(ssh.host_key_alias ? ['--host-key-alias', ssh.host_key_alias] : []), '--identity-agent', ssh.identity_agent]
  }
}
