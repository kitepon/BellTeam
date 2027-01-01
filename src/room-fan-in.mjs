import { roomEntry } from './room-timeline.mjs'

// room-v2 (rooms.md "Unified room log"): when a member's chat row appears or changes, it is written once into the log of every room
// that member belongs to. Reading a room never reads the members' logs.
export class RoomFanIn {
  constructor({ rooms, bots, rowsOf }) {
    this.rooms = rooms; this.bots = bots; this.rowsOf = rowsOf; this.queue = Promise.resolve()
  }

  // The saved record's rows go to the rooms; calls run one at a time so a room log keeps the order the rows were saved in.
  // publish carries the caller's own context (a queued run does not inherit it).
  record(record, publish) {
    // rooms.md: no app draws `dispatching` apart from `queued`, and a room row is appended whole, so that step writes none.
    if (record?.schema === 'bellteam.delivery-status.v1' && record.delivery === 'dispatching') return Promise.resolve()
    return this.#serial(async () => this.#write(await this.rowsOf(record), publish))
  }

  async #write(rows, publish) {
    if (!rows.length) return
    await this.rooms.refresh()
    const changed = []
    for (const room of this.rooms.values()) {
      const entries = []
      for (const { botId, item } of rows) {
        if (!room.memberIds.includes(botId)) continue
        // A message between two members is one line: the sender's copy; the receiver's copy is the same message.
        if (item.kind === 'peer' && item.direction === 'received' && room.memberIds.includes(item.peer)) continue
        entries.push(roomEntry({ id: botId, name: this.bots.get(botId)?.name ?? botId }, item))
      }
      if (!entries.length) continue
      await this.rooms.appendEntries(room.id, entries)
      changed.push(room.id)
    }
    if (changed.length) await publish({ type: 'changed', topics: ['timeline'], all: false, botIds: [], roomIds: changed })
  }

  #serial(run) {
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }
}
