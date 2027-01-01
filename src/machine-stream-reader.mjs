import { isMachineHarness } from './agent-launch-error.mjs'
import readerMachine from './machine-stream-reader.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
// a471 (execution machine-stream.md): ONE reader per machine seat relays Aiterm's stream_read lines to conversation, unchanged.
// Execution routes and interprets nothing; conversation stores the events and owns the cursor.
const WAIT_MS = 30_000, MAX_LINES = 1000, BACKOFF_FIRST_MS = 2000, BACKOFF_MAX_MS = 30_000
export const codeOf = error => error?.code ?? error?.aitermErrorCode ?? /^(?:aiterm: )?([A-Z][A-Z0-9_]+):/u.exec(String(error?.message ?? ''))?.[1]

// The state is what the maps and flags already say; the machine only gives the next one.
function next(state, type) {
  const runner = createRunner(readerMachine, { saved: { id: readerMachine.id, version: readerMachine.version, value: state, timers: [] } })
  runner.send({ type })
  return runner.value
}

export class MachineStreamReaders {
  // client.call('stream_read', ...); port = { cursor(botId), ingest(envelope) } from conversation (null = no relay, the seat just keeps its stream).
  // current(session): the launch record still names this session as a machine seat. gone(session): Aiterm says the seat does not exist (the reader's self-exit).
  constructor({ client, port = null, current = () => true, gone = async () => false, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { client, port, current, gone, sleep })
    this.readers = new Map()
    // End marks (machine-stream.md "Readers after a body restart"): what resume() must not bring back from a listed row.
    this.ended = new Map() // session -> the launch whose reader ended by itself
    this.stoppedAt = new Map() // session -> order number of stop(): covers list reads that began before it
    this.reads = 0
    this.closed = false
  }

  beginRead() { return ++this.reads }

  // Offered by a listed live machine row, so it may repeat on every seat-view read.
  resume(bot, session, identity, readAt) {
    if (readAt < (this.stoppedAt.get(session) ?? 0)) return
    const state = this.#stateOf(session)
    if (state === 'ended' && this.ended.get(session) === (identity?.launchId ?? null)) return
    if (next(state, 'ROW') !== state) this.start(bot, session, identity)
  }

  open() { this.closed = false; this.ended.clear(); this.stoppedAt.clear() }

