import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createDiagramViewCore } from '../src/diagram-view/core.mjs'
import { labelBox } from '../src/diagram-view/layout.mjs'
import { createDiagramViewApi, difference } from '../src/diagram-view/http-api.mjs'
import { indexModel, marksOf, targetsOf } from '../src/diagram-view/marks.mjs'
import { validateDiagramViewRequest, validateDiagramViewResult } from '../src/diagram-view-protocol.mjs'

const node = (id, kind, parent = null) => ({ id, parent, title: id, kind })
const edge = (from, to, label = 'calls') => ({ from, to, label, answer: false })
const view = (kind, module, nodes, edges, file = 'house.c4') => ({ kind, module, title: kind, file, nodes, edges })
const machine = 'src/a/x.machine.json'
function sample(parts = ['a.one', 'a.two']) {
  return { schema: 'diagrams.snapshot.v1', commit: 'c1',
    model: { modules: [{ id: 'a', title: 'A', source: ['src/a/'], parts: parts.map(id => ({ id, source: [`src/a/${id.slice(2)}.mjs`] })).concat({ id: 'a.state', source: [machine] }) }, { id: 'b', title: 'B', source: ['src/b/'], parts: [] }] },
    modules: [{ id: 'a', functionView: 'a_function' }, { id: 'b', functionView: 'b_function' }],
    views: {
      index: view('index', '', [node('a', 'module'), node('b', 'module')], [edge('a', 'b')]),
      a_function: view('module', 'a', [node('a', 'module'), ...parts.map(id => node(id, 'part', 'a')), node('b', 'module')], parts.map(id => edge(id, 'b'))),
      b_function: view('module', 'b', [node('b', 'module')], []),
      open: view('flow', 'a', [node('a.one', 'part'), node('b', 'module')], [edge('a.one', 'b', 'ask'), { ...edge('b', 'a.one', 'answer'), answer: true }]),
      turn: view('machine', 'a', [{ ...node('turn.idle', 'state'), initial: true }, node('turn.busy', 'final')], [edge('turn.idle', 'turn.busy', 'go'), edge(null, 'turn.idle', 'reset')], machine),
    } }
}
const task = (taskId, state, owns, extra = {}) => ({ plan: 'p', taskId, state, lane: 'bot-x', producer: 'bot-x', title: taskId, files: owns ? { owns, reads: [], ...extra } : null, diagrams: null })

async function setup(t) {
  const dir = await mkdtemp(`${tmpdir()}/diagram-view-`)
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = `${dir}/snapshot.json`
  let tick = 0
  const place = async snapshot => { await writeFile(path, JSON.stringify(snapshot)); await utimes(path, ++tick, tick) }
  await place(sample())
  const feed = { schema: 'bellteam.lattice-diagram-feed.v1', projectId: 'alpha', repository: 'o/r', snapshot: { commit: 'c1', path }, tasks: [], degraded: [] }
  const core = createDiagramViewCore({ stateDir: `${dir}/state`, epoch: 'e', log: () => {} })
  const effect = async () => structuredClone(feed)
  const render = async (diagram = null, extra = {}) => {
    const params = { projectId: 'alpha', views: [{ diagram, task: extra.task ?? null }], build: extra.build ?? null }
    validateDiagramViewRequest('snapshot', params, { generation: 'g' })
    const result = await core.render(params, extra.effect ?? effect)
    validateDiagramViewResult('snapshot', result)
    return result.views[0]
  }
  return { dir, path, place, feed, core, effect, render }
}
const box = (diagram, id) => diagram.nodes.find(one => one.id === id)

test('marks: state of the task, roll-up, recorded diagrams, and removed only when all source is deleted', () => {
  const model = indexModel(sample())
  const tasks = [task('w', 'in-progress', ['src/a/one.mjs#f']), task('n', 'ready', ['src/a/other.mjs']), task('d', 'done', [machine]),
    { ...task('r', 'pending', null), diagrams: [{ repository: 'o/r', path: 'docs/architecture/modules/b/module.c4' }] },
    task('x', 'pending', [], { deletes: ['src/a/two.mjs'] })]
  const marked = marksOf(model, tasks, new Map(tasks.map(one => [one, targetsOf(model, 'o/r', one)])))
  assert.equal(marked.get('a.one').working, true)
  assert.equal(marked.get('a').working, true)
  assert.deepEqual([...marked.get('a').marks].sort(), ['changed', 'planned', 'removed'])
  assert.deepEqual([...marked.get('a.two').marks].sort(), ['planned', 'removed'])
  assert.deepEqual([...marked.get('turn').marks], ['changed'])
  assert.deepEqual([...marked.get('b').marks], ['planned'])
  assert.equal(targetsOf(model, 'other/repo', tasks[3]).modules.size, 0)
})

