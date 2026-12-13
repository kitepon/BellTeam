import { appendFile, open } from 'node:fs/promises'
import { withMachineStreamWriteLock } from './machine-stream-file.mjs'
import { TimelineIndex } from './timeline-index.mjs'

// room-v2 (rooms.md "Unified room log"): one append-only log per room, written when a member's normal chat row appears or changes.
// Reading a room reads only this file (no per-member fan-out). A later entry with the same row id replaces the earlier one (status, answer).
export const ROOM_TIMELINE_SCHEMA = 'bellteam.room-timeline.v1'
const ROOM_TIMELINE_CHUNK_BYTES = 8 * 1024 * 1024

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
  constructor(path, { chunkBytes = ROOM_TIMELINE_CHUNK_BYTES } = {}) { this.path = path; this.chunkBytes = chunkBytes; this.state = empty(); this.queue = Promise.resolve() }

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
    if (!item || typeof item.message !== 'string') return null
    const sender = item.direction === 'outgoing' ? { id: 'user', name: 'ユーザー' } : { id: item.bot.id, name: item.bot.name }
    return { sender, at: item.at, message: item.message, image: item.image === true, imageAssets: item.imageAssets ?? [] }
  }

  async readAppended() {
    let file
    try { file = await open(this.path, 'r') }
    catch (error) { if (error.code !== 'ENOENT') throw error; return this.state = empty() }
    try {
      const info = await file.stat({ bigint: true }), size = Number(info.size), ino = `${info.dev}:${info.ino}`
      const signature = `${info.mtimeNs}:${info.ctimeNs}`
      const state = this.state
      if (ino !== state.ino || size < state.offset || (size === state.offset && signature !== state.signature)) this.state = empty()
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
        const records = buffer.toString('utf8', 0, complete).split('\n').filter(Boolean).map(line => JSON.parse(line))
        for (const record of records) if (record?.schema !== ROOM_TIMELINE_SCHEMA || typeof record.item?.id !== 'string') throw new TypeError('ROOM_TIMELINE_INVALID')
        this.state.index.setMany(records.map(({ item }) => {
          const key = this.state.keys.get(item.id) ?? Symbol(item.id)
          this.state.keys.set(item.id, key)
          return [key, withSender(item)]
        }))
        this.state.offset += complete; piece = this.chunkBytes
      }
      this.state.signature = signature
      return this.state
    } finally { await file.close() }
  }
}

function empty() { return { ino: null, offset: 0, signature: null, keys: new Map(), index: new TimelineIndex() } }
