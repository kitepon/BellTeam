import { createRunner } from './diagrams/runner.mjs'
import machine from './conversation-receipt.machine.json' with { type: 'json' }

// The delivery value after an event, as conversation-receipt.machine.json says. The status rows of the direct log are the store,
// so no runner outlives the call. `from` does not matter for a report of the execution side (accepted from every state).
// A report of the execution side: the reported value from every state; a value that is no report stays as it came.
export const receiptReport = status => receiptNext({ type: status.toUpperCase() }, status)

export function receiptNext(event, from = 'queued') {
  const runner = createRunner(machine, {
    saved: { id: machine.id, version: machine.version, value: from, timers: [] },
    guards: { is: (sent, { value }) => sent.value === value }
  })
  runner.send(event)
  return runner.value
}
