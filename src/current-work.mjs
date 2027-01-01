import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeAtomic } from './json-file.mjs'
import { performance } from 'node:perf_hooks'
import { baseHarness } from './agent-launch-error.mjs'

// READ_MS: a read in flight younger than this holds the 15 s expiry; the read itself settles the row (current-work.md "read hold").
const NATIVE_MS = 15_000, SUMMARY_MS = 600_000, READ_MS = 60_000
// pty_list current_command of a listed seat that is not running (Aiterm agent lifecycle/resume states and "vanished"); one source for liveness (remote-seat.md "Seat liveness").
export const dormantSeats = new Set(['stopping', 'hibernated', 'resuming', 'failed', 'unknown', 'vanished'])
const HARNESSES = new Set(['codex-cli', 'claude-code', 'grok-cli', 'cursor-cli', 'antigravity-machine', 'opencode-machine'])
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
const launch = value => typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value)
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const keys = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...names].sort().join(',')
// Aiterm interim-words start token on a non-Codex running row (Aiterm 0.70.5 A-1b); returns its completion cursor c, else null.
export const interimStartCursor = value => {
  const match = typeof value === 'string' ? /^v1:(\d{1,15}):[bu]:\d{1,15}$/u.exec(value) : null
  return match ? Number(match[1]) : null
}
const point = value => JSON.stringify([value.sessionId, value.launchId, value.turnId])
const failure = (kind, status) => Object.assign(new Error(`CURRENT_WORK_${kind}`), { code: `CURRENT_WORK_${kind}`, status })

export function workSummaryInput(input) {
  if (!keys(input, ['expected', 'summary']) || !keys(input.expected, ['sessionId', 'launchId', 'turnId', 'revision'])
    || !text(input.expected.sessionId) || !launch(input.expected.launchId) || !text(input.expected.turnId) || !uuid(input.expected.revision)
    || input.summary !== null && (typeof input.summary !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(input.summary)
      || !input.summary.trim() || [...input.summary.trim()].length > 160)) throw failure('INPUT_INVALID', 400)
  return { expected: { ...input.expected }, summary: input.summary === null ? null : input.summary.trim() }
}

// after_turn (current-work.md): every change of read(botId) per listener over a queue change stream.
// A refused read (engine exchange) is retried on the next change of any Bot.
export function watchCurrentTurn(watchQueue, read, listener) {
  if (typeof listener !== 'function') throw failure('LISTENER_INVALID', 400)
  const last = new Map(), retry = new Set()
  return watchQueue(change => {
    for (const botId of [...retry, ...(Array.isArray(change?.botIds) ? change.botIds : [])]) {
      let turn
      try { turn = read(botId) } catch { retry.add(botId); continue }
      retry.delete(botId)
      const startedAt = turn.startedAt ?? null, key = `${turn.state}:${turn.turnId}:${startedAt}`
      if (last.get(botId) === key) continue
      last.set(botId, key)
      try { listener({ botId, state: turn.state, turnId: turn.turnId, startedAt }) } catch {}
    }
  })
}

// a41: Aiterm 0.70.42 own_work. Processes count only when Aiterm echoes the exclusion-list digest this read sent;
// child results come from Aiterm's fixed attribution (same release). Fixed order: subagent before background.
export function ownWork(value, digest) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const count = n => Number.isSafeInteger(n) && n > 0
  const since = at => typeof at === 'string' && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null
  if (count(value.child_results)) return { kind: 'subagent', detail: null, since: null }
  // a69: the harness's own unfinished background tasks (an in-process agent has no child process). Not excludable.
  const task = count(value.tasks) && value.task && typeof value.task === 'object' ? value.task : null
  const taskReason = kind => ({ kind, detail: text(task?.label) ? task.label.replace(/\s+/gu, ' ').trim().slice(0, 120) : null, since: since(task?.since) })
  if (task?.kind === 'agent') return taskReason('subagent')
  if (text(digest) && value.exclusions_digest === digest && count(value.processes)) {
    const oldest = value.oldest, words = oldest && typeof oldest === 'object' && text(oldest.exe)
      ? [oldest.exe, ...(Array.isArray(oldest.args) ? oldest.args.filter(text).slice(0, 2) : [])].join(' ').replace(/\s+/gu, ' ').trim() : ''
    return { kind: 'background', detail: words || null, since: since(oldest?.since) }
  }
  return count(value.tasks) ? taskReason('background') : null
}

