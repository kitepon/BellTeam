// docs/architecture/modules/runtime/data-retention.md "projects". The server side of the `projects` data owner: it never touches a
// Bot's files itself (projects-seat.mjs does, as the seat user). Deleted without a copy in both modes: tools rebuild them.
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createSeatProcessRunner } from '../seat-process.mjs'

const WORKER = fileURLToPath(new URL('./projects-seat.mjs', import.meta.url))
const seatWorker = { call: async (project, request) => JSON.parse((await createSeatProcessRunner(project, { environment: 'base' })(process.execPath, [WORKER], { input: JSON.stringify(request) })).stdout) }

// `bots()` answers the local Bots [{ id, project }].
export function createProjectsRetention({ bots, seat = seatWorker }) {
  const listed = new Map()
  return {
    kind: 'projects', noCopy: true,
    async list({ before }) {
      listed.clear()
      const all = await bots()
      if (!all.length) return []
      const { items } = await seat.call(all[0].project, { op: 'list', bots: all, before: before.getTime() })
      return items.map(({ botId, path }) => {
        const id = `${botId}#${createHash('sha256').update(path).digest('hex').slice(0, 16)}`
        listed.set(id, { bot: all.find(bot => bot.id === botId), path, before: before.getTime() })
        return { item_id: id }
      })
    },
    async remove(itemId) {
      const item = listed.get(itemId)
      return (await seat.call(item.bot.project, { op: 'remove', ...item })).outcome
    },
  }
}
