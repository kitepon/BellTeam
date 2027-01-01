import { createRunner } from '../diagrams/runner.mjs'
import machine from './host-trust.machine.json' with { type: 'json' }

// host-trust.machine.json. The state is derived from the record and no runner outlives an operation: the event's action
// builds the write, and the caller's registry write is the commit.
export function trustWrite(record, event) {
  const patch = {}
  createRunner(machine, {
    saved: { id: machine.id, version: machine.version, value: record.hostTrust ? 'trusted' : 'untrusted', timers: [] },
    actions: { bind: () => { patch.hostTrust = event.hostTrust }, forget: () => { patch.hostTrust = null } }
  }).send(event)
  return patch
}
