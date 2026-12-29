// docs/architecture/modules/auth-mediation/README.md "Retention archive port". The `audit` data owner: only the module reads or marks its
// files. Copying is all it does; the module's own 90-day expiry removes them.
import { Readable } from 'node:stream'

export function createAuditRetention({ port }) {
  return {
    kind: 'audit', moveOnly: true,
    // The port decides which files are due; there is no policy period (`before` is not a date here).
    list: async () => (await port.list()).items,
    async export(itemId) {
      const first = await port.read({ item_id: itemId, offset: 0 })
      async function* chunks() {
        for (let part = first, offset = 0; ; part = await port.read({ item_id: itemId, offset, name: first.name })) {
          const data = Buffer.from(part.data, 'base64')
          offset += data.length
          yield data
          if (part.eof) return
        }
      }
      return { name: first.name, stream: Readable.from(chunks(), { objectMode: false }), proof: { name: first.name, bytes: first.bytes } }
    },
    // "archived" is not counted as moved: the source stays.
    remove: async (itemId, { proof }) => (await port.archived({ item_id: itemId, ...proof })).outcome,
  }
}
