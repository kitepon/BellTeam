// fork-inquiry.md "Owed notice": one machine per inquiry whose notice this process holds or still owes.
import { createRunner } from './diagrams/runner.mjs'
import notice from './fork-notice.machine.json' with { type: 'json' }

export class ForkNotices {
  #entries = new Map() // deliveryId -> { runner, data }; data is the owed notice or the unsaved refusal

  #add(deliveryId, value, data) {
    const saved = value && { id: notice.id, version: notice.version, value, timers: [] }
    this.#entries.set(deliveryId, { runner: createRunner(notice, { saved }), data })
  }

  hold(deliveryId) { this.#add(deliveryId) }

  send(deliveryId, type, data) {
    const entry = this.#entries.get(deliveryId)
    if (!entry) return
    entry.runner.send({ type })
    if (data) entry.data = data
    if (entry.runner.value === 'done') this.#entries.delete(deliveryId)
  }

  // The first scan's find, for a notice that is not live.
  found(found) {
    if (!this.#entries.has(found.deliveryId)) this.#add(found.deliveryId, 'owed', found)
    else this.send(found.deliveryId, 'FOUND', found)
  }

  isLive(deliveryId) {
    const value = this.#entries.get(deliveryId)?.runner.value
    return Boolean(value && notice.states[value].tags.includes('live'))
  }

  // A snapshot of the entries in one state, so a sweep iterates its own list.
  in(value) { return [...this.#entries].filter(([, entry]) => entry.runner.value === value).map(([deliveryId, entry]) => [deliveryId, entry.data]) }

  // False when an overlapping sweep claimed it first.
  claim(deliveryId, value) {
    if (this.#entries.get(deliveryId)?.runner.value !== value) return false
    this.send(deliveryId, 'SWEEP')
    return true
  }
}
