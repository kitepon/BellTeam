import { createRunner } from '../diagrams/runner.mjs'

const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }

// These machines have no guard, action or timer, so (state, event) decides the next state: each pair is asked of the runner once.
// A runner costs about 1 ms to build, too much for every call of the channel.
const known = new WeakMap()

// The state after one event, as the machine file says. The caller keeps the state.
export function step(machine, from, type) {
  let table = known.get(machine)
  if (!table) known.set(machine, table = new Map())
  const key = JSON.stringify([from, type])
  if (!table.has(key)) {
    const runner = createRunner(machine, { clock: NO_TIMERS, saved: { id: machine.id, version: machine.version, value: from, timers: [] } })
    runner.send({ type })
    table.set(key, runner.value)
  }
  return table.get(key)
}

// A state held by one owner, with the shape of a runner (value, send).
const initials = new WeakMap()
export function follow(machine) {
  if (!initials.has(machine)) initials.set(machine, createRunner(machine, { clock: NO_TIMERS }).value)
  let value = initials.get(machine)
  return { send: ({ type }) => { value = step(machine, value, type) }, get value() { return value } }
}
