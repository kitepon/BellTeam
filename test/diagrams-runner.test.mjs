import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRunner } from '../src/diagrams/runner.mjs'
import { inspectDefinition } from '../src/diagrams/definition.mjs'

const traces = JSON.parse(readFileSync(new URL('../diagrams/traces/traces.json', import.meta.url), 'utf8'))

// A clock the test moves by hand; timers that are due fire in order of time, then of setting.
function fakeClock() {
  let now = 0, waiting = [], count = 0
  return {
    now: () => now,
    setTimer: (run, ms) => { const timer = { run, at: now + ms, count: count++ }; waiting.push(timer); return timer },
    clearTimer: timer => { waiting = waiting.filter(item => item !== timer) },
    jump: ms => { waiting = []; now += ms }, // the process was down
    advance: ms => {
      const end = now + ms
      for (;;) {
        const due = waiting.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at || a.count - b.count)[0]
        if (!due) break
        waiting = waiting.filter(timer => timer !== due); now = Math.max(now, due.at); due.run()
      }
      now = end
    },
  }
}

for (const trace of traces) for (const key of ['steps', 'steps2']) if (trace[key]) test(`trace: ${trace.name} (${key})`, () => {
  const clock = fakeClock(), log = []
  const guards = { is: (event, params) => event.by === params.by, good: event => event.good === true }
  const actions = Object.fromEntries(inspectDefinition(trace.def).actions.map(name => [name, (event, params) => log.push(`${name}:${event.by}${params?.n ? `:${params.n}` : ''}`)]))
  let runner = createRunner(trace.def, { guards, actions, clock })
  trace[key].forEach((step, index) => {
    if (step.send) runner.send(step.send)
    if (step.advance !== undefined) clock.advance(step.advance)
    if (step.restart !== undefined) {
      const saved = JSON.parse(JSON.stringify(runner.save()))
      runner.stop(); clock.jump(step.restart)
      runner = createRunner(trace.def, { guards, actions, clock, saved, onSaveRejected: (_, reason) => assert.fail(reason) })
    }
    assert.deepEqual(runner.value, step.value, `step ${index} value`)
    if (step.actions) assert.deepEqual(log, step.actions, `step ${index} actions`)
    if (step.timers !== undefined) assert.equal(runner.save().timers.length, step.timers, `step ${index} timers`)
    log.length = 0
  })
})

const job = (version = '1', delay = 100) => ({ id: 'job', version, initial: 'idle', states: {
  idle: { on: { START: { target: 'running' } } },
  running: { entry: [{ type: 'launch' }], after: { [delay]: { target: 'failed' } }, on: { DONE: { target: 'idle' } } },
  failed: { type: 'final' },
} })

test('a definition outside the subset, or a name without a function, is refused at start', () => {
  assert.throws(() => createRunner(job()), /action "launch" has no function/u)
  const wrong = job(); wrong.states.idle.invoke = { src: 'x' }; wrong.states.failed.entry = [{ type: 'xstate.raise' }]; delete wrong.version
  assert.throws(() => createRunner(wrong, { actions: { launch() {} } }), error => /"invoke" is not allowed/u.test(error.message) && /built-in "xstate.raise"/u.test(error.message) && /"version" is missing/u.test(error.message))
})

test('a save that does not fit starts at the initial state and is handed back', () => {
  const clock = fakeClock(), actions = { launch() {} }
  const first = createRunner(job(), { actions, clock }); first.send({ type: 'START' })
  const good = first.save()
  assert.deepEqual(good, { id: 'job', version: '1', value: 'running', timers: [{ state: 'job.running', delay: 100, dueAt: 100 }] })
  for (const saved of [{ ...good, id: 'other' }, { ...good, version: '0' }, { ...good, value: 'gone' }, { ...good, timers: [{ state: 'job.running', delay: 7, dueAt: 1 }] }, 'garbage']) {
    const rejected = []
    const runner = createRunner(job(), { actions, clock, saved, onSaveRejected: (save, reason) => rejected.push([save, reason]) })
    assert.equal(runner.value, 'idle'); assert.equal(rejected[0][0], saved); assert.ok(rejected[0][1])
  }
})

test('migrate carries an old save over, and a timer that is new in this version is armed', () => {
  const clock = fakeClock(), actions = { launch() {} }
  const saved = { id: 'job', version: '1', value: 'running', timers: [] }
  const runner = createRunner(job('2', 50), { actions, clock, saved, migrate: old => ({ value: old.value, timers: [] }) })
  assert.equal(runner.value, 'running')
  clock.advance(50)
  assert.equal(runner.value, 'failed')
})

test('events sent by actions keep their order; a failing action loses neither the state nor the timer', () => {
  const clock = fakeClock(), saves = []
  let runner
  const definition = { id: 'm', version: '1', initial: 'a', states: {
    a: { on: { GO: { target: 'b', actions: [{ type: 'twice' }] } } },
    b: { on: { ONE: { target: 'c' } } },
    c: { on: { TWO: { target: 'd' } } },
    d: { entry: [{ type: 'fail' }], after: { 10: { target: 'a' } } },
  } }
  runner = createRunner(definition, { clock, onChange: save => saves.push(save.value), actions: { twice: () => { runner.send({ type: 'ONE' }); runner.send({ type: 'TWO' }) }, fail: () => { throw new Error('boom') } } })
  assert.throws(() => runner.send({ type: 'GO' }), /boom/u)
  assert.equal(runner.value, 'd'); assert.deepEqual(saves, ['a', 'b', 'c', 'd'])
  clock.advance(10)
  assert.equal(runner.value, 'a')
})

test('a delay above the limit of setTimeout does not fire at once', () => {
  const clock = fakeClock(), month = 30 * 86_400_000
  const runner = createRunner(job('1', month), { actions: { launch() {} }, clock })
  runner.send({ type: 'START' })
  clock.advance(month - 1); assert.equal(runner.value, 'running')
  clock.advance(1); assert.equal(runner.value, 'failed')
})
