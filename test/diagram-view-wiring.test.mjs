import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import { createDiagramViewFacade, createDiagramViewEffects } from '../src/diagram-view-facade.mjs'

// Parent wiring only: the child and the HTTP handler are diagram-view's.
const tick = () => new Promise(resolve => setImmediate(resolve))
const snapshot = { schema: 'bellteam.lattice-chart.v1', projectId: 'alpha', epoch: 'e', version: 1 }

function lattice(respond = () => undefined) {
  let repo = { url: 'u' }
  const calls = [], completions = []
  const controller = { request: (method, params) => {
    calls.push(method)
    if (method === 'repoBinding.get') return Promise.resolve({ projectId: params.projectId, repo })
    if (method === 'repoBinding.delete') repo = null
    const answer = Promise.resolve(respond(method) ?? (method === 'chart' ? snapshot : { snapshots: [] }))
    if (method === 'run') answer.completion = new Promise(resolve => completions.push(resolve))
    return answer
  } }
  return { facade: createLatticeFacade({ controller, nudgeMs: null, offerDiagrams: true }), calls, completions }
}

test('onChange fires at the write\'s real completion, and an unsubscribed listener stays silent', async t => {
  const f = lattice()
  t.after(() => f.facade.close())
  let seen = 0
  const stop = f.facade.diagrams.onChange('alpha', () => seen++)
  await f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'] })
  assert.equal(seen, 0)
  f.completions.shift()(); await tick(); await tick()
  assert.equal(seen, 1)
  stop()
  await f.facade.repoBinding.delete('alpha'); await tick()
  assert.equal(seen, 1)
})

test('a bound chart offers diagrams, and unbinding pushes the chart without the key at the same version', async t => {
  const f = lattice()
  t.after(() => f.facade.close())
  const pushed = []
  t.after(f.facade.subscribe('alpha', value => pushed.push(value)))
  assert.equal((await f.facade.chart('alpha')).diagrams, true)
  await f.facade.repoBinding.delete('alpha'); await tick(); await tick()
  assert.deepEqual(pushed.at(-1), snapshot)
})

test('the diagram facade runs snapshot and refresh on one chain and maps an older lattice child to unavailable', async () => {
  const order = []
  let release
  const controller = { request: async method => { order.push(method); if (method === 'snapshot') await new Promise(resolve => { release = resolve }) } }
  const old = async () => { throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID' }) }
  const port = { diagrams: { build: old, feed: async params => params } }
  const facade = createDiagramViewFacade({ controller, lattice: () => port })
  const first = facade.snapshot({}), second = facade.refresh({})
  await tick()
  assert.deepEqual(order, ['snapshot'])
  release(); await Promise.all([first, second])
  assert.deepEqual(order, ['snapshot', 'refresh'])
  await assert.rejects(facade.build('alpha'), { code: 'DIAGRAM_VIEW_UNAVAILABLE' })
  const effect = createDiagramViewEffects({ lattice: () => port })
  assert.deepEqual(await effect('diagrams.feed', { projectId: 'alpha' }), { projectId: 'alpha' })
  await assert.rejects(effect('run', {}), { code: 'DIAGRAM_VIEW_UNAVAILABLE' })
})