test('one diagram: parts with their tasks and related diagrams, flows and machines', async t => {
  const f = await setup(t)
  f.feed.tasks = [task('w', 'in-progress', ['src/a/one.mjs']), task('m', 'pending', ['src/a/other.mjs'])]
  const top = (await f.render()).diagram
  assert.deepEqual([top.id, box(top, 'a').opens, box(top, 'a').working, box(top, 'b').working], ['index', 'a', true, false])
  const module = (await f.render('a')).diagram
  const part = box(module, 'a.one')
  assert.deepEqual([box(module, 'a').kind, part.parent, part.working, part.tasks.map(one => one.id)], ['group', 'a', true, ['p/w']])
  assert.deepEqual(part.related.map(one => [one.id, one.working]), [['open', true]])
  assert.deepEqual(box(module, 'a.state'), undefined)
  assert.deepEqual([module.related, module.tasks.map(one => one.id)], [[], ['p/m']])
  const flow = (await f.render('open')).diagram
  assert.deepEqual(flow.edges.map(one => [one.label, one.style ?? null]), [['1 ask', null], ['2 answer', 'answer'], [null, 'lifeline'], [null, 'lifeline']])
  const states = (await f.render('turn')).diagram
  assert.deepEqual(states.nodes.map(one => [one.id, one.kind]), [['any', 'any'], ['turn.busy', 'final'], ['turn.idle', 'state']])
  assert.equal(box(states, 'turn.idle').initial, true)
  assert.equal((await f.render('nothing')).missing, 'gone')
})

test('a task picks its diagram and focuses its boxes', async t => {
  const f = await setup(t)
  f.feed.tasks = [task('w', 'done', ['src/a/one.mjs'])]
  const one = await f.render(null, { task: 'p/w' })
  assert.deepEqual([one.diagram.id, one.path, box(one.diagram, 'a.one').focus, box(one.diagram, 'a.two').focus], ['a', [{ id: 'index', title: 'index' }], true, undefined])
  const unknown = await f.render(null, { task: 'p/gone' })
  assert.deepEqual([unknown.diagram.id, unknown.path], ['index', []])
})

test('status without data, feed failure, unbound chart', async t => {
  const f = await setup(t)
  const down = async () => { throw new Error('down') }
  assert.equal((await f.render(null, { effect: down })).status, 'failed')
  f.feed.snapshot = null
  assert.equal((await f.render(null, { build: 'pending' })).status, 'building')
  assert.equal((await f.render(null, { build: 'none' })).status, 'empty')
  f.feed.snapshot = { commit: 'c1', path: f.path }
  assert.deepEqual((await f.render()).degraded, [])
  const kept = await f.render(null, { effect: down })
  assert.deepEqual([kept.status, kept.degraded], ['ready', ['source']])
  f.feed.repository = null
  assert.equal((await f.render()).missing, 'unbound')
})

test('places stay across a new snapshot and a new child; a gone part stays while its plan is open', async t => {
  const f = await setup(t)
  f.feed.tasks = [task('w', 'pending', ['src/a/two.mjs'])]
  const first = (await f.render('a')).diagram
  await f.place(sample(['a.one', 'a.two', 'a.added']))
  const second = (await f.render('a')).diagram
  for (const id of ['a.one', 'a.two']) assert.deepEqual([box(second, id).x, box(second, id).y], [box(first, id).x, box(first, id).y])
  await f.place(sample(['a.one', 'a.added']))
  const third = (await f.render('a')).diagram
  assert.deepEqual(box(third, 'a.two').marks, ['removed'])
  assert.deepEqual([box(third, 'a.two').x, box(third, 'a.two').y], [box(first, 'a.two').x, box(first, 'a.two').y])
  assert.ok(JSON.parse(await readFile(`${f.dir}/state/alpha.json`, 'utf8')).gone['a_function a.two'])
  const restarted = createDiagramViewCore({ stateDir: `${f.dir}/state`, epoch: 'e2' })
  const again = (await restarted.render({ projectId: 'alpha', views: [{ diagram: 'a', task: null }], build: null }, f.effect)).views[0].diagram
  assert.deepEqual(again.nodes.map(one => [one.id, one.x, one.y]), third.nodes.map(one => [one.id, one.x, one.y]))
  f.feed.tasks = []
  assert.equal(box((await f.render('a')).diagram, 'a.two'), undefined)
})

test('line labels cover no box or each other, nothing is cut off, and another product opens its diagram', async t => {
  const f = await setup(t)
  const snapshot = sample()
  snapshot.views.index.nodes[1].kind = 'external'
  snapshot.views.turn.edges = [edge('turn.idle', 'turn.busy', 'RESET_TIME_REACHED'), edge('turn.busy', 'turn.idle', 'OWNER_RESET'), edge('turn.busy', 'turn.busy', 'TURN_SUCCEEDED_AGAIN')]
  await f.place(snapshot)
  assert.equal(box((await f.render()).diagram, 'b').opens, 'b')
  const { diagram } = await f.render('turn')
  const labels = diagram.edges.map(({ points, label }) => {
    const middle = Math.floor((points.length - 1) / 2), a = points[middle], b = points[middle + 1]
    return labelBox([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], label)
  })
  const over = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  const inside = ({ x, y }, node) => x > node.x && x < node.x + node.w && y > node.y && y < node.y + node.h
  for (const { points } of diagram.edges) for (const [i, [x, y]] of points.slice(1).entries()) {
    const middle = { x: (points[i][0] + x) / 2, y: (points[i][1] + y) / 2 }
    assert.ok(!diagram.nodes.some(node => inside(middle, node)), 'a line crosses a box')
  }
  for (const [i, one] of labels.entries()) {
    assert.ok(![...diagram.nodes, ...labels.slice(i + 1)].some(other => over(one, other)), diagram.edges[i].label)
    assert.ok(one.x >= 0 && one.y >= 0 && one.x + one.w <= diagram.width && one.y + one.h <= diagram.height, diagram.edges[i].label)
  }
})

