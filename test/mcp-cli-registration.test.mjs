import assert from 'node:assert/strict'
import test from 'node:test'
import { createCliRegistration } from '../src/mcp-inventory.mjs'
import { createUsageParentEffects } from '../src/usage-parent-effects.mjs'

function setup(states, { resync } = {}) {
  let listener = null
  const passes = []
  const stopped = { value: false }
  const registration = createCliRegistration({
    harnessCli: {
      installed: () => Object.fromEntries(Object.entries(states).map(([harness, state]) => [harness, { harness, state }])),
      watch: next => { listener = next; return () => { listener = null } },
    },
    resync: resync ?? (async () => { passes.push(1) }),
    stopped: () => stopped.value,
  })
  return { registration, passes, stopped, emit: (harness, state) => listener?.({ harness, state }), listening: () => listener !== null }
}

test('the install button runs one pass before it returns, and the watched echo adds none', async () => {
  const s = setup({ claude: 'not_installed' })
  s.emit('claude', 'installing')
  await s.registration.installed('claude')
  assert.equal(s.passes.length, 1)
  s.emit('claude', 'installed')
  await s.registration.installed('claude') // an update of an installed CLI
  assert.equal(s.passes.length, 1)
})

test('a CLI installed by hand, removed and installed again runs a pass each time; checking and first reports do not', () => {
  const s = setup({ claude: 'installed', codex: 'checking' })
  s.emit('codex', 'installed'); s.emit('claude', 'installed')
  assert.equal(s.passes.length, 0)
  s.emit('claude', 'checking'); s.emit('claude', 'not_installed'); s.emit('claude', 'checking'); s.emit('claude', 'installed')
  assert.equal(s.passes.length, 1)
  s.stopped.value = true
  s.emit('claude', 'not_installed'); s.emit('claude', 'installed')
  assert.equal(s.passes.length, 1)
  s.registration.close()
  assert.equal(s.listening(), false)
})

test('cli.install answers only after the pass, and a failed pass does not fail the install', async () => {
  const order = []
  let release
  const s = setup({ claude: 'not_installed' }, { resync: () => new Promise((resolve, reject) => { release = () => { order.push('registered'); reject(new Error('x')) } }) })
  const effects = createUsageParentEffects({
    getServices: () => ({ cliRegistration: s.registration }),
    getFeatures: () => ({}),
    seatRuntime: null,
    cli: { install: async () => ({ version: '1.0.0' }) },
  })
  const done = effects('cli.install', { harness: 'claude' }, {}).then(result => { order.push('answered'); return result })
  while (!release) await new Promise(resolve => setImmediate(resolve))
  release()
  assert.deepEqual(await done, { version: '1.0.0' })
  assert.deepEqual(order, ['registered', 'answered'])
})
