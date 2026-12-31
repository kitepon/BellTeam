// Runs a *.machine.json. XState decides the next state; this runner owns the timers, so a restart continues them.
// Contract: docs/architecture/modules/diagrams/README.md, "Public contract". The same traces (diagrams/traces) must pass in every language.
import { createMachine, initialTransition, transition } from 'xstate'
import { inspectDefinition } from './definition.mjs'

const REAL_CLOCK = { now: Date.now, setTimer: (run, ms) => setTimeout(run, ms), clearTimer: handle => clearTimeout(handle) }
const LONGEST = 2 ** 31 - 1 // setTimeout fires at once above this
const eventOf = (state, delay) => `xstate.after.${delay}.${state}`

export function createRunner(definition, { guards = {}, actions = {}, clock = REAL_CLOCK, saved = null, migrate, onChange = () => {}, onSaveRejected = () => {} } = {}) {
  const found = inspectDefinition(definition)
  const problems = [...found.problems.map(({ at, text }) => `${at}: ${text}`),
    ...found.guards.filter(name => typeof guards[name] !== 'function').map(name => `guard "${name}" has no function`),
    ...found.actions.filter(name => typeof actions[name] !== 'function').map(name => `action "${name}" has no function`)]
  if (problems.length) throw new Error(`State machine ${definition?.id}: ${problems.join('; ')}`)

  let current, state, busy = false, stopped = false
  const machine = createMachine(definition, { guards: Object.fromEntries(found.guards.map(name => [name, (_, params) => guards[name](current, params)])) })
  const timers = new Map(), queue = []

  function arm(node, delay, dueAt) {
    const id = eventOf(node, delay)
    disarm(id)
    const timer = { state: node, delay, dueAt }
    const fire = () => { timers.delete(id); send({ type: 'after', state: node, delay }, id) }
    const wait = () => {
      const left = Math.max(0, dueAt - clock.now())
      timer.handle = left > LONGEST ? clock.setTimer(wait, LONGEST) : clock.setTimer(fire, left)
    }
    timers.set(id, timer); wait()
  }
  function disarm(id) { if (timers.has(id)) { clock.clearTimer(timers.get(id).handle); timers.delete(id) } }

  // Every effect runs and the state is saved before an error of an action is thrown: a failing action must not lose a timer.
  function apply([next, effects], errors) {
    state = next
    for (const { type, params } of effects) {
      if (type === 'xstate.raise') arm(params.id.slice(eventOf('', params.delay).length), params.delay, clock.now() + params.delay)
      else if (type === 'xstate.cancel') disarm(params.sendId)
      else try { actions[type](current, params) } catch (error) { errors.push(error) }
    }
    onChange(save())
  }
  function send(event, type = event.type) {
    if (stopped) return
    queue.push([event, type])
    if (!busy) drain([])
  }
  // One event at a time: an event sent by an action waits until the step it came from is complete.
  function drain(errors) {
    busy = true
    try {
      while (queue.length && !stopped) { const [event, type] = queue.shift(); current = event; apply(transition(machine, state, { ...event, type }), errors) }
    } finally { busy = false; queue.length = 0 }
    if (errors.length) throw errors[0]
  }
  const save = () => ({ id: definition.id, version: definition.version, value: state.value, timers: [...timers.values()].map(({ state, delay, dueAt }) => ({ state, delay, dueAt })) })
  // _nodes is not public in XState; the version is pinned and the traces cover it.
  const delaysOf = snapshot => snapshot._nodes.flatMap(node => node.after.map(({ delay }) => ({ state: node.id, delay: Number(delay) })))

  function restore() {
    if (saved.id !== definition.id) throw new Error(`saved for machine "${saved.id}"`)
    const migrated = saved.version !== definition.version
    if (migrated && !migrate) throw new Error(`saved by version "${saved.version}", and there is no migrate`)
    const use = migrated ? migrate(saved) : saved
    const next = machine.resolveState({ value: use.value, context: {} })
    const known = delaysOf(next), same = (a, b) => a.state === b.state && a.delay === b.delay
    if (use.timers.some(timer => !Number.isFinite(timer.dueAt) || !known.some(one => same(one, timer)))) throw new Error('a saved timer does not exist in its state')
    // A new version may have given the state a timer the old one did not have; without it the state could last for ever.
    const added = migrated ? known.filter(one => !use.timers.some(timer => same(one, timer))).map(one => ({ ...one, dueAt: clock.now() + one.delay })) : []
    state = next
    for (const timer of [...use.timers, ...added].sort((a, b) => a.dueAt - b.dueAt)) arm(timer.state, timer.delay, timer.dueAt)
  }
  function start() {
    const errors = []
    current = { type: 'start' }; busy = true
    apply(initialTransition(machine), errors)
    drain(errors)
  }

  if (saved === null || saved === undefined) start()
  else try { restore() } catch (error) { start(); onSaveRejected(saved, error.message) }
  return { send: event => send(event), save, stop: () => { stopped = true; for (const id of [...timers.keys()]) disarm(id) }, get value() { return state.value } }
}