// UI state stays observation-based; restart references also use actual accepted native input.
export class CurrentWork {
  constructor({ now = () => new Date().toISOString(), monotonic = () => performance.now(), notify = () => {}, ended = () => {}, observed = () => {}, activityPath = null, reportActivity = () => {} } = {}) {
    this.now = now; this.monotonic = monotonic; this.notify = notify; this.ended = botId => { try { ended(botId) } catch {} }; this.observed = () => { try { observed() } catch {} }
    this.activityPath = activityPath; this.reportActivity = () => { try { Promise.resolve(reportActivity()).catch(() => {}) } catch {} }; this.restartActivity = new Map(); this.activityQueue = Promise.resolve(); this.activityPending = 0
    this.records = new Map(); this.pending = new Map(); this.reads = new Map(); this.seq = 0; this.closed = false; this.timer = null
  }
  saveActivity() {
    if (!this.activityPath) return this.activityQueue
    const targets = [...this.restartActivity.values()].map(value => ({ ...value }))
    this.activityPending++
    const saving = this.activityQueue.then(async () => {
      // A save queued before a handover runs after it: the new engine is then the only writer (host-factory.md).
      const path = this.activityPath
      if (!path) return
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      // A handover during the await moved ownership; a write already in writeAtomic is ordered by the successor's queue.
      if (this.activityPath !== path) return
      await writeAtomic(path, { schema: 'bellteam.execution-activity.v1', targets })
    })
    this.activityQueue = saving.catch(() => { this.reportActivity() }).finally(() => { this.activityPending-- })
    return saving
  }
  startedActivity(botId, harness, sessionId, receipt) {
    if (this.closed || !text(botId) || !text(harness) || receipt?.session_id !== sessionId || !launch(receipt.launch_id)) return null
    const value = { botId, harness, sessionId, launchId: receipt.launch_id, observedAt: this.now() }
    this.restartActivity.set(botId, value); void this.saveActivity().catch(() => {})
    return value
  }
  finishedActivity(botId, expected) {
    if (!expected || this.restartActivity.get(botId) !== expected) return
    this.restartActivity.delete(botId); void this.saveActivity().catch(() => {})
  }
  async takeRestartActivity() {
    if (!this.activityPath) return []
    await this.activityQueue
    let file
    try {
      file = await open(this.activityPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = await file.stat()
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.nlink !== 1 || info.size > 65536) throw Error('ACTIVITY_INVALID')
      const value = JSON.parse(await file.readFile('utf8'))
      if (!keys(value, ['schema', 'targets']) || value.schema !== 'bellteam.execution-activity.v1' || !Array.isArray(value.targets)
        || value.targets.some(row => !keys(row, ['botId','harness','sessionId','launchId','observedAt'])
          || ![row.botId,row.harness,row.sessionId].every(text) || !launch(row.launchId) || typeof row.observedAt !== 'string' || !Number.isFinite(Date.parse(row.observedAt)))
        || new Set(value.targets.map(row => row.botId)).size !== value.targets.length) throw Error('ACTIVITY_INVALID')
      this.restartActivity.clear()
      await this.saveActivity()
      return value.targets
    } catch (error) {
      if (error.code !== 'ENOENT') this.reportActivity()
      return []
    } finally { await file?.close() }
  }
  record(botId) {
    if (!this.records.has(botId)) this.records.set(botId, {
      botId, sessionId: null, launchId: null, turnId: null, startedAt: null, revision: randomUUID(), state: 'unknown',
      observedAt: null, observedMono: null, summary: null, summaryStatus: 'missing', summaryUpdatedAt: null,
      summaryMono: null, lastRead: 0, barrier: 0, reset: 0, completed: null, settledSeq: 0, absentMono: null, listed: null, live: null, own: null, ownMono: null,
    })
    return this.records.get(botId)
  }
  changed(record) {
    record.revision = randomUUID()
    const pending = this.pending.get(record.botId)
    if (pending && pending.expected.revision !== record.revision) this.finish(pending, failure('CONFLICT', 409))
    // Notification failure must not turn a committed self report into a failed/retried update.
    try { this.notify(record.botId) } catch {}
  }
  clearSummary(record) {
    record.summary = null; record.summaryStatus = 'missing'; record.summaryUpdatedAt = null; record.summaryMono = null
  }
  // keepLive: endRead settles the row's liveness itself; every other reset (stale read, stop, session change) forgets it.
  unknown(record, barrier = true, keepLive = false) {
    if (barrier) record.barrier = ++this.seq
    if (!keepLive) { record.live = null; record.absent = false }
    const changed = record.state !== 'unknown' || record.launchId !== null || record.summaryStatus !== 'missing'
    const left = record.state === 'working' || Boolean(record.own)
    record.state = 'unknown'; record.launchId = null; record.turnId = null; record.startedAt = null; record.observedMono = null; record.absentMono = null; record.own = null; record.ownMono = null
    this.clearSummary(record)
    if (this.pending.has(record.botId)) this.finish(this.pending.get(record.botId), failure('UNAVAILABLE', 503))
    if (changed) this.changed(record)
    if (left) this.ended(record.botId)
  }
  // False only while a stop or a finished turn is newer than the last read (even an unread one): a held delivery then does not
  // show the seat working. Our own launch raises the read barrier too, but is not a reset: the delivery it starts is held.
  readAfterReset(botId) { const record = this.records.get(botId); return !record || record.lastRead >= (record.reset ?? 0) } // no reset: a record handed over by an older engine
  invalidate(botId, { launch = false } = {}) {
    this.finishedActivity(botId, this.restartActivity.get(botId))
    const record = this.record(botId)
    this.unknown(record)
    if (!launch) record.reset = record.barrier
    this.schedule()
  }
  sync(botId, sessionId, available = true) {
    const record = this.record(botId)
    if (record.sessionId !== sessionId) { this.unknown(record); record.sessionId = sessionId; record.absent = false; record.settledSeq = 0; record.listed = null; record.live = null }
    if (!available || this.closed) this.unknown(record)
    this.expire(record)
    return record
  }
  // Start of the newest read still in flight and younger than READ_MS, else null.
  holding(now = this.monotonic()) {
    const starts = [...this.reads.values()].filter(start => now - start < READ_MS)
    return starts.length ? Math.max(...starts) : null
  }
  expire(record) {
    const now = this.monotonic()
    if (record.state !== 'unknown' && now - record.observedMono >= NATIVE_MS) { if (this.holding(now) === null) this.unknown(record, false) }
    else if (record.summaryStatus === 'current' && now - record.summaryMono >= SUMMARY_MS) {
      record.summary = null; record.summaryStatus = 'stale'; this.changed(record)
    }
  }
  snapshot(botId, sessionId, available = true) {
    const record = this.sync(botId, sessionId, available), now = this.monotonic()
    // Trony 2026-11-11: no live seat reads idle in the DTO too, while that read is fresh (same 15 s / read hold as a row).
    const absentIdle = record.state === 'unknown' && record.absent && record.absentMono !== null
      && (now - record.absentMono < NATIVE_MS || this.holding(now) !== null)
    return { state: absentIdle ? 'idle' : record.state, summary: record.summary, summaryStatus: record.summaryStatus,
      summaryUpdatedAt: record.summaryUpdatedAt, observedAt: record.observedAt,
      source: record.summaryStatus === 'missing' ? null : 'self_reported' }
  }
  binding(botId, sessionId, available = true) {
    const record = this.sync(botId, sessionId, available)
    return record.state === 'working' ? { sessionId: record.sessionId, launchId: record.launchId, turnId: record.turnId, revision: record.revision } : null
  }
  // after_turn: the owning Bot's actual current turn (current-work.md). Pure read of the latest observation.
  // startedAt only on request: the members after_turn validators accept exactly {state,turnId}.
  turn(botId, { startedAt = false } = {}) {
    const record = this.records.get(botId)
    if (record) this.expire(record)
    const turn = record?.state === 'working'
      ? { state: 'working', turnId: createHash('sha256').update(point(record)).digest('hex') }
      : { state: record?.state === 'idle' || record?.state === 'unknown' && record.absent ? 'idle' : 'unknown', turnId: null }
    return startedAt ? { ...turn, startedAt: turn.state === 'working' ? record.startedAt : null } : turn
  }
  // a41 (current-work.md "Own work"): why an idle seat still works on its own (subagent / background), from the latest fresh read.
  own(botId) {
    const record = this.records.get(botId)
    if (record) this.expire(record)
    if (record?.state !== 'idle' || !record.own) return null
    const now = this.monotonic()
    return now - record.ownMono < NATIVE_MS || this.holding(now) !== null ? record.own : null
  }
  beginRead(targets) {
    for (const target of targets) this.sync(target.botId, target.sessionId, target.current())
    const read = { seq: ++this.seq, targets }
    this.reads.set(read.seq, this.monotonic())
    return read
  }
  endRead(read, data) {
    this.reads.delete(read.seq)
    if (this.closed) return
    // Rows held from a waiting pty_list are confirmed only as of data.asOf, the start of its last answered call.
    const asOf = Number.isInteger(data?.asOf) ? Math.min(data.asOf, read.seq) : read.seq
    const valid = data?.schema === 'aiterm.seat-turns.v1' && !Object.hasOwn(data, 'error') && Array.isArray(data.seats)
    const rows = valid ? data.seats : []
    // Aiterm >= 0.70.7: terminal-bound seats whose terminal was not read this time (current-work.md "unread").
    const unread = new Set(valid && Array.isArray(data.unread) ? data.unread.filter(text) : [])
    for (const target of read.targets) {
      const record = this.record(target.botId)
      if (read.seq <= record.barrier || read.seq <= record.lastRead) continue
      record.lastRead = read.seq
      if (!target.current() || target.sessionId !== record.sessionId) { this.unknown(record); continue }
      // remote-seat.md "Seat liveness": unread names only sessions Aiterm holds, so they count as present.
      if (valid) record.listed = unread.has(target.sessionId) || rows.some(row => row?.session_id === target.sessionId)
      // remote-seat.md "Seat liveness": an unread seat is never confirmed live.
      if (unread.has(target.sessionId)) { record.live = null; continue }
      const matches = rows.filter(row => row?.session_id === target.sessionId)
      // live: the row says the seat is running (current_command not dormant); absent or dormant = not live; no readable command = not confirmed.
      record.live = !valid ? null : matches.length === 0 ? false
        : matches.length === 1 && typeof matches[0]?.current_command === 'string' ? !dormantSeats.has(matches[0].current_command) : null
      // A valid read without this seat proves no turn can run (after_turn reads it as idle; the DTO stays unknown).
      const absent = valid && matches.length === 0
      if (record.absent !== absent) { record.absent = absent; try { this.notify(record.botId) } catch {} }
      if (absent) record.settledSeq = asOf
      const row = matches.length === 1 ? matches[0] : null, turn = row?.turn
      const running = turn?.state === 'running' && text(turn.turn_id) && (baseHarness(row.harness) === 'codex-cli'
        || keys(turn, ['state', 'turn_id', 'started_at', 'event_cursor', 'interim_from', 'wait_process'])
          && typeof turn.started_at === 'string' && Number.isFinite(Date.parse(turn.started_at))
          && turn.event_cursor === null && (turn.interim_from === null || interimStartCursor(turn.interim_from) !== null)
          && turn.wait_process === null)
      const idle = turn?.state === 'idle' && Object.keys(turn).length === 1
      const kind = baseHarness(row?.harness)
      if (!valid || !HARNESSES.has(kind) || kind !== (target.harness ?? 'codex-cli')
        || !launch(row?.launch_id) || !running && !idle) {
        // No barrier: a read is not a reset (lastRead already fences older reads), so a turn BellTeam follows stays working.
        this.unknown(record, false, true)
        // A fresh valid read without the row: the DTO reads idle until it ages (snapshot); any later unknown() clears it.
        if (absent) { record.observedAt = this.now(); record.absentMono = this.monotonic() }
        continue
      }
      // A row that still shows a turn completedTurn() ended leaves the seat idle (a held row stays until the next change).
      const live = running && record.completed !== point({ sessionId: target.sessionId, launchId: row.launch_id, turnId: turn.turn_id })
      const next = { sessionId: target.sessionId, launchId: row.launch_id, turnId: live ? turn.turn_id : null }
      const state = live ? 'working' : 'idle'
      if (!live) record.settledSeq = asOf
      const changed = record.state !== state || record.launchId !== next.launchId || record.turnId !== next.turnId
      const left = !live && (record.state === 'working' || Boolean(record.own))
      if (changed) {
        const started = live && typeof turn.started_at === 'string' && Number.isFinite(Date.parse(turn.started_at))
        this.clearSummary(record); Object.assign(record, next, { state, startedAt: started ? new Date(turn.started_at).toISOString() : null })
      }
      record.observedAt = this.now(); record.observedMono = this.monotonic()
      // Own work keeps its own read clock: a turn completion (completedTurn) refreshes the native state, not this.
      const own = ownWork(row.own_work, read.digest)
      record.ownMono = this.monotonic()
      if (JSON.stringify(own) !== JSON.stringify(record.own)) { record.own = own; if (!changed) try { this.notify(record.botId) } catch {} }
      const active = this.restartActivity.get(target.botId)
      if (live) {
        if (active?.sessionId === target.sessionId && active.launchId === row.launch_id) {
          active.observedAt = record.observedAt; void this.saveActivity().catch(() => {})
        } else this.startedActivity(target.botId, kind, target.sessionId, { session_id: target.sessionId, launch_id: row.launch_id })
      } else if (active?.sessionId === target.sessionId) this.finishedActivity(target.botId, active)
      if (changed) this.changed(record)
      if (left) this.ended(record.botId)
      this.expire(record)
      const pending = this.pending.get(target.botId)
      if (pending && asOf > pending.seq) this.commit(pending, record)
    }
    this.observed()
    this.schedule()
  }
  // Whether the latest valid read for this session found the seat (null = not read yet). runningBots for remote seats.
  listed(botId, sessionId) {
    const record = this.records.get(botId)
    return record?.sessionId === sessionId ? record.listed ?? null : null
  }
  // Whether the latest valid read showed the seat running, not hibernated/resuming/failed (null = not confirmed). runningBots({liveOnly}) for remote seats.
  live(botId, sessionId) {
    const record = this.records.get(botId)
    return record?.sessionId === sessionId ? record.live ?? null : null
  }
  // control-details.md "受付後の追跡失敗の自己退役": a valid read begun after `seq` (or Aiterm's done) found no turn on this session.
  settledAfter(botId, sessionId, seq) {
    const record = this.records.get(botId)
    return record?.sessionId === sessionId && record.settledSeq > seq
  }
  completedTurn(result) {
    if (result?.schema !== 'aiterm.agent-wait-result.v1' || result.outcome !== 'done'
      || !text(result.session_id) || !launch(result.launch_id) || !text(result.turn_id)) return
    const done = point({ sessionId: result.session_id, launchId: result.launch_id, turnId: result.turn_id })
    // Aiterm's done for this exact turn is a native observation: idle now (not unknown until the next read, which for a
    // Mac seat is 10-20 s away); reads begun before it are fenced, and a later read showing this turn running is unknown.
    for (const record of this.records.values()) if (record.state === 'working' && point(record) === done) {
      record.completed = done; record.reset = record.barrier = ++this.seq; this.clearSummary(record)
      Object.assign(record, { state: 'idle', turnId: null, startedAt: null, observedAt: this.now(), observedMono: this.monotonic() })
      record.settledSeq = record.barrier
      if (this.pending.has(record.botId)) this.finish(this.pending.get(record.botId), failure('UNAVAILABLE', 503))
      this.changed(record)
      this.ended(record.botId)
    }
    this.observed()
    this.schedule()
  }
  actor(record, source) {
    const origin = source?.source?.launch
    return source?.sourceSession === record.sessionId && origin?.session_id === record.sessionId && origin?.launch_id === record.launchId
  }
  selfBinding(botId, sessionId, source, available = true) {
    const binding = this.binding(botId, sessionId, available)
    return binding && this.actor(this.record(botId), source) ? binding : null
  }
  update(botId, sessionId, input, source, current = () => true) {
    const { expected, summary } = workSummaryInput(input)
    source = { sourceSession: source?.sourceSession, source: { launch: source?.source?.launch ? { ...source.source.launch } : null } }
    const record = this.sync(botId, sessionId, current())
    if (source.sourceSession !== sessionId || source.source.launch?.session_id !== sessionId || !launch(source.source.launch?.launch_id)) throw failure('FORBIDDEN', 403)
    if (record.state !== 'working' || this.closed) throw failure('UNAVAILABLE', 503)
    if (!this.actor(record, source)) throw failure('FORBIDDEN', 403)
    if (!Object.entries(expected).every(([key, value]) => record[key] === value)) throw failure('CONFLICT', 409)
    if (this.pending.has(botId)) throw failure('CONFLICT', 409)
    return new Promise((resolve, reject) => {
      const pending = { botId, expected, summary, source, current, seq: ++this.seq, resolve, reject }
      pending.timer = setTimeout(() => this.finish(pending, failure('UNAVAILABLE', 503)), NATIVE_MS)
      this.pending.set(botId, pending)
    })
  }
  commit(pending, record) {
    if (!pending.current()) { this.unknown(record); this.finish(pending, failure('UNAVAILABLE', 503)); return }
    if (!this.actor(record, pending.source)) { this.finish(pending, failure('FORBIDDEN', 403)); return }
    if (record.state !== 'working' || !Object.entries(pending.expected).every(([key, value]) => record[key] === value)) {
      this.finish(pending, failure('CONFLICT', 409)); return
    }
    this.pending.delete(record.botId); clearTimeout(pending.timer)
    const changed = pending.summary !== null || record.summaryStatus !== 'missing'
    record.summary = pending.summary; record.summaryStatus = pending.summary === null ? 'missing' : 'current'
    record.summaryUpdatedAt = pending.summary === null ? null : this.now()
    record.summaryMono = pending.summary === null ? null : this.monotonic()
    if (changed) this.changed(record)
    pending.resolve({ currentWork: this.snapshot(record.botId, record.sessionId), currentWorkBinding: this.binding(record.botId, record.sessionId) })
  }
  finish(pending, error) {
    if (this.pending.get(pending.botId) !== pending) return
    this.pending.delete(pending.botId); clearTimeout(pending.timer); pending.reject(error)
  }
  schedule() {
    clearTimeout(this.timer); this.timer = null
    if (this.closed) return
    const hold = this.holding(), held = hold === null ? -Infinity : hold + READ_MS
    const deadlines = [...this.records.values()].flatMap(record => [
      ...(record.state !== 'unknown' ? [Math.max(record.observedMono + NATIVE_MS, held)] : []),
      ...(record.summaryStatus === 'current' ? [record.summaryMono + SUMMARY_MS] : []),
    ])
    if (!deadlines.length) return
    this.timer = setTimeout(() => {
      this.timer = null
      for (const record of this.records.values()) this.expire(record)
      this.schedule()
    }, Math.max(1, Math.min(...deadlines) - this.monotonic()))
    this.timer.unref?.()
  }
  close() {
    this.closed = true; clearTimeout(this.timer); this.timer = null
    for (const pending of this.pending.values()) this.finish(pending, failure('UNAVAILABLE', 503))
    for (const record of this.records.values()) this.unknown(record)
  }
}
