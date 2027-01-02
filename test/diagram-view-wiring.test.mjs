import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import { createDiagramViewFacade, createDiagramViewEffects } from '../src/diagram-view-facade.mjs'

// Parent wiring only: the child and the HTTP handler are diagram-view's.
const tick = () => new Promise(resolve => setImmediate(resolve))
const snapshot = { schema: 'bellteam.lattice-chart.v1', projectId: 'alpha', epoch: 'e', version: 1 }

function lattice(respond = () => undefined) {
  let repo = { url: 'u' }
  const calls = [], completions = [], timers = []
  const controller = { request: (method, params) => {
    calls.push(method)
    if (method === 'repoBinding.get') return Promise.resolve({ projectId: params.projectId, repo })
    if (method === 'repoBinding.delete') repo = null
    const answer = Promise.resolve(respond(method, params) ?? (method === 'chart' ? snapshot : { snapshots: [] }))
    if (method === 'run') answer.completion = new Promise(resolve => completions.push(resolve))
    return answer
  } }
  const facade = createLatticeFacade({
    controller,
    nudgeMs: null,
    offerDiagrams: true,
    setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer },
    clearTimer: timer => { if (timer) timer.cleared = true },
  })
  const fireRefresh = async () => { for (const timer of timers.splice(0)) if (!timer.cleared) timer.run(); await tick(); await tick() }
  return { facade, calls, completions, fireRefresh }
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

test('refresh version bumps and retention.remove notify onChange once, while own writes and tasks.note do not double-fire or fire on notes', async t => {
  let version = 1, pushed = 0
  const current = () => ({ schema: 'bellteam.lattice-chart.v1', projectId: 'alpha', epoch: 'e', version })
  const f = lattice(method => {
    if (method === 'chart') return current()
    if (method === 'refresh') {
      if (version === pushed) return { snapshots: [], nextRefreshMs: 2000 }
      pushed = version
      return { snapshots: [current()], nextRefreshMs: 2000 }
    }
    if (method === 'tasks.note') { version++; return { ok: true } }
    if (method === 'retention.remove') { version++; return { outcome: 'removed' } }
    if (method === 'run') { version++; return { exitCode: 0, result: {}, stdout: null, stderr: '' } }
  })
  t.after(() => f.facade.close())
  let seen = 0
  t.after(f.facade.diagrams.onChange('alpha', () => seen++))
  t.after(f.facade.subscribe('alpha', () => {}))
  await tick(); await tick()
  assert.equal(seen, 0, 'initial subscribe seed must not fire onChange')

  await f.fireRefresh()
  assert.equal(seen, 0, 'idle refresh must not fire onChange')

  version = 2
  await f.fireRefresh()
  assert.equal(seen, 1, 'unannounced version bump discovered by refresh fires onChange once')

  const runPromise = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'done'] })
  await runPromise
  f.completions.shift()()
  await tick(); await tick()
  await f.fireRefresh()
  assert.equal(seen, 2, 'own write fires onChange once without refresh duplication')

  await f.facade.tasksNote({ botId: 'bot-a', taskKey: 'alpha/p/t1', text: 'note' })
  await tick(); await tick()
  assert.equal(seen, 2, 'tasks.note must not fire diagram onChange')

  await f.facade.retention.remove({ item_id: 'alpha#old-plan', before: '2027-01-01', in_git: false })
  await tick(); await tick()
  assert.equal(seen, 3, 'retention.remove notifies onChange once')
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
