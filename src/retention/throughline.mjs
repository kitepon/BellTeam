// docs/architecture/modules/runtime/data-retention.md "throughline". The records are Throughline's: BellTeam only calls its CLI,
// as the seat user with the server's own binary, and never opens or writes a Throughline file.
// `storage prune` is in Throughline 0.32.0 and later; an older one fails the item and deletes nothing.
import { createThroughlineRunner } from '../throughline-runner.mjs'

// The first VACUUM of a large database takes long. The bound keeps one hung call from stopping every later daily run.
const TIMEOUT_MS = 2 * 3_600_000

export function createThroughlineRetention({ root, run = createThroughlineRunner({ root, seatCommands: true }) }) {
  const closing = new AbortController()
  return {
    kind: 'throughline', noCopy: true,
    list: async () => [{ item_id: 'shared' }],
    async remove(_itemId, { days }) {
      // acceptNonzero: a refusal is a JSON reply with exit 1, and its reason belongs in the log.
      const { code, stdout, stderr } = await run(['storage', 'prune', '--days', String(days), '--json'],
        { acceptNonzero: true, signal: AbortSignal.any([closing.signal, AbortSignal.timeout(TIMEOUT_MS)]) })
      let reply = null
      try { reply = JSON.parse(stdout) } catch { /* judged below */ }
      if (code === 0 && reply?.schema === 'throughline.storage_prune.v1') return 'removed'
      console.error(JSON.stringify({ component: 'retention', event: 'THROUGHLINE_PRUNE_FAILED', code, reason: reply?.error_code,
        detail: String(reply?.message || stderr).slice(0, 500) }))
      throw Object.assign(new Error('RETENTION_THROUGHLINE_PRUNE_FAILED'), { code: 'RETENTION_THROUGHLINE_PRUNE_FAILED' })
    },
    // A Body stop sends the running prune SIGTERM; Throughline stops cleanly and the next run goes on.
    close: () => closing.abort(),
  }
}
