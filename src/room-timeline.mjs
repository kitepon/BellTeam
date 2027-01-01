import { closeSync, openSync, readSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { cloneMark, cloneName, splitCloneAddress } from './direct-log-record.mjs'
import { loadRoomCheckpoint, saveRoomCheckpoint, tailHashOf } from './conversation-index-checkpoint.mjs'
import { appendLines, withMachineStreamWriteLock } from './machine-stream-file.mjs'
import { TimelineIndex, roomPeerOf, roomPreviewRow } from './timeline-index.mjs'
import { follow } from './conversation/step.mjs'
import indexMachine from './room-timeline-index.machine.json' with { type: 'json' }
import saveMachine from './room-checkpoint-save.machine.json' with { type: 'json' }

// room-v2 (rooms.md "Unified room log"): one append-only log per room, written when a member's normal chat row appears or changes.
// Reading a room reads only this file (no per-member fan-out). A later entry with the same row id replaces the earlier one (status, answer).
export const ROOM_TIMELINE_SCHEMA = 'bellteam.room-timeline.v1'
const ROOM_TIMELINE_CHUNK_BYTES = 8 * 1024 * 1024, ROOM_TIMELINE_PRIME = 32
// rooms.md "Thresholds and budget": rooms.list pays the sum over rooms, so the minimum is small and the step grows with the log.
const ROOM_CHECKPOINT_BYTES = 4 << 20, ROOM_CHECKPOINT_MAX_STEP = 64 << 20

// A member's chat row, carried into the room log under a room-unique id and with the member's identity.
export function roomEntry(bot, item) {
  return { schema: ROOM_TIMELINE_SCHEMA, item: { ...item, id: `${bot.id}:${item.id}`, botId: bot.id, bot: { id: bot.id, name: bot.name } } }
}

// rooms.md "一回の送信は一行": the recipients of one Owner send that were refused at receipt have no row, so the log gets this one.
const refusedId = send => `send:${send}`
export function roomRefusedEntry({ send, refused, at }) {
  return { schema: ROOM_TIMELINE_SCHEMA, item: { id: refusedId(send), kind: 'room_send_refused', at, room_send: send, refused } }
}

const OVERALL = ['failed', 'unknown', 'running', 'steered', 'dispatching', 'queued', 'stopped', 'delivered']
const PER_RECIPIENT = ['delivery_error', 'deliveryTracking', 'steered', 'to_seat']

// The member rows of one send (in log order) as the one row the room shows.
export function foldRoomSend(rows, refused = []) {
  if (rows.length === 1 && !refused.length) return rows[0]
  const { delivery: _delivery, delivery_error: _error, deliveryTracking: _tracking, steered: _steered, to_seat: _seat, bot: _bot, botId: _botId, ...shared } = rows[0]
  const deliveries = [
    ...rows.map(row => ({ target: row.to_seat ? `${row.botId}#${row.to_seat.clone_id}` : row.botId, name: row.bot.name, delivery: row.delivery,
      ...Object.fromEntries(PER_RECIPIENT.filter(key => row[key] !== undefined).map(key => [key, row[key]])) })),
    ...refused.map(({ target, name, code }) => {
      const { cloneId } = splitCloneAddress(target)
      return { target, name, delivery: 'failed', delivery_error: { code }, ...(cloneId ? { to_seat: { kind: 'clone', clone_id: cloneId } } : {}) }
    }),
  ]
  const delivery = OVERALL.find(value => deliveries.some(entry => entry.delivery === value))
  const failed = deliveries.filter(entry => entry.delivery === 'failed')
  const tracking = delivery === 'failed' && failed.every(entry => entry.deliveryTracking) ? failed[0].deliveryTracking : null
  // Released Windows / Linux / Android apps draw the recipient line from bot.name.
  const name = deliveries.map(entry => entry.to_seat ? cloneName(entry.name, entry.to_seat.number) : entry.name).join('、')
  return { ...shared, ...(delivery ? { delivery } : {}), ...(tracking ? { deliveryTracking: tracking } : {}), bot: { id: rows[0].botId, name }, deliveries }
}

// The conversation child (direct rows) and the body (machine rows, cards) both append to one room log: one line per entry, under the same
// cross-process write lock the machine stream file uses, so two writers never interleave bytes.
export const appendRoomEntries = (path, entries) =>
  withMachineStreamWriteLock(path, () => appendLines(path, entries.map(entry => `${JSON.stringify(entry)}\n`).join('')))

// rooms.md "Bad lines in a room log": a row starts with these bytes, and they cannot appear inside a JSON string.
const ROW_HEAD = Buffer.from(`{"schema":"${ROOM_TIMELINE_SCHEMA}",`)
const json = bytes => { try { return JSON.parse(bytes.toString('utf8')) } catch { return undefined } }
const isRow = value => value?.schema === ROOM_TIMELINE_SCHEMA && typeof value.item?.id === 'string'

// One complete line: the row it holds (or null) and `start`, the length of the bad bytes before it, with why they are bad.
export function roomLine(line) {
  const whole = json(line)
  if (isRow(whole)) return { record: whole, start: 0 }
  const at = line.lastIndexOf(ROW_HEAD), rest = at > 0 ? json(line.subarray(at)) : undefined
  const record = isRow(rest) ? rest : null, start = record ? at : line.length
  const bad = line.subarray(0, start)
  return { record, start, reason: bad.includes(0) ? 'nul' : json(bad) === undefined ? 'syntax' : 'schema' }
}

// A Bot's own row (words, answer, seat row) names its author as `sender`, as the member's own chat rows do; older rows were written without it,
// so it is added when the log is read (clients draw the header from sender and fall back to bot).
export function withSender(item) {
  return item.direction === 'incoming' && item.bot?.id && !item.sender && ['message', 'interim', 'machine_event'].includes(item.kind)
    ? { ...item, sender: { id: item.bot.id, name: item.bot.name ?? item.bot.id } } : item
}

export class RoomTimeline {
  constructor(path, { chunkBytes = ROOM_TIMELINE_CHUNK_BYTES, checkpointMinBytes = ROOM_CHECKPOINT_BYTES, checkpointStepBytes = ROOM_CHECKPOINT_BYTES, onCorruption = null } = {}) {
    this.onCorruption = onCorruption; this.reporting = null
    this.path = path; this.chunkBytes = chunkBytes; this.state = this.#empty(); this.queue = Promise.resolve()
    this.indexPath = path.replace(/\.jsonl$/u, '') + '.index.json'
    this.checkpointMinBytes = checkpointMinBytes; this.checkpointStepBytes = checkpointStepBytes; this.saving = null
    this.save = follow(saveMachine) // room-checkpoint-save.machine.json; `saving` is its promise
  }

  snapshot() {
    const run = this.queue.then(() => this.readAppended())
    this.queue = run.catch(() => {})
    return run
  }
  async view() { return (await this.snapshot()).index }
  async messages() { return (await this.snapshot()).index.snapshot() }
  // forward.md / reply.md: any shown text row of the room can be forwarded or quoted; the sender is the member (or the Owner for an Owner row).
  async source(id) {
    const index = (await this.snapshot()).index, at = index.indexOfId(id), item = at < 0 ? null : index.at(at)
    // Cards (secret requests, questions), status rows and folded tool lines are not forwardable or quotable (forward.md).
    if (!item || typeof item.message !== 'string' || item.kind && !['message', 'interim', 'peer', 'machine_event'].includes(item.kind)
      || !roomPreviewRow(item)) return null
    // A received peer row was written by the peer (outside the room), not by the member it is carried under.
    const sender = item.kind === 'peer' && item.direction === 'received' ? { id: item.peer, name: item.peerName ?? item.peer }
      : item.direction === 'outgoing' ? { id: 'user', name: 'ユーザー' } : { id: item.bot.id, name: item.bot.name }
    // from_seat always belongs to the named sender (an Owner row carries none).
    return { sender: { ...sender, ...cloneMark(item.from_seat) }, at: item.at, message: item.message, image: item.image === true, imageAsset: item.imageAsset ?? null,
      imageAssets: item.imageAssets ?? [], file_assets: item.file_assets, origin: item.origin }
  }

  #empty() {
    const state = { ino: null, offset: 0, signature: null, keys: new Map(), fd: null, source: follow(indexMachine), checkpointOffset: 0, sends: new Map() }
    state.index = new TimelineIndex([], [], key => key.members ? this.#drawSend(key, state) : this.#draw(key, state))
    return state
  }
  #reset() { this.#closeFd(); return this.state = this.#empty() }
  #closeFd() { if (this.state.fd !== null) try { closeSync(this.state.fd) } catch { /* already closed */ } }
  // shortcut: one fd per room log, closed on a reset only; a RoomTimeline dropped with its room leaves it to the process exit.
  #draw(ref, state) {
    this.state.fd ??= openSync(this.path, 'r')
    const buffer = Buffer.alloc(ref.len)
    const read = readSync(this.state.fd, buffer, 0, ref.len, ref.off)
    let record = null
    if (read === ref.len) try { record = JSON.parse(buffer.toString('utf8')) } catch { /* not a row of the log */ }
    if (record?.schema !== ROOM_TIMELINE_SCHEMA || record.item?.id !== ref.id) {
      // A wrong ref from a checkpoint would survive every restart. This runs outside the queue, so the next read drops the file.
      state.source.send({ type: 'DRAW_FAILED' })
      throw new TypeError('ROOM_TIMELINE_INVALID')
    }
    return withSender(record.item)
  }
  #drawSend(group, state) {
    return foldRoomSend(group.members.map(ref => this.#draw(ref, state)), group.note ? this.#draw(group.note, state).refused : undefined)
  }

  // The index entry of a ref: itself, or the one entry of its send (null until a member row of the send exists).
  // Id, position and time of a send are its first member row's, so later rows and states never move it.
  #entry(state, ref, item = null) {
    if (!ref.send) return [ref, { id: ref.id, at: ref.at }, item]
    let group = state.sends.get(ref.send)
    if (!group) state.sends.set(ref.send, group = { members: [], note: null, peer: 'user' })
    if (ref.id === refusedId(ref.send)) group.note = ref
    else if (!group.members.includes(ref)) group.members.push(ref)
    const [first] = group.members
    return first ? [group, { id: first.id, at: first.at }, null] : null
  }

  // The checkpoint of this very log, or null: any doubt means the log is read in full.
  async #checkpoint(file, ino, size) {
    const saved = await loadRoomCheckpoint(this.indexPath)
    if (!saved || saved.ino !== ino || saved.offset > size) return null
    return await this.#tailHash(file, saved.offset) === saved.tailHash ? saved : null
  }
  #tailHash(file, offset) {
    return tailHashOf((buffer, position) => file.read(buffer, 0, buffer.length, position).then(result => result.bytesRead), offset)
  }

  // In the background; the tail hash comes from the handle that was read (a path opened later can be another file).
  async #saveLater(file) {
    const state = this.state, { ino, offset } = state
    const step = Math.max(this.checkpointStepBytes, Math.min(ROOM_CHECKPOINT_MAX_STEP, offset / 16))
    if (this.save.value === 'saving' || offset < this.checkpointMinBytes || offset - state.checkpointOffset < step) return
    const tailHash = await this.#tailHash(file, offset)
    if (!tailHash) return
    this.save.send({ type: 'SAVE' })
    this.saving = saveRoomCheckpoint(this.indexPath, { ino, offset, tailHash, refs: [...state.keys.values()] }, { stillCurrent: () => this.state === state })
      .then(done => { if (done) state.checkpointOffset = offset })
      .catch(() => {}) // a cache: a failed write costs only the next start's time
      .finally(() => { this.saving = null; this.save.send({ type: 'ENDED' }) })
  }

  // `bad` is in file order. The stderr line is the only report that names the room; it passes the module stderr mask (no quotes).
  async #report(bad) {
    const room = basename(dirname(this.path))
    let line = 1, at = 0
    try {
      const file = await open(this.path, 'r')
      try {
        const buffer = Buffer.alloc(1 << 20)
        for (const entry of bad) {
          while (at < entry.offset) {
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, entry.offset - at), at)
            if (!bytesRead) break
            for (let i = buffer.indexOf(10); i >= 0 && i < bytesRead; i = buffer.indexOf(10, i + 1)) line++
            at += bytesRead
          }
          entry.line = line
        }
      } finally { await file.close() }
    } catch { /* the file went away: the report goes out with the lines counted so far */ }
    for (const { offset, length, reason, line: number = line } of bad) {
      console.error(`BellTeam room log invalid: room=${room} offset=${offset} length=${length} reason=${reason}`)
      try { await this.onCorruption?.(Object.freeze({ code: 'MESSAGE_LOG_INVALID', line: number, offset, length, reason })) }
      catch { /* a failed report never fails a read */ }
    }
  }

  async readAppended() {
    if (this.state.source.value === 'suspect') { await rm(this.indexPath, { force: true }); this.#reset() }
    let file
    try { file = await open(this.path, 'r') }
    catch (error) { if (error.code !== 'ENOENT') throw error; return this.#reset() }
    try {
      const info = await file.stat({ bigint: true }), size = Number(info.size), ino = `${info.dev}:${info.ino}`
      const signature = `${info.mtimeNs}:${info.ctimeNs}`
      if (ino !== this.state.ino || size < this.state.offset || (size === this.state.offset && signature !== this.state.signature)) this.#reset()
      const state = this.state
      state.ino = ino
      if (size === state.offset) { state.signature = signature; return state }
      // One index.setMany per read: each call sorts every node, so a call per piece makes a large first read quadratic (rooms.md).
      const entries = [], unconfirmed = new Set(), bad = []
      let offset = state.offset
      const saved = offset === 0 ? await this.#checkpoint(file, ino, size) : null
      if (saved) {
        for (const ref of saved.refs) {
          state.keys.set(ref.id, ref)
          const entry = this.#entry(state, ref)
          if (entry) entries.push(entry)
          if (ref.off + ref.len > saved.offset) unconfirmed.add(ref)
        }
        offset = state.checkpointOffset = saved.offset
        state.source.send({ type: 'RESTORED' })
      }
      try {
        // Bounded pieces, never the whole file as one string: a log over 512 MiB (V8's string limit) made the first read throw ERR_STRING_TOO_LONG (rooms.md).
        for (let piece = this.chunkBytes; offset < size;) {
          const buffer = Buffer.alloc(Math.min(piece, size - offset))
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
          const complete = bytesRead ? buffer.lastIndexOf(0x0a, bytesRead - 1) + 1 : 0
          if (complete === 0) {
            if (bytesRead < piece) break // the last line is still being written: the next read takes it
            piece *= 2; continue // one line longer than the piece
          }
          // The index keeps only a Ref (off/len in the file), the time and the id per row; the row is read when it is drawn (rooms.md "索引は行の本文を持たない").
          const rows = []
          for (let start = 0, end = buffer.indexOf(0x0a); end !== -1 && start < complete; start = end + 1, end = buffer.indexOf(0x0a, start)) {
            if (end === start) continue
            const { record, start: skipped, reason } = roomLine(buffer.subarray(start, end))
            if (skipped) bad.push({ offset: offset + start, length: skipped, reason })
            if (!record) continue
            const { id, at } = record.item, off = offset + start + skipped, len = end - start - skipped
            let ref = state.keys.get(id)
            const peer = roomPeerOf(record.item)
            // `send` is fixed when the Ref is made: a later line of the row neither removes nor adds it (rooms.md).
            if (ref) Object.assign(ref, { off, len, peer, at })
            else state.keys.set(id, ref = { id, off, len, peer, at, ...(typeof record.item.room_send === 'string' ? { send: record.item.room_send } : {}) })
            unconfirmed.delete(ref)
            const entry = this.#entry(state, ref, entries.length + rows.length < ROOM_TIMELINE_PRIME ? record.item : null)
            if (entry) rows.push(entry)
          }
          for (const row of rows) entries.push(row)
          offset += complete; piece = this.chunkBytes
        }
      } finally {
        // Not awaited: the report reads the file to number the lines, and the room list does not wait for that.
        if (bad.length) this.reporting = this.#report(bad)
        // Also when a later line throws: offset and index move together.
        state.index.setMany(entries)
        // A small batch (a normal append) was just parsed: keep those rows drawn, so reading them next does not parse them again.
        if (entries.length <= ROOM_TIMELINE_PRIME) for (const [ref, , item] of entries) if (item) state.index.prime(ref, withSender(item))
        state.offset = offset
      }
      // A checkpoint ref past its offset that no later line set again (the log lost its tail in a crash) means the file is not this log's.
      if (!unconfirmed.size) {
        state.signature = signature
        await this.#saveLater(file)
        return state
      }
    } finally { await file.close() }
    await rm(this.indexPath, { force: true })
    this.#reset()
    return this.readAppended()
  }
}