test('difference: nothing, then only what changed, and the whole diagram after a new child', () => {
  const next = { epoch: 'e', at: 'now', status: 'ready', degraded: [], diagram: { id: 'index', width: 1, height: 1, nodes: [{ id: 'a' }], edges: [{ id: 'l' }] } }
  assert.equal(difference(null, next).event, 'snapshot')
  assert.equal(difference(next, structuredClone(next)), null)
  const changed = difference(next, { ...next, diagram: { ...next.diagram, nodes: [{ id: 'a', working: true }], edges: [] } })
  assert.deepEqual([changed.event, changed.data.nodes, changed.data.removedEdges], ['change', [{ id: 'a', working: true }], ['l']])
  assert.equal(difference(next, { ...next, epoch: 'other' }).event, 'snapshot')
})

function server(t, f, { builds = [] } = {}) {
  const listeners = new Set(), calls = []
  const call = params => f.core.render(params, f.effect)
  const facade = { snapshot: call, refresh: call, onChange: (_, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    build: async () => { calls.push('build'); const next = builds.shift(); if (next === 'throw') throw new Error('x'); return next ?? { result: 'unchanged', commit: 'c1' } } }
  const api = createDiagramViewApi({ facade, internal: false, heartbeatMs: 1000000 })
  const open = async (query = '') => {
    const response = Object.assign(new EventEmitter(), { text: '', status: 0, headersSent: false, destroyed: false,
      writeHead(status) { this.status = status; this.headersSent = true }, write(text) { this.text += text }, end(text = '') { this.text += text; this.ended = true; this.emit('close') },
      events() { return this.text.split('\n\n').filter(frame => frame.startsWith('event:')).map(frame => [/^event: (\S+)/u.exec(frame)[1], JSON.parse(/^data: (.*)$/mu.exec(frame)[1])]) } })
    await api({ method: 'GET', destroyed: false }, response, new URL(`http://x/api/lattice/charts/alpha/diagram/events${query}`))
    t.after(() => response.emit('close'))
    return response
  }
  return { open, listeners, calls, api }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

test('stream: whole diagram, then differences; unbinding closes without gone; the listener leaves with the last stream', async t => {
  const f = await setup(t)
  const s = server(t, f)
  const top = await s.open()
  await settle()
  assert.equal(top.status, 200)
  assert.deepEqual(top.events().map(([name, data]) => [name, data.version, data.status]), [['snapshot', 1, 'ready']])
  f.feed.tasks = [task('w', 'in-progress', ['src/b/x.mjs'])]
  for (const listener of s.listeners) listener()
  await settle()
  const [name, data] = top.events().at(-1)
  assert.deepEqual([name, data.version, data.nodes.map(one => one.id)], ['change', 2, ['b']])
  f.feed.repository = null
  for (const listener of s.listeners) listener()
  await settle()
  assert.equal(top.ended, true)
  assert.equal(top.events().some(([kind]) => kind === 'gone'), false)
  assert.equal(s.listeners.size, 0)
})

test('stream: a build that did not answer is asked once more, and the screen leaves building', async t => {
  const f = await setup(t)
  f.feed.snapshot = null
  const s = server(t, f, { builds: ['throw', { result: 'none', commit: null }] })
  const top = await s.open()
  await settle()
  assert.deepEqual(s.calls, ['build', 'build'])
  assert.equal(top.events().at(-1)[1].status, 'empty')
})

test('stream: errors before it starts', async t => {
  const f = await setup(t)
  const s = server(t, f)
  const answer = async (url, extra = {}) => {
    const response = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status; this.headersSent = true }, end() {}, setHeader() {}, write() {} })
    await (extra.api ?? s.api)({ method: extra.method ?? 'GET' }, response, new URL(url, 'http://x'))
    return response.status
  }
  assert.equal(await answer('/api/lattice/charts/alpha/diagram/events?diagram=nothing'), 404)
  assert.equal(await answer('/api/lattice/charts/alpha/diagram/events?task=bad'), 404)
  assert.equal(await answer('/api/lattice/charts/alpha/diagram/events', { method: 'POST' }), 405)
  assert.equal(await answer('/api/lattice/charts/alpha/diagram/events', { api: createDiagramViewApi({ facade: null, internal: true }) }), 403)
})
