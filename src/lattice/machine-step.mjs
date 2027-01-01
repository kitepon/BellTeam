// One event of a state the caller keeps in its own store (*.machine.json): the store says where it stands, elapsed time is the state's `after`.
import { createRunner } from '../diagrams/runner.mjs'

const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }
export function step(definition, value, type) {
  const runner = createRunner(definition, { clock: NO_TIMERS, saved: { id: definition.id, version: definition.version, value, timers: [] } })
  runner.send({ type })
  return runner.value
}
// The delay a state's `after` waits, in milliseconds.
export const delayOf = (definition, state) => Number(Object.keys(definition.states[state].after)[0])
export const tagged = (definition, state, tag) => Boolean(definition.states[state].tags?.includes(tag))
