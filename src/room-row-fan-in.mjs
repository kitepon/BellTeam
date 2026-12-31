import { RoomFanIn } from './room-fan-in.mjs'
import { RoomRegistry } from './room-registry.mjs'
import { roomEntry } from './room-timeline.mjs'

// room-v2 (rooms.md "Unified room log", machine rows and cards): the body holds the machine seats' stream rows and the Owner cards, so
// the body writes them into the unified log of every room the Bot is in, through the same locked append the conversation child uses.
export class RoomRowFanIn {
  constructor({ roomsRoot, bots, notify = () => {}, report = () => {} }) {
    this.registry = new RoomRegistry({ roomsRoot, bots }); this.bots = bots; this.notify = notify; this.report = report
    this.queue = Promise.resolve(); this.sent = new Map()
  }

  // rows: the Bot's own chat rows (machine_event rows or cards), one entry per room, replaced by id when written again.
  rows(botId, rows) {
    const next = this.queue.then(() => this.#write(botId, rows))
    this.queue = next.catch(error => { try { this.report(error) } catch { /* a report that fails never stops the next rows */ } })
    return next
  }

  // One entry for one room that is no member's row (the refused recipients of an Owner send).
  entry(roomId, entry) {
    const next = this.queue.then(async () => {
      await this.registry.refresh()
      await this.registry.appendEntries(roomId, [entry])
      this.notify({ all: false, topics: ['timeline'], botIds: [], roomIds: [roomId] })
    })
    this.queue = next.catch(error => { try { this.report(error) } catch { /* a report that fails never stops the next rows */ } })
    return this.queue
  }

  async #write(botId, rows) {
    if (!rows.length) return
    await this.registry.refresh()
    const bot = { id: botId, name: this.bots.get(botId)?.name ?? botId }, changed = []
    for (const room of this.registry.values()) {
      if (!room.memberIds.includes(botId)) continue
      await this.registry.appendEntries(room.id, rows.map(item => roomEntry(bot, item)))
      changed.push(room.id)
    }
    if (changed.length) this.notify({ all: false, topics: ['timeline'], botIds: [], roomIds: changed })
  }

  // The body saves the Owner's direct messages and the delivery status of the turns it runs itself (durable receipts), so the saved
  // record's rows go to the rooms here, as the conversation child does for its own writes. rowsOf: the receipts' ConversationStore.rowsOf.
  records(record, rowsOf) {
    this.recordFanIn ??= new RoomFanIn({ rooms: this.registry, bots: this.bots, rowsOf })
    return this.recordFanIn.record(record, ({ type: _type, ...change }) => this.notify(change))
  }

  // Owner cards (secret requests, questions) of a Bot: a change names the Bot; only the cards whose drawn row changed are written.
  watchCards(source) {
    return source.watch(change => {
      for (const botId of change?.botIds ?? []) {
        const rows = source.timelineView({ botId }).snapshot().filter(item => {
          const key = `${botId}\0${item.id}`, value = JSON.stringify(item)
          if (this.sent.get(key) === value) return false
          this.sent.set(key, value); return true
        })
        this.rows(botId, rows).catch(() => {})
      }
    })
  }
}