  // One session's state in machine-stream-reader.machine.json. A running reader comes first: it may have been launched while closed.
  #stateOf(session) {
    if (this.readers.get(session)?.stopped === false) return 'reading'
    if (this.closed) return 'closed'
    if (this.ended.has(session)) return 'ended'
    return this.stoppedAt.has(session) ? 'stopped' : 'idle'
  }

  // A reader that was stopped or replaced marks nothing.
  #selfEnded(session, reader, launchId) {
    if (this.readers.get(session) === reader && next(reader.stopped ? 'stopped' : 'reading', 'SELF_ENDED') === 'ended') this.ended.set(session, launchId ?? null)
  }

  start(bot, session, identity = null) {
    // The legacy conversation reader consumes Claude only; other machine seats keep the normal words path until opt-in.
    if (!this.port || isMachineHarness(identity?.harness) && identity.harness !== 'claude-machine' && this.port.harnessIdentity !== true) return
    const state = this.#stateOf(session)
    this.ended.delete(session)
    const binding = isMachineHarness(identity?.harness) && /^[a-f0-9]{32}$/u.test(identity.launchId ?? '') ? identity : null
    if (next(state, 'LAUNCH') === state) { // already reading: only rebind
      if (binding) this.readers.get(session).binding = binding
      return
    }
    const reader = { stopped: false, binding }
    this.readers.set(session, reader)
    this.#run(bot.id, session, reader).catch(error => process.stderr.write(`BellTeam machine stream: ${session}: ${error?.stack ?? error}\n`))
      .finally(() => { if (this.readers.get(session) === reader) this.readers.delete(session) })
  }

  // chat-from-stream: conversation draws this seat's words from the stream, so execution need not relay them (only while a reader runs; a fork or a TUI seat has none).
  displays(session) { return this.port?.displayFromStream === true && this.readers.get(session)?.stopped === false }

  // How long this seat's own stream has said "idle, nothing pending", or null when it does not say so now (anr: the wait of a delivery ends on it).
  // Only a read taken within two long polls counts: a reader in backoff proves nothing about the seat.
  idleFor(session, now = Date.now()) {
    const reader = this.readers.get(session)
    return reader?.idleSince != null && now - reader.seenAt <= 2 * WAIT_MS ? now - reader.idleSince : null
  }

  stop(session) {
    const state = this.#stateOf(session)
    this.stoppedAt.set(session, ++this.reads)
    const reader = this.readers.get(session)
    if (reader && next(state, 'STOP') === 'stopped') reader.stopped = true
  }

  // An engine that quiesces or retires gives up every reader: its native calls are refused from then on, and the successor (or its own resume) starts them again.
  stopAll() { this.closed = true; for (const reader of this.readers.values()) reader.stopped = true }

  async #run(botId, session, reader) {
    // live: the last answer was of the current launch. Until then a read must not wait: the saved cursor may name a finished launch, and waiting on it holds the current one back.
    let cursor = null, sentState = null, delay = 0, live = false
    try { const saved = await this.port.cursor(botId); if (saved?.session === session && typeof saved.cursor === 'string') cursor = saved.cursor } catch {}
    while (!reader.stopped && await this.current(session)) {
      let read
      const bound = reader.binding?.launchId
      try {
        read = (await this.client.call('stream_read', { session_id: session, ...(cursor ? { cursor } : {}), max_lines: MAX_LINES, wait_ms: live ? WAIT_MS : 0 })).structuredContent
        if (!Array.isArray(read?.lines) || typeof read.cursor !== 'string' || (read.session_id && read.session_id !== session))
          throw new Error('STREAM_READ_INVALID')
        if (reader.stopped) return // stopped while the long poll ran: the lines stay in Aiterm's stream and the next reader reads them from the stored cursor
        const harness = read.harness !== undefined
          ? (isMachineHarness(read.harness) && (read.vendor === undefined || read.harness === `${read.vendor}-machine`) ? read.harness : null)
          : (reader.binding?.launchId === read.launch_id ? reader.binding?.harness ?? null : null)
        const currentLaunchId = typeof read.current_launch_id === 'string' && read.current_launch_id ? read.current_launch_id : null
        const identity = this.port.harnessIdentity === true ? { harness, current_launch_id: currentLaunchId } : {}
        const state = JSON.stringify([read.launch_id, read.state ?? null, identity])
        const currentPending = this.port.harnessIdentity === true && harness && harness !== 'claude-machine'
          && /^[a-f0-9]{32}$/u.test(currentLaunchId ?? '') && currentLaunchId === read.launch_id
          && Array.isArray(read.state?.pending) && read.state.pending.length > 0
        if (read.lines.length || state !== sentState || currentPending) {
          const answer = await this.port.ingest({ botId, session, launch_id: read.launch_id, cursor_from: cursor,
            cursor_after: read.cursor, lines: read.lines, state: read.state, ...identity })
          if (answer?.status === 'resync') { cursor = answer.cursor ?? null; live = false; await this.sleep(BACKOFF_FIRST_MS); continue }
          if (answer?.status !== 'stored') throw new Error('SEAT_STREAM_INGEST_INVALID')
          sentState = state
        }
        // A previous launch stays readable after a wake or restart (its launch_id differs from current_launch_id): once it is drained, read the current launch from its start.
        const old = currentLaunchId && currentLaunchId !== read.launch_id
        cursor = old && read.at_end ? null : read.cursor
        live = !old
        if (!old) {
          const now = Date.now()
          reader.idleSince = read.state?.state === 'idle' && !read.state.pending?.length ? reader.idleSince ?? now : null
          reader.seenAt = now
        }
        delay = 0
        if (read.state?.state === 'exited' && !old) return this.#selfEnded(session, reader, read.launch_id)
      } catch (error) {
        // The launch's files are gone (seat closed): the cursor is stale, start over at the current launch.
        if (codeOf(error) === 'STREAM_CURSOR_STALE') { cursor = null; live = false; continue }
        // A seat that was launched before the stream tools (screen-based machine host) has no stream: nothing to read until its next launch starts a reader.
        if (codeOf(error) === 'STREAM_UNSUPPORTED') return this.#selfEnded(session, reader, bound)
        if (!delay) process.stderr.write(`BellTeam machine stream: ${session}: ${codeOf(error) ?? error?.message}\n`)
        if (await this.gone(session).catch(() => false)) return
        delay = Math.min(BACKOFF_MAX_MS, delay ? delay * 2 : BACKOFF_FIRST_MS)
        await this.sleep(delay)
        continue
      }
    }
  }
}
