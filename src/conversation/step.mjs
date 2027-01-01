import { createRunner } from '../diagrams/runner.mjs'

const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }

// The state after one event, as the machine file says. The caller keeps the state; no runner outlives the call.
export function step(machine, from, type) {
  const runner = createRunner(machine, { clock: NO_TIMERS, saved: { id: machine.id, version: machine.version, value: from, timers: [] } })
  runner.send({ type })
  return runner.value
}
