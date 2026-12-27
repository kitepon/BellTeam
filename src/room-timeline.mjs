import { closeSync, openSync, readSync } from 'node:fs'
import { appendFile, open } from 'node:fs/promises'
import { withMachineStreamWriteLock } from './machine-stream-file.mjs'
import { TimelineIndex, roomPeerOf, roomPreviewRow } from './timeline-index.mjs'

// room-v2 (rooms.md "Unified room log"): one append-only log per room, written when a member's normal chat row appears or changes.
// Reading a room reads only this file (no per-member fan-out). A later entry with the same row id replaces the earlier one (status, answer).
export const ROOM_TIMELINE_SCHEMA = 'bellteam.room-timeline.v1'
const ROOM_TIMELINE_CHUNK_BYTES = 8 * 1024 * 1024, ROOM_TIMELINE_PRIME = 32

// A member's chat row, carried into the room log under a room-unique id and with the member's identity.
export function roomEntry(bot, item) {
  return { schema: ROOM_TIMELINE_SCHEMA, item: { ...item, id: `${bot.id}:${item.id}`, botId: bot.id, bot: { id: bot.id, name: bot.name } } }
}

// The conversation child (direct rows) and the body (machine rows, cards) both append to one room log: one line per entry, under the same
// cross-process write lock the machine stream file uses, so two writers never interleave bytes.
export const appendRoomEntries = (path, entries) =>
  withMachineStreamWriteLock(path, () => appendFile(path, entries.map(entry => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 }))

// A Bot's own row (words, answer, seat row) names its author as `sender`, as the member's own chat rows do; older rows were written without it,
// so it is added when the log is read (clients draw the header from sender and fall back to bot).
export function withSender(item) {
  return item.direction === 'incoming' && item.bot?.id && !item.sender && ['message', 'interim', 'machine_event'].includes(item.kind)
    ? { ...item, sender: { id: item.bot.id, name: item.bot.name ?? item.bot.id } } : item
}

export class RoomTimeline {
  constructor(path, { chunkBytes = ROOM_TIMELINE_CHUNK_BYTES } = {}) { this.path = path; this.chunkBytes = chunkBytes; this.state = this.#empty(); this.queue = Promise.resolve() }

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
    return { sender, at: item.at, message: item.message, image: item.image === true, imageAsset: item.imageAsset ?? null,
      imageAssets: item.imageAssets ?? [], file_assets: item.file_assets, origin: item.origin }
  }

  #empty() { return { ino: null, offset: 0, signature: null, keys: new Map(), fd: null, index: new TimelineIndex([], [], ref => this.#draw(ref)) } }
  #reset() { this.#closeFd(); return this.state = this.#empty() }
  #closeFd() { if (this.state.fd !== null) try { closeSync(this.state.fd) } catch { /* already closed */ } }
  // shortcut: one fd per room log, closed on a reset only; a RoomTimeline dropped with its room leaves it to the process exit.
  #draw(ref) {
    this.state.fd ??= openSync(this.path, 'r')
    const buffer = Buffer.alloc(ref.len)
    if (readSync(this.state.fd, buffer, 0, ref.len, ref.off) !== ref.len) throw new TypeError('ROOM_TIMELINE_INVALID')
    const record = JSON.parse(buffer.toString('utf8'))
    if (record?.schema !== ROOM_TIMELINE_SCHEMA || record.item?.id !== ref.id) throw new TypeError('ROOM_TIMELINE_INVALID')
    return withSender(record.item)
  }

  async readAppended() {
    let file
    try { file = await open(this.path, 'r') }
    catch (error) { if (error.code !== 'ENOENT') throw error; return this.#reset() }
    try {
      const info = await file.stat({ bigint: true }), size = Number(info.size), ino = `${info.dev}:${info.ino}`
      const signature = `${info.mtimeNs}:${info.ctimeNs}`
      const state = this.state
      if (ino !== state.ino || size < state.offset || (size === state.offset && signature !== state.signature)) this.#reset()
      Object.assign(this.state, { ino })
      if (size === this.state.offset) { this.state.signature = signature; return this.state }
      // Bounded pieces, never the whole file as one string: a log over 512 MiB (V8's string limit) made the first read throw ERR_STRING_TOO_LONG (rooms.md).
      for (let piece = this.chunkBytes; this.state.offset < size;) {
        const buffer = Buffer.alloc(Math.min(piece, size - this.state.offset))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, this.state.offset)
        const complete = bytesRead ? buffer.lastIndexOf(0x0a, bytesRead - 1) + 1 : 0
        if (complete === 0) {
          if (bytesRead < piece) break // the last line is still being written: the next read takes it
          piece *= 2; continue // one line longer than the piece
        }
        // The index keeps only a Ref (off/len in the file), the time and the id per row; the row is read when it is drawn (rooms.md "索引は行の本文を持たない").
        const entries = []
        for (let start = 0, end = buffer.indexOf(0x0a); end !== -1 && start < complete; start = end + 1, end = buffer.indexOf(0x0a, start)) {
          if (end === start) continue
          const record = JSON.parse(buffer.toString('utf8', start, end))
          if (record?.schema !== ROOM_TIMELINE_SCHEMA || typeof record.item?.id !== 'string') throw new TypeError('ROOM_TIMELINE_INVALID')
          const { id, at } = record.item, off = this.state.offset + start, len = end - start
          let ref = this.state.keys.get(id)
          const peer = roomPeerOf(record.item)
          if (ref) Object.assign(ref, { off, len, peer }); else this.state.keys.set(id, ref = { id, off, len, peer })
          entries.push([ref, { id, at }, record.item])
        }
        this.state.index.setMany(entries)
        // A small batch (a normal append) was just parsed: keep those rows drawn, so reading them next does not parse them again.
        if (entries.length <= ROOM_TIMELINE_PRIME) for (const [ref, , item] of entries) this.state.index.prime(ref, withSender(item))
        this.state.offset += complete; piece = this.chunkBytes
      }
      this.state.signature = signature
      return this.state
    } finally { await file.close() }
  }
}

