// docs/architecture/modules/runtime/data-retention.md "transcripts". The server side of the `transcripts` data owner: it asks Aiterm
// which conversations seats hold; transcripts-seat.mjs reads and removes the records, as the seat user.
import { fileURLToPath } from 'node:url'
import { runtimeHome } from '../runtime-home.mjs'
import { createSeatProcessRunner } from '../seat-process.mjs'
import { seatAccess, tarStream } from './work-folders.mjs'

const WORKER = fileURLToPath(new URL('./transcripts-seat.mjs', import.meta.url))
const failure = code => Object.assign(new Error(code), { code })
// The records are under the shared HOME, so the seat user's command runs there, not in one Bot's project.
export const transcriptSeat = {
  call: async (home, request) => JSON.parse((await createSeatProcessRunner(home, { environment: 'base' })(process.execPath, [WORKER], { input: JSON.stringify(request) })).stdout),
  spawn: seatAccess.spawn,
}

export function createTranscriptsRetention({ root, aiterm, home = runtimeHome(), seat = transcriptSeat }) {
  const listed = new Map()
  // Conversations of running, hibernated and vanished seats. A record Aiterm cannot read may hold any of them: nothing is removed then.
  async function held() {
    const list = (await aiterm.call('pty_list', { include: ['vanished'] })).structuredContent
    if (!Array.isArray(list?.sessions) || !Array.isArray(list.unreadable_sessions) || list.unreadable_sessions.length) throw failure('RETENTION_SEATS_UNREADABLE')
    return { held: list.sessions.flatMap(row => row.vendor_session_id ? [row.vendor_session_id] : []),
      // A Grok seat without a reported id may hold any Grok session: none is listed then.
      holdAllGrok: list.sessions.some(row => row.harness?.startsWith('grok') && !row.vendor_session_id) }
  }
  return {
    kind: 'transcripts',
    // Claude deletes its own sessions after 30 days unless told otherwise.
    async prepare({ mode, days }) {
      await seat.call(home, { op: 'claudeCleanup', home, keep: mode === 'move' || days.transcripts === 'never' || days.transcripts > 30 })
      // Removes no record, so it also runs while the period is "never".
      await seat.call(home, { op: 'compactCodex', home })
    },
    async list({ before, mode, failed = () => {} }) {
      listed.clear()
      const { items, failed: unlisted = [] } = await seat.call(home, { op: 'list', home, root, before: before.getTime(), ...await held(), mode })
      for (const { item, error } of unlisted) failed(item, error)
      return items.map(item => {
        const id = `${item.harness}#${item.id}`
        listed.set(id, { ...item, before: before.getTime() })
        return { item_id: id }
      })
    },
    async export(itemId) {
      const item = listed.get(itemId)
      const { proof, files } = await seat.call(home, { op: 'describe', home, item })
      return { name: `${item.id}.tar.zst`, stream: tarStream(seat, home, home, files), proof }
    },
    async remove(itemId, { proof }) {
      const { outcome, thread, reason } = await seat.call(home, { op: 'remove', home, item: listed.get(itemId), proof })
      if (outcome !== 'failed') return outcome
      const harness = listed.get(itemId).harness.toUpperCase()
      console.error(JSON.stringify({ component: 'retention', event: `${harness}_DELETE_FAILED`, item: itemId, thread, reason }))
      throw failure(`RETENTION_${harness}_DELETE_FAILED`)
    },
  }
}
