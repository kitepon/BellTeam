import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { asCaller, checkSeatArgs, createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeApi } from '../src/lattice/http-api.mjs'
import { latticeToolHandlers, latticeTools } from '../src/lattice/mcp.mjs'
import { projectChart, projectHistory } from '../src/lattice/projection.mjs'
import { validateLatticeResult } from '../src/lattice-protocol.mjs'
import { createLatticeDispatcher } from '../src/lattice-dispatcher.mjs'

// Waits for the state itself, never for a number of milliseconds; the suite's per-test limit ends a hang.
const waitFor = async ready => { while (!await ready()) await new Promise(resolve => setImmediate(resolve)) }
const ref = (plan, task) => ({ plan_key: plan, task_id: task })
const at = minute => `2026-11-11T10:${String(minute).padStart(2, '0')}:00.000Z`
const ev = (kind, task_id, agent, minute, extra = {}) => ({ kind, task_id, actor: { agent }, recorded_at: at(minute), ...extra })
const roster = ids => ids.map(id => ({ id, name: id.toUpperCase(), color: 'sky', avatarVersion: 'v1', deleting: false }))
const readOf = (members, extra = {}) => ({ state: 'verified', verified_at: at(59), store: { members }, ...extra })
// A member as Lattice's compact read sends it (K3, 0.112.0): the journal reduced to `activity`, plan-scoped events to the live `cross_plan_dependencies`.
const activityOf = events => {
  const times = events.map(event => event.recorded_at).sort(), byTask = new Map()
  for (const event of events) {
    if (!event.task_id) continue
    const item = byTask.get(event.task_id) ?? { task_id: event.task_id, changed_at: event.recorded_at, started: null }
    item.changed_at = item.changed_at > event.recorded_at ? item.changed_at : event.recorded_at
    if (event.kind === 'start') item.started = { at: event.recorded_at, agent: event.actor.agent }
    if (event.kind === 'add') item.added = { at: event.recorded_at, agent: event.actor.agent }
    byTask.set(event.task_id, item)
  }
  const first = events.find(event => event.recorded_at === times[0])
  return { first: first ? { at: first.recorded_at, agent: first.actor.agent } : null, last_at: times.at(-1) ?? null, tasks: [...byTask.values()] }
}
const planMember = ({ plan = 'p1', tasks, states, events = [], scoped = [], deps = [], joins = [] }) => ({
  plan: { plan_key: plan, tasks, hard_dependencies: deps, joins },
  tasks: states.map(([task_id, status, blocked_reason]) => ({ task_id, status, blocked_reason })),
  activity: activityOf(events),
  cross_plan_dependencies: scoped.filter(event => event.kind === 'cross_plan_dependency' && !scoped.some(other => other.payload?.target_event_digest === event.event_digest))
    .map(event => ({ event_digest: event.event_digest, from: event.payload.from, to: event.payload.to })) })

function mainPlan() {
  return planMember({
    tasks: [{ task_id: 't1', title: 'A' }, { task_id: 't2' }, { task_id: 't3', title: 'C', done_condition: 'done when', design_memo: 'memo' },
      { task_id: 't4', lane: 'bot-c' }, { task_id: 't5', lane: 'someone' }, { task_id: 't6' }, { task_id: 't7' }],
    states: [['t1', 'done'], ['t2', 'pending'], ['t3', 'in-progress'], ['t4', 'pending'], ['t5', 'blocked', 'x'], ['t6', 'retired'], ['t7', 'pending']],
    deps: [{ from: ref('p1', 't1'), to: ref('p1', 't2') }, { from: ref('p1', 't3'), to: ref('p1', 't4') }],
    joins: [{ after: [ref('p1', 't2'), ref('p1', 't4')], before: ref('p1', 't7') }],
    events: [ev('start', 't1', 'bot-a', 0), ev('done', 't1', 'bot-a', 5), ev('start', 't3', 'bot-x', 6), ev('start', 't3', 'bot-b', 10), ev('note', 't4', 'bot-d', 12)] })
}
const byId = result => Object.fromEntries(result.cards.map(card => [card.id, card]))
const ids = ['bot-a', 'bot-b', 'bot-c']

test('projection: cards, ready, producer (start beats lane), edges, waits, depth, counts', () => {
  const result = projectChart({ read: readOf([mainPlan()]), ready: new Set(['p1/t2']), members: roster(ids) })
  const cards = byId(result)
  assert.equal(result.state, 'verified')
  assert.equal(result.verifiedAt, at(59))
  assert.deepEqual(Object.keys(cards), ['p1/t1', 'p1/t2', 'p1/t3', 'p1/t4', 'p1/t5', 'p1/t6', 'p1/t7'])
  assert.deepEqual(Object.values(cards).map(card => card.state), ['done', 'ready', 'in-progress', 'pending', 'blocked', 'retired', 'pending'])
  assert.deepEqual(cards['p1/t3'], { id: 'p1/t3', plan: 'p1', taskId: 't3', title: 'C', doneCondition: 'done when', designMemo: 'memo', state: 'in-progress',
    lane: null, producer: 'bot-b', startedAt: at(10), changedAt: at(10), blockedReason: null, depth: 0, phase: null, parent: null, doneAt: null, archived: false, counted: true, connections: [] })
  assert.deepEqual([cards['p1/t4'].producer, cards['p1/t4'].startedAt, cards['p1/t4'].changedAt], ['bot-c', null, at(12)])
  assert.deepEqual([cards['p1/t5'].producer, cards['p1/t5'].blockedReason, cards['p1/t1'].title, cards['p1/t2'].title], [null, 'x', 'A', 't2'])
  assert.deepEqual(result.edges, [{ from: 'p1/t1', to: 'p1/t2', waiting: false }, { from: 'p1/t3', to: 'p1/t4', waiting: true },
    { from: 'p1/t2', to: 'p1/t7', waiting: true }, { from: 'p1/t4', to: 'p1/t7', waiting: true }])
  assert.deepEqual(Object.values(cards).map(card => card.depth), [0, 1, 0, 1, 0, 0, 2])
  assert.deepEqual(result.waits, [
    { waiter: 'bot-c', waitingCard: 'p1/t4', forCard: 'p1/t3', producer: 'bot-b', producerState: 'in-progress', since: at(12) },
    { waiter: null, waitingCard: 'p1/t7', forCard: 'p1/t4', producer: 'bot-c', producerState: 'pending', since: at(12) },
    { waiter: null, waitingCard: 'p1/t7', forCard: 'p1/t2', producer: null, producerState: 'ready', since: null }])
  // No `trees` (an older Lattice): each card is a tree of one. t6 (retired, alone) is archived and uncounted;
  // t1 (done, next t2 unfinished) stays, but alone it is a finished tree, so it is not counted.
  assert.deepEqual(result.counts, { total: 5, done: 0, working: 1, blocked: 1, waiting: 2, connections: 0 })
  // With Lattice's trees (0.100.0): t1-t4,t7 one tree (1 of 5 finished), t5 alone, t6 alone and finished.
  const tree = (id, tasks, finished) => ({ tree_id: `p1/${id}`, tasks: tasks.map(task => ({ plan_key: 'p1', task_id: task })), total: tasks.length, finished })
  const withTrees = projectChart({ read: readOf([mainPlan()], { trees: [tree('t1', ['t1', 't2', 't3', 't4', 't7'], 1), tree('t5', ['t5'], 0), tree('t6', ['t6'], 1)] }), members: roster(ids) })
  assert.deepEqual(withTrees.counts, { total: 6, done: 1, working: 1, blocked: 1, waiting: 2, connections: 0 }, 'every task of an open tree counts; the finished tree t6 counts nowhere')
  assert.deepEqual(withTrees.cards.map(card => [card.taskId, card.archived, card.counted]),
    [['t1', false, true], ['t2', false, true], ['t3', false, true], ['t4', false, true], ['t5', false, true], ['t6', true, false], ['t7', false, true]])
  assert.deepEqual(result.memberIds, ['bot-a', 'bot-b', 'bot-c'])
  assert.deepEqual([result.createdBy, result.updatedAt], ['bot-a', at(12)])
})

test('projection: a lane that is not a roster Bot is no producer; a deleting Bot neither', () => {
  const read = readOf([mainPlan()])
  assert.equal(byId(projectChart({ read, members: roster(['bot-a']) }))['p1/t4'].producer, null)
  assert.equal(byId(projectChart({ read, members: [{ ...roster(['bot-c'])[0], deleting: true }] }))['p1/t4'].producer, null)
})

test('projection: a lane naming a member (Bot id or name, Latin case-insensitive) is the producer before a start', () => {
  const plan = planMember({ tasks: [{ task_id: 'a', lane: 'キロ' }, { task_id: 'b', lane: 'n102' }, { task_id: 'c', lane: 'kiro' }], states: [['a', 'pending'], ['b', 'pending'], ['c', 'pending']] })
  const members = [{ id: 'bot-k', name: 'キロ', color: 'mint', avatarVersion: '', deleting: false }, { id: 'bot-n', name: 'N102', color: 'sky', avatarVersion: '', deleting: false }]
  assert.deepEqual(projectChart({ read: readOf([plan]), members }).cards.map(card => [card.lane, card.producer]), [['キロ', 'bot-k'], ['n102', 'bot-n'], ['kiro', null]])
})

test('projection: a lane owner / 指揮官 is the reserved Owner value, never a member id', () => {
  const plan = planMember({ tasks: [{ task_id: 'a', lane: 'owner' }, { task_id: 'b', lane: 'Owner' }, { task_id: 'c', lane: '指揮官' }, { task_id: 'd', lane: 'approval-box' }, { task_id: 'e', lane: '決裁箱' }], states: [['a', 'pending'], ['b', 'pending'], ['c', 'pending'], ['d', 'pending'], ['e', 'pending']] })
  const result = projectChart({ read: readOf([plan]), members: [] })
  assert.deepEqual([result.cards.map(card => card.producer), result.memberIds], [['owner', 'owner', 'owner', 'owner', 'owner'], []])
})

test("projection: Lattice's default lane main is no lane (担当なし)", () => {
  const plan = planMember({ tasks: [{ task_id: 'a', lane: 'main' }, { task_id: 'b', lane: 'mainline' }], states: [['a', 'pending'], ['b', 'pending']] })
  assert.deepEqual(projectChart({ read: readOf([plan]), members: [] }).cards.map(card => card.lane), [null, 'mainline'])
})

test('projection: a finished card with a lane shows the lane owner, not the coordinator who closed it', () => {
  const start = id => ({ kind: 'start', task_id: id, actor: { agent: 'bot-co' }, recorded_at: at(5) })
  const plan = planMember({ tasks: [{ task_id: 'a', lane: 'キロ' }, { task_id: 'b', lane: 'kiro' }, { task_id: 'c' }, { task_id: 'd', lane: 'キロ' }],
    states: [['a', 'done'], ['b', 'done'], ['c', 'done'], ['d', 'in-progress']], events: ['a', 'b', 'c', 'd'].map(start) })
  const members = [{ id: 'bot-k', name: 'キロ', color: 'mint', avatarVersion: '', deleting: false }, { id: 'bot-co', name: 'トロニー', color: 'indigo', avatarVersion: '', deleting: false }]
  assert.deepEqual(projectChart({ read: readOf([plan]), members }).cards.map(card => card.producer), ['bot-k', null, 'bot-co', 'bot-co'])
})

test('projection: tree = phases in plan order, card phase, parent (existing, not self, no cycle)', () => {
  const plan = planMember({ tasks: [
    { task_id: 'a', phase_id: 'ph1' }, { task_id: 'b', phase_id: 'ph1', parent_task_id: 'a' }, { task_id: 'c', phase_id: 'zz', parent_task_id: 'c' },
    { task_id: 'd', parent_task_id: 'e' }, { task_id: 'e', parent_task_id: 'd' }, { task_id: 'f', parent_task_id: 'nope' }],
  states: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => [id, 'pending']) })
  plan.plan.phases = [{ phase_id: 'ph1', title: '部品' }, { phase_id: 'ph2' }, { title: 'no id' }, { phase_id: 'ph1', title: 'dup' }]
  const result = projectChart({ read: readOf([plan]), members: [] })
  assert.deepEqual(result.phases, [{ id: 'p1/ph1', title: '部品' }, { id: 'p1/ph2', title: null }])
  assert.deepEqual(result.cards.map(card => [card.taskId, card.phase, card.parent]),
    [['a', 'p1/ph1', null], ['b', 'p1/ph1', 'p1/a'], ['c', null, null], ['d', null, 'p1/e'], ['e', null, null], ['f', null, null]])
})

test('projection: doneAt; archived = all next cards finished, a finished card with no next card at once (Owner 2026-11-14, a109)', () => {
  const plan = planMember({ tasks: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(task_id => ({ task_id })),
    states: [['a', 'done'], ['b', 'done'], ['c', 'pending'], ['d', 'in-progress'], ['e', 'retired'], ['f', 'done'], ['g', 'done']],
    deps: [{ from: ref('p1', 'a'), to: ref('p1', 'c') }, { from: ref('p1', 'b'), to: ref('p1', 'd') }, { from: ref('p1', 'f'), to: ref('p1', 'g') }],
    events: [{ kind: 'done', task_id: 'e', actor: { agent: 'x' }, recorded_at: at(7) }, { kind: 'done', task_id: 'g', actor: { agent: 'x' }, recorded_at: at(9) }] })
  plan.tasks.find(task => task.task_id === 'a').done_at = at(3)
  const cards = byId(projectChart({ read: readOf([plan]), members: [] }))
  assert.deepEqual(Object.values(cards).map(card => [card.taskId, card.archived]),
    [['a', false], ['b', false], ['c', false], ['d', false], ['e', true], ['f', true], ['g', true]], 'a and b have unfinished next cards; f has its next card finished; e and g have no next card')
  // A finished leaf leaves at once even while its tree is open (a109); counted still follows the tree.
  const leaf = planMember({ tasks: ['x', 'y', 'z'].map(task_id => ({ task_id })), states: [['x', 'done'], ['y', 'done'], ['z', 'in-progress']],
    deps: [{ from: ref('p1', 'x'), to: ref('p1', 'y') }] })
  const treeOf = (finished, tasks) => ({ tree_id: 'p1/x', tasks: tasks.map(task_id => ({ plan_key: 'p1', task_id })), total: tasks.length, finished })
  const open = byId(projectChart({ read: readOf([leaf], { trees: [{ ...treeOf(2, ['x', 'y', 'z']) }] }), members: [] }))
  assert.deepEqual(['x', 'y', 'z'].map(id => [open[`p1/${id}`].archived, open[`p1/${id}`].counted]), [[true, true], [true, true], [false, true]],
    'x: its next card y finished; y: no next card, gone though z keeps the tree open; all counted')
  leaf.tasks.find(task => task.task_id === 'z').status = 'done'
  const closed = byId(projectChart({ read: readOf([leaf], { trees: [treeOf(3, ['x', 'y', 'z'])] }), members: [] }))
  assert.deepEqual(['x', 'y', 'z'].map(id => [closed[`p1/${id}`].archived, closed[`p1/${id}`].counted]), [[true, false], [true, false], [true, false]])
  assert.deepEqual([cards['p1/a'].doneAt, cards['p1/b'].doneAt, cards['p1/e'].doneAt, cards['p1/g'].doneAt, cards['p1/d'].doneAt], [at(3), null, at(7), at(9), null])
})

test('projection: depth counts shown cards only, so the leftmost shown card is column 0 (Owner 2026-11-14, a108)', () => {
  const chain = planMember({ tasks: ['a', 'b', 'c', 'd'].map(task_id => ({ task_id })), states: [['a', 'done'], ['b', 'done'], ['c', 'pending'], ['d', 'pending']],
    deps: [{ from: ref('p1', 'a'), to: ref('p1', 'b') }, { from: ref('p1', 'b'), to: ref('p1', 'c') }, { from: ref('p1', 'c'), to: ref('p1', 'd') }] })
  const cards = byId(projectChart({ read: readOf([chain], { trees: [{ tree_id: 'p1/a', tasks: ['a', 'b', 'c', 'd'].map(task_id => ({ plan_key: 'p1', task_id })), total: 4, finished: 2 }] }), members: [] }))
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => [cards[`p1/${id}`].archived, cards[`p1/${id}`].depth]), [[true, 0], [false, 0], [false, 1], [false, 2]],
    'a left the chart (its next card b is finished), so b is the first column')
})

test('projection: cross-plan edges minus tombstones', () => {
  const p1 = planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2' }], states: [['t1', 'in-progress'], ['t2', 'pending']] })
  const p2 = planMember({ plan: 'p2', tasks: [{ task_id: 't1' }], states: [['t1', 'pending']], scoped: [
    { kind: 'cross_plan_dependency', event_digest: 'd1', payload: { from: ref('p1', 't1'), to: ref('p2', 't1') } },
    { kind: 'cross_plan_dependency', event_digest: 'd2', payload: { from: ref('p1', 't2'), to: ref('p2', 't1') } },
    { kind: 'cross_plan_dependency_removed', event_digest: 'd3', payload: { target_event_digest: 'd2' } },
    { kind: 'cross_plan_dependency', event_digest: 'd4', payload: { from: ref('p9', 't1'), to: ref('p2', 't1') } }] })
  const result = projectChart({ read: readOf([p1, p2]), members: [] })
  assert.deepEqual(result.edges, [{ from: 'p1/t1', to: 'p2/t1', waiting: true }])
  assert.equal(byId(result)['p2/t1'].depth, 1)
})

test('projection: a 接続 (Lattice 0.104.0 connections, a161) is never an edge or a wait; only open entries ride on the card', () => {
  const xref = (project_id, plan, task) => ({ project_id, plan_key: plan, task_id: task })
  // Lattice still records a cross-chart 接続 as a plan-scoped event: it must not become an edge (the other chart's plan key equals a local one, p1).
  const p1 = planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2', lane: 'bot-b' }, { task_id: 't3' }], states: [['t1', 'pending'], ['t2', 'pending'], ['t3', 'pending']], scoped: [
    { kind: 'cross_plan_dependency', event_digest: 'e1', payload: { from: xref('other', 'p1', 't1'), to: xref('here', 'p1', 't2') } },
    { kind: 'cross_plan_dependency', event_digest: 'e2', payload: { from: xref('gone', 'q', 'x'), to: xref('here', 'p1', 't3') } }] })
  const entry = (kind, minute, extra = {}) => ({ kind, state: 'open', reason: null, since: at(minute), ...extra })
  const connections = [
    { plan_key: 'p1', task_id: 't1', connections: [{ kind: 'priority', agent: 'bot-b', reason: 'urgent', since: at(20) }] },
    { plan_key: 'p1', task_id: 't2', connections: [entry('task', 10, { ref: 'other/p1/t1', reason: 'release first' })] },
    { plan_key: 'p1', task_id: 't3', connections: [entry('task', 11, { ref: 'gone/q/x' }), entry('schedule', 12, { ref: 'sch-1' }), entry('schedule', 13, { ref: 'sch-0', state: 'settled' }),
      entry('task', 14, { ref: 'broken' }), entry('other', 15, { ref: 'x' })] }]
  const external = (status, finished, reason = null) => [{ project_id: 'other', plan_key: 'p1', task_id: 't1', status, finished, reason, trigger: null },
    { project_id: 'gone', plan_key: 'q', task_id: 'x', status: null, finished: false, reason: 'chart_unreadable', trigger: null }]
  const elsewhere = (projectId, cardId) => projectId === 'other' && cardId === 'p1/t1' ? { chartName: 'Other', title: 'Release', producer: 'bot-c' } : null
  const open = projectChart({ read: readOf([p1], { external_tasks: external('in_progress', false), connections }), ready: new Set(['p1/t1']), members: roster(['bot-b', 'bot-c']), elsewhere })
  const cards = byId(open)
  assert.deepEqual([cards['p1/t1'].state, cards['p1/t2'].state, cards['p1/t3'].state], ['ready', 'pending', 'pending'], 'a card is ready only when Lattice lists it: a task or schedule 接続 keeps it pending, a 優先接続 does not')
  assert.deepEqual([open.edges, open.waits], [[], []], 'a 接続 is never an edge or a wait')
  assert.deepEqual(cards['p1/t1'].connections, [{ kind: 'priority', state: 'open', reason: 'urgent', since: at(20), agent: 'bot-b' }])
  assert.deepEqual(cards['p1/t2'].connections, [{ kind: 'task', state: 'open', reason: 'release first', since: at(10), ref: 'other:p1/t1' }])
  assert.deepEqual(cards['p1/t3'].connections.map(item => [item.kind, item.ref]), [['task', 'gone:q/x'], ['schedule', 'sch-1']], 'settled, malformed and unknown entries are dropped')
  assert.deepEqual(byId(projectChart({ read: readOf([p1]), members: [] }))['p1/t2'].connections, [], 'no connections: an empty array')
  assert.deepEqual(open.externals, [
    { id: 'other:p1/t1', projectId: 'other', cardId: 'p1/t1', chartName: 'Other', title: 'Release', state: 'in-progress', finished: false, producer: 'bot-c' },
    { id: 'gone:q/x', projectId: 'gone', cardId: 'q/x', chartName: null, title: null, state: null, finished: false, producer: null }])
  assert.ok(open.memberIds.includes('bot-c') && open.memberIds.includes('bot-b'), 'the other chart\'s producer and the Bot that asked are named')
  assert.deepEqual([open.counts.connections, open.counts.waiting], [4, 0])
  assert.equal(cards['p1/t2'].depth, 0, 'the other chart is not walked')
  const done = byId(projectChart({ read: readOf([p1], { external_tasks: external('done', true), connections }), ready: new Set(['p1/t2']), members: [] }))
  assert.deepEqual([done['p1/t2'].state, done['p1/t3'].state], ['ready', 'pending'], 'a finished task 接続 no longer holds; a schedule still does')
})

test('projection: addedBy is the task\'s add actor, else none (never the plan\'s first actor: a revision restarts it); waiters are open task 接続 of other charts (README L27)', () => {
  const p1 = planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2' }, { task_id: 't3' }], states: [['t1', 'pending'], ['t2', 'pending'], ['t3', 'pending']],
    events: [ev('plan', 't1', 'bot-a', 0), ev('add', 't2', 'bot-b', 3)] })
  const waiter = (project_id, task, extra = {}) => ({ project_id, plan_key: 'q', task_id: task, title: 'W ' + task, lane: 'bot-b', status: 'pending', kind: 'task', state: 'open', reason: 'needs t1', since: at(task === 'w2' ? 9 : 8), event_digest: 'd', ...extra })
  const waiters = [{ plan_key: 'p1', task_id: 't1', waiters: [waiter('other', 'w2'), waiter('other', 'w1'), waiter('other', 'w3', { state: 'settled' }), waiter('other', 'w4', { status: 'retired' }), waiter('Bad Id', 'w5'), waiter('third', 'w6', { status: 'done' })] }]
  const elsewhere = (projectId, cardId) => projectId === 'other' && cardId === 'q/w1' ? { chartName: 'Other', title: 'Known title', producer: 'bot-c' } : null
  const result = projectChart({ read: readOf([p1], { waiters }), members: roster(['bot-a', 'bot-b', 'bot-c']), elsewhere })
  const cards = byId(result)
  assert.deepEqual([cards['p1/t1'].addedBy, cards['p1/t2'].addedBy, cards['p1/t3'].addedBy], [undefined, 'bot-b', undefined], 'only Lattice\'s added (plan create: null, the reader falls back to the chart creator)')
  assert.equal(byId(projectChart({ read: readOf([planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']] })]), members: [] }))['p1/t1'].addedBy, undefined, 'no journal: no key')
  assert.deepEqual(cards['p1/t1'].waiters, [{ ref: 'other:q/w1', reason: 'needs t1', since: at(8) }, { ref: 'other:q/w2', reason: 'needs t1', since: at(9) }, { ref: 'third:q/w6', reason: 'needs t1', since: at(8) }].sort((a, b) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref)),
    'oldest since first; settled, retired and malformed waiters are dropped; a done one stays')
  assert.equal(cards['p1/t2'].waiters, undefined)
  assert.deepEqual(result.externals, [
    { id: 'other:q/w2', projectId: 'other', cardId: 'q/w2', chartName: null, title: 'W w2', state: 'pending', finished: false, producer: null },
    { id: 'other:q/w1', projectId: 'other', cardId: 'q/w1', chartName: 'Other', title: 'Known title', state: 'pending', finished: false, producer: 'bot-c' },
    { id: 'third:q/w6', projectId: 'third', cardId: 'q/w6', chartName: null, title: 'W w6', state: 'done', finished: true, producer: null }], 'one externals entry per waiter')
  assert.deepEqual([result.edges, result.waits, result.counts.connections], [[], [], 0], 'a waiter is never an edge, a wait or a connection count')
})

test('projection: the sweep gets every state of a task or schedule 接続 (README L26) and the wire keeps only the open ones', () => {
  const p1 = planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']] })
  const entry = (kind, ref, state, extra = {}) => ({ kind, ref, state, reason: null, since: at(1), ...extra })
  const connections = [{ plan_key: 'p1', task_id: 't1', connections: [entry('task', 'other/q/x', 'gone', { state_reason: 'target_retired', target_content_digest: 'c1' }), entry('schedule', 's1', 'settled', { state_reason: 'schedule_resolved' }),
    entry('task', 'other/q/y', 'open', { target_content_digest: null }), entry('priority', undefined, 'open', { agent: 'bot-a' }), entry('task', 'broken', 'gone'), entry('task', 'other/q/z', 'bogus')] }]
  const result = projectChart({ read: readOf([p1], { connections }), members: [], elsewhere: (project, id) => project === 'other' && id === 'q/x' ? { chartName: 'Other', title: 'X', producer: null } : null })
  assert.deepEqual(result.news, [
    { cardId: 'p1/t1', ref: 'other/q/x', kind: 'task', state: 'gone', reason: 'target_retired', content: 'c1', targetTitle: 'X', chartName: 'Other' },
    { cardId: 'p1/t1', ref: 's1', kind: 'schedule', state: 'settled', reason: 'schedule_resolved', content: null, targetTitle: null, chartName: null },
    { cardId: 'p1/t1', ref: 'other/q/y', kind: 'task', state: 'open', reason: null, content: null, targetTitle: null, chartName: null }])
  assert.deepEqual(byId(result)['p1/t1'].connections.map(item => item.ref ?? item.agent), ['other:q/y', 'bot-a'])
})

test('projection: ready is only Lattice\'s next_ready (a448): an edge the read does not show, a phase gate or no answer never makes a card ready', () => {
  // t2 has no predecessor in the read (Lattice holds it for a reason the projection cannot see, e.g. an edge from `todo add --before`), t3 is in progress.
  const plan = planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2' }, { task_id: 't3' }], states: [['t1', 'pending'], ['t2', 'pending'], ['t3', 'in-progress']] })
  const states = ready => Object.values(byId(projectChart({ read: readOf([plan]), ready, members: [] }))).map(card => card.state)
  assert.deepEqual(states(new Set(['p1/t1'])), ['ready', 'pending', 'in-progress'], 'only the listed pending card is ready')
  assert.deepEqual(states(new Set(['p1/t3', 'p9/zz'])), ['pending', 'pending', 'in-progress'], 'a listed card that is not pending keeps its state; an unknown id is ignored')
  assert.deepEqual(states(null), ['pending', 'pending', 'in-progress'], 'no Lattice answer: nothing is ready')
  assert.deepEqual(states(undefined), ['pending', 'pending', 'in-progress'])
})

test('projection: the open read carries only open trees and the count of the closed ones (a457)', () => {
  const plan = planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']] })
  assert.equal(projectChart({ read: readOf([plan], { closed: { trees: 3, tasks: 40 } }), members: [] }).closedTasks, 40)
  for (const closed of [undefined, null, {}, { tasks: -1 }, { tasks: 'x' }, { tasks: 1.5 }]) assert.equal(projectChart({ read: readOf([plan], { closed }), members: [] }).closedTasks, 0, JSON.stringify(closed))
})

test('projectHistory: closed-tree tasks become snapshot-shaped finished cards, a malformed one drops only itself (a457)', () => {
  const result = historyOf([closedTask('a', 'done', { lane: 'bot-b' }), closedTask('b', 'retired', { done_at: null, finished_at: at(40), lane: 'main' }), closedTask('c', 'done', { lane: 'ghost' }),
    closedTask('d', 'pending'), { plan_key: 'p1' }, null, closedTask('e', 'done', { activity: null, finished_at: 'garbage' })], { next_cursor: 'h1.xyz' })
  const page = projectHistory({ result, members: roster(['bot-a', 'bot-b']) })
  assert.deepEqual(page.cards.map(card => [card.id, card.state, card.lane, card.producer, card.doneAt]),
    [['p1/a', 'done', 'bot-b', 'bot-b', at(30)], ['p1/b', 'retired', null, 'bot-a', at(40)], ['p1/c', 'done', 'ghost', null, at(30)], ['p1/e', 'done', null, null, at(30)]],
    'a lane that names a member wins, else the starter; a task that is not finished or has no id is dropped; doneAt is finished_at, else done_at')
  assert.deepEqual(page.cards[0], { id: 'p1/a', plan: 'p1', taskId: 'a', title: 'T a', doneCondition: null, designMemo: 'memo a', state: 'done', lane: 'bot-b', producer: 'bot-b', startedAt: at(20), changedAt: at(30),
    blockedReason: null, depth: 0, phase: null, parent: null, doneAt: at(30), archived: true, counted: false, connections: [] })
  assert.deepEqual([page.next, page.closed, page.memberIds, page.state], ['h1.xyz', 3, ['bot-a', 'bot-b'], 'verified'])
  for (const state of ['unverified', 'unavailable', 'weird']) {
    const none = projectHistory({ result: historyOf([closedTask('a', 'done')], { state, next_cursor: 'h1.x' }), members: [] })
    assert.deepEqual([none.cards, none.next], [[], null], state + ' has no history')
  }
  assert.deepEqual(projectHistory({ result: null }).cards, [])
})

test('projection: self, unknown-end, duplicate and cycle edges are dropped', () => {
  const plan = planMember({ tasks: [{ task_id: 'a' }, { task_id: 'b' }, { task_id: 'c' }], states: [['a', 'pending'], ['b', 'pending'], ['c', 'pending']],
    deps: [{ from: ref('p1', 'a'), to: ref('p1', 'b') }, { from: ref('p1', 'b'), to: ref('p1', 'c') }, { from: ref('p1', 'c'), to: ref('p1', 'a') },
      { from: ref('p1', 'a'), to: ref('p1', 'a') }, { from: ref('p1', 'a'), to: ref('p1', 'zzz') }, { from: ref('p1', 'a'), to: ref('p1', 'b') }],
    joins: [{ after: [ref('p1', 'c')], before: ref('p1', 'a') }] })
  const result = projectChart({ read: readOf([plan]), ready: new Set(['p1/a']), members: [] })
  assert.deepEqual(result.edges.map(edge => edge.from + '>' + edge.to), ['p1/a>p1/b', 'p1/b>p1/c'])
  assert.deepEqual(Object.values(byId(result)).map(card => [card.state, card.depth]), [['ready', 0], ['pending', 1], ['pending', 2]])
})

test('projection: unverified reads states from the snapshot and has the lane as the only producer', () => {
  const raw = { descriptor: {}, plan: { plan_key: 'p1', tasks: [{ task_id: 't1', lane: 'bot-a' }, { task_id: 't2', lane: 'bot-b' }],
    hard_dependencies: [{ from: ref('p1', 't1'), to: ref('p1', 't2') }] },
  snapshot: { tasks: [{ task_id: 't1', status: 'in_progress' }, { task_id: 't2', status: 'pending' }] } }
  const previous = { createdBy: 'bot-7b140b27', updatedAt: at(3) }
  const result = projectChart({ read: { state: 'unverified', verified_at: null, store: { members: [raw] } }, members: roster(['bot-a']), previous })
  assert.deepEqual([result.state, result.verifiedAt, result.createdBy, result.updatedAt], ['unverified', null, 'bot-7b140b27', at(3)])
  assert.deepEqual(result.cards.map(card => [card.state, card.producer, card.startedAt, card.changedAt]), [['in-progress', 'bot-a', null, null], ['pending', null, null, null]])
  assert.deepEqual(result.waits.map(wait => [wait.waiter, wait.producer, wait.since]), [[null, 'bot-a', null]])
})

test('projection: malformed pieces drop only themselves; unknown state is unavailable', () => {
  const bad = { plan: { plan_key: 'p1', tasks: [{ task_id: 'ok' }, { title: 'no id' }, { task_id: 'bad' }, 5, null], hard_dependencies: 'x',
    joins: [{ after: [{ plan_key: 'p1' }, ref('p1', 'ok')], before: null }] },
  tasks: [{ task_id: 'ok', status: 'done' }, { task_id: 'bad', status: 'weird' }],
  activity: { first: { at: 'garbage', agent: 'x' }, last_at: 'garbage', tasks: [null, { changed_at: '2026-11-11T10:00:00.000Z' }, { task_id: 'ok', changed_at: 'garbage', started: { agent: 'bot-a', at: 'garbage' } }] },
  cross_plan_dependencies: [null, { from: { plan_key: 'p1' }, to: 5 }] }
  const result = projectChart({ read: readOf([null, { plan: {} }, bad]), members: [] })
  assert.deepEqual(result.cards.map(card => [card.id, card.producer, card.startedAt]), [['p1/ok', 'bot-a', null]])
  assert.deepEqual([result.edges, result.waits, result.updatedAt, result.createdBy], [[], [], null, null])
  for (const read of [null, {}, { state: 'weird' }, { state: 'verified', store: 5 }]) {
    const empty = projectChart({ read, members: [] })
    assert.deepEqual([empty.state, empty.cards, empty.counts.total], [read?.state === 'verified' ? 'verified' : 'unavailable', [], 0])
  }
})

test('projection: waits are oldest first, unknown time last', () => {
  const plan = planMember({ tasks: [{ task_id: 'a' }, { task_id: 'b' }, { task_id: 'c' }, { task_id: 'd' }], states: [['a', 'in-progress'], ['b', 'pending'], ['c', 'in-progress'], ['d', 'pending']],
    deps: [{ from: ref('p1', 'a'), to: ref('p1', 'b') }, { from: ref('p1', 'c'), to: ref('p1', 'd') }],
    events: [ev('start', 'a', 'bot-a', 30), ev('start', 'c', 'bot-b', 20)] })
  assert.deepEqual(projectChart({ read: readOf([plan]), members: [] }).waits.map(wait => [wait.forCard, wait.since]), [['p1/c', at(20)], ['p1/a', at(30)]])
})

test('core.nudge: a task the main seat started on a switched-off chart allows a clone at once', async () => {
  const x = rig({ firstNudgeMs: 0 })
  x.cli.charts = ['alpha', 'beta']
  x.cli.tokens.beta = 1
  x.cli.reads.alpha = readOf([planMember({ tasks: [{ task_id: 't1', lane: 'bot-a' }], states: [['t1', 'pending']], events: [ev('add', 't1', 'bot-a', 0)] })])
  x.cli.reads.beta = readOf([planMember({ tasks: [{ task_id: 'm', lane: 'bot-a' }], states: [['m', 'pending']] })])
  x.cli.ready.alpha = ['t1']
  let dispatched = 0
  const effect = async method => method === 'members.list' ? { members: x.world.members } : method === 'schedules.read' ? { schedules: [] }
    : method === 'turns.read' ? { turns: { 'bot-a': 'working' } }
      : method === 'clones.held' ? { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: ['alpha/p1/t1'] }
        : method === 'clones.dispatch' ? (dispatched++, { spawnedCloneId: null }) : {}
  await x.core.nudge({ projectIds: ['alpha'] }, effect)
  assert.equal(dispatched, 0)
  x.cli.reads.beta = readOf([planMember({ tasks: [{ task_id: 'm', lane: 'bot-a' }], states: [['m', 'in_progress']], events: [ev('start', 'm', 'bot-a', 1)] })])
  x.cli.tokens.beta = 2
  await x.core.nudge({ projectIds: ['alpha'] }, effect)
  assert.equal(dispatched, 1)
  // More charts than one pool turn holds: the starts ask K2 once for all of them (the daily connection check reads the charts only when it is due).
  for (let i = 0; i < 18; i++) { x.cli.charts.push(`c${i}`); x.cli.tokens[`c${i}`] = 1; x.cli.reads[`c${i}`] = readOf([]) }
  const probes = x.count(SOURCE)
  await x.core.nudge({ projectIds: ['alpha'] }, effect)
  assert.deepEqual([dispatched, x.count(SOURCE) - probes], [2, 1])
})

function rig(extra = {}) {
  const clock = { now: Date.parse('2026-11-11T10:00:00.000Z') }
  const reply = value => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' })
  // The Lattice contract (README K1-K8): charts list / source, chart set, seat runs addressed by id.
  const cli = { charts: ['alpha'], reads: { alpha: chartRead() }, ready: {}, historyReply: historyOf([]), historyExit: 1, tokens: { alpha: 1 }, fail: new Set(), calls: [], runs: [], named: [], out: reply({ ok: true }), metas: {}, noStore: false,
    async list() {
      cli.calls.push('list')
      if (cli.fail.has('name')) throw Object.assign(new Error('x'), { code: 'LATTICE_UNAVAILABLE' })
      return cli.charts.map(id => ({ id, name: cli.metas[id]?.name ?? null, createdBy: cli.metas[id]?.createdBy ?? null, source: String(cli.tokens[id]) }))
    },
    async sources(ids) { cli.calls.push(`${SOURCE} ${ids.join(',')}`); if (cli.fail.has('source')) throw new Error('probe'); return new Map(ids.map(id => [id, cli.charts.includes(id) ? String(cli.tokens[id]) : null])) },
    exists: async id => cli.charts.includes(id),
    setting: { state: 'valid', botId: 'bot-7b140b27' }, async coordinator() { return cli.setting },
    async setName(id, name, from) { cli.named.push([id, name, from]); cli.metas[id] = { ...cli.metas[id], name }; cli.tokens[id] = Number(cli.tokens[id] ?? 0) + 1 }, // K1: an identity change moves the token
    async migrateLegacy() { return { names: 0, record: false } },
    audit: {}, async readAuditRecord() { return structuredClone(cli.audit) }, async writeAuditRecord(value) { cli.audit = structuredClone(value) },
    archived: [], archiveReply: { exitCode: 0, stdout: '{"archived":[]}', stderr: '' }, record: {},
    hold: {}, async readRetractHoldRecord() { return structuredClone(cli.hold) }, async writeRetractHoldRecord(value) { cli.hold = structuredClone(value) },
    async readArchiveRecord() { return structuredClone(cli.record) }, async writeArchiveRecord(value) { cli.record = structuredClone(value) },
    async run({ id, args, env, input }) {
      const key = args.join(' ')
      if (key === 'todo archive --json') { cli.archived.push(id); return cli.archiveReply }
      cli.calls.push(key === READ ? `${key} ${id}` : key)
      if (key.startsWith('todo display history --json')) return cli.fail.has('history') ? { exitCode: cli.historyExit, stdout: '', stderr: 'boom' } : reply(cli.historyReply)
      if (key === 'todo status --json') return cli.fail.has('status') ? { exitCode: 1, stdout: '', stderr: 'boom' } : reply({ schema: 'lattice.todo_status_result.v13', ...cli.focus?.[id] ?? { focus_plan_key: null }, next_ready: (cli.ready[id] ?? []).map(task => ({ plan_key: 'p1', task_id: task })) })
      if (key === READ) return cli.fail.has('read') ? { exitCode: 1, stdout: '', stderr: 'boom' } : cli.fail.has('json') ? { exitCode: 0, stdout: 'nope', stderr: '' } : reply(cli.reads[id])
      cli.runs.push({ id, args, env, input })
      // A store-creating command makes the chart, and Lattice records the creator from LATTICE_SEAT_ID (K5).
      if (!cli.noStore && !cli.charts.includes(id)) { cli.charts.push(id); cli.metas[id] = { ...cli.metas[id], createdBy: env.LATTICE_SEAT_ID } }
      return cli.out
    } }
  const world = { members: roster(['bot-a', 'bot-b']), failMembers: false, effects: 0 }
  const effect = async method => { world.effects++; assert.equal(method, 'members.list'); if (world.failMembers) throw new Error('members down'); return { members: world.members } }
  const logs = []
  const core = createLatticeCore({ cli, now: () => clock.now, log: line => logs.push(line), ...extra })
  return { core, cli, world, clock, logs, effect, count: key => cli.calls.filter(call => call === key || call.startsWith(key + ' ')).length,
    chart: (projectId = 'alpha') => core.chart({ projectId }, effect) }
}
// A page of Lattice's K10 history answer (README L24).
const historyOf = (tasks, extra = {}) => ({ schema: 'lattice.todo_display_history_result.v1', state: 'verified', verified_at: at(59), source: {}, inconsistency: null, dropped_members: [], closed: { trees: 2, tasks: 3 }, tasks, next_cursor: null, ...extra })
const closedTask = (task_id, status, extra = {}) => ({ tree_id: 'p1/' + task_id, plan_key: 'p1', task_id, title: 'T ' + task_id, lane: null, phase_id: 'ph1', parent_task_id: null, design_memo: 'memo ' + task_id, done_condition: null,
  status, done_at: at(30), finished_at: at(30), activity: { changed_at: at(30), started: { at: at(20), agent: 'bot-a' } }, ...extra })
function chartRead({ agent = 'bot-7b140b27', minute = 1, status = 'in-progress' } = {}) {
  return readOf([planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2' }], states: [['t1', status], ['t2', 'pending']],
    deps: [{ from: ref('p1', 't1'), to: ref('p1', 't2') }], events: [ev('plan', 't1', agent, minute), ev('start', 't1', 'bot-a', minute + 1)] })])
}
const READ = 'todo display read --json --open', SOURCE = 'charts source'

test('core: a body without the jobTitle param is asked the old way', async () => {
  const x = rig()
  const old = async (method, params) => { if (params?.jobTitle) throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID' }); return x.effect(method, params) }
  assert.deepEqual((await x.core.chart({ projectId: 'alpha' }, old)).degraded, [])
})

test('core: coordinator = operator file, else 統括 job title; invalid file marks none', async () => {
  const x = rig()
  x.cli.setting = { state: 'absent' }
  x.world.members = roster(['bot-7b140b27', 'bot-a']).map(member => ({ ...member, jobTitleId: member.id === 'bot-a' ? 'general' : 'coordinator' }))
  const flag = async () => (await x.core.charts({}, x.effect)).charts[0].coordinator
  await x.chart()
  assert.equal(await flag(), true)
  x.cli.setting = { state: 'valid', botId: null }
  assert.equal(await flag(), false)
  x.cli.setting = { state: 'invalid', detail: 'BAD_JSON' }
  assert.deepEqual([await flag(), await flag(), x.logs.filter(line => line === 'lattice-coordinator BAD_JSON').length], [false, false, 1])
})

test('cli: coordinator.json is read, never touched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lattice-coordinator-')), cli = createLatticeCli({ stateDir: dir }), file = join(dir, 'coordinator.json')
  assert.deepEqual(await cli.coordinator(), { state: 'absent' })
  for (const [text, expected] of [['{"botId":"bot-a"}', { state: 'valid', botId: 'bot-a' }], ['{"botId":null}', { state: 'valid', botId: null }], ['{}', { state: 'invalid', detail: 'BAD_SHAPE' }], ['x', { state: 'invalid', detail: 'BAD_JSON' }]]) {
    await writeFile(file, text)
    assert.deepEqual([await cli.coordinator(), await readFile(file, 'utf8')], [expected, text])
  }
  await rm(dir, { recursive: true })
})

test('core: snapshot shape, members only for producers and waiters, coordinator flag', async () => {
  const x = rig()
  x.world.members = roster(['bot-a', 'bot-b', 'bot-z'])
  const snapshot = await x.chart()
  assert.deepEqual(Object.keys(snapshot), ['schema', 'epoch', 'version', 'at', 'projectId', 'name', 'createdBy', 'coordinator', 'state', 'verifiedAt', 'degraded', 'members', 'cards', 'edges', 'waits', 'phases', 'externals', 'history', 'focus'])
  assert.deepEqual([snapshot.schema, snapshot.epoch, snapshot.version, snapshot.coordinator, snapshot.degraded], ['bellteam.lattice-chart.v1', x.core.epoch, 1, true, []])
  assert.deepEqual(snapshot.members, [{ botId: 'bot-a', name: 'BOT-A', color: 'sky', avatarVersion: 'v1' }])
  assert.equal(snapshot.waits[0].waiter, null)
  const other = rig(); other.cli.reads.alpha = chartRead({ agent: 'bot-b' })
  assert.equal((await other.chart()).coordinator, false)
})

test('core: a chart name is set by a seat, read beside the store, and a failed name read is degraded and recovers', async () => {
  const x = rig()
  assert.deepEqual([(await x.chart()).name, (await x.chart()).createdBy], [null, 'bot-7b140b27'])
  assert.deepEqual(await x.core.run({ from: 'bot-a', projectId: 'alpha', args: [], input: null, name: 'Lattice組込' }), { exitCode: 0, result: { name: 'Lattice組込' }, stdout: null, stderr: '' })
  assert.deepEqual(x.cli.runs, [], 'naming alone runs no Lattice command')
  const named = await x.chart()
  assert.deepEqual([named.name, named.version, (await x.core.charts({}, x.effect)).charts[0].name], ['Lattice組込', 2, 'Lattice組込'])
  await assert.rejects(x.core.run({ from: 'bot-a', projectId: 'alpha', args: [], input: null }), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE' })
  await assert.rejects(x.core.run({ from: 'bot-a', projectId: 'nochart', args: [], input: null, name: '名前' }), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 })
  assert.deepEqual([x.cli.named.some(([id]) => id === 'nochart'), 'nochart' in x.cli.metas], [false, false], 'a rename of a missing chart writes nothing')
  // A rename drops the kept catalogue row, so the next read lists again.
  x.cli.fail.add('name'); await x.core.run({ from: 'bot-a', projectId: 'alpha', args: [], input: null, name: 'Lattice組込' })
  const failed = await x.chart()
  assert.deepEqual([failed.name, failed.degraded], ['Lattice組込', ['lattice-read']])
  x.cli.fail.delete('name')
  assert.deepEqual((await x.chart()).degraded, [])
})

test('core: a name on a command of an existing chart is ignored; the command that makes the chart names it (Owner 2026-11-28)', async () => {
  const x = rig()
  x.cli.metas.alpha = { name: '元の名前' }
  await x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['status'], input: null, name: 'x' })
  await x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'add'], input: null, name: 'x' })
  assert.deepEqual([x.cli.metas.alpha.name, x.cli.named.some(([id]) => id === 'alpha')], ['元の名前', false], 'a placeholder on an ordinary call renames nothing')
  await x.core.run({ from: 'bot-a', projectId: 'alpha', args: [], input: null, name: '付け直し' })
  assert.equal(x.cli.metas.alpha.name, '付け直し', 'the rename form still renames')
})

test('core: a command word sent as name is refused with nothing written (bug 2026-12-07)', async () => {
  const x = rig()
  x.cli.metas.alpha = { name: '元の名前' }
  for (const [name, args] of [['session-context', []], ['todo', ['show', '--plan', 'p1']]]) {
    const refused = await x.core.run({ from: 'bot-a', projectId: 'alpha', args, input: null, name })
    assert.deepEqual([refused.exitCode, refused.result.code], [1, 'LATTICE_NAME_IS_COMMAND'])
  }
  assert.deepEqual([x.cli.metas.alpha.name, x.cli.named, x.cli.runs], ['元の名前', [], []])
})

test('core: the creator is recorded once and never follows a later plan (Trony finding 2026-11-12)', async () => {
  const x = rig()
  x.cli.charts = []
  await x.core.run({ from: 'bot-7b140b27', projectId: 'bellteam', args: ['plan', 'create'], input: { a: 1 }, name: 'BellTeam開発' })
  assert.deepEqual(x.cli.metas.bellteam, { name: 'BellTeam開発', createdBy: 'bot-7b140b27' }, 'the store-making run records its seat')
  x.cli.reads.bellteam = chartRead({ agent: 'bot-7e777fe5' }); x.cli.tokens.bellteam = 1 // another member's plan now has the earliest event
  await x.core.run({ from: 'bot-7e777fe5', projectId: 'bellteam', args: ['plan', 'create'], input: { a: 2 } })
  await x.core.run({ from: 'bot-7e777fe5', projectId: 'bellteam', args: [], input: null, name: '別の名前' })
  const chart = await x.chart('bellteam')
  assert.deepEqual([chart.createdBy, chart.coordinator, chart.name], ['bot-7b140b27', true, '別の名前'], 'renaming a claimed chart keeps its creator')
  // A chart Lattice has no creator for: the earliest event; naming never claims it (the creator is Lattice's, K4; old ones came by the a102 migration).
  const old = rig(); old.cli.reads.alpha = chartRead({ agent: 'bot-7e777fe5' })
  assert.equal((await old.chart()).createdBy, 'bot-7e777fe5')
  await old.core.run({ from: 'bot-7b140b27', projectId: 'alpha', args: [], input: null, name: 'BellTeam開発' }); old.cli.tokens.alpha = 2
  assert.deepEqual([(await old.chart()).createdBy, (await old.chart()).coordinator, (await old.chart()).name], ['bot-7e777fe5', false, 'BellTeam開発'])
})

test('core: memo follows the token, runs and the roster; no time ceiling (task a95)', async () => {
  const x = rig()
  assert.equal((await x.chart()).version, 1)
  await x.chart()
  assert.deepEqual([x.count(READ), x.count(SOURCE), x.world.effects], [1, 2, 2])
  x.cli.tokens.alpha = 2
  assert.equal((await x.chart()).version, 1)
  assert.equal(x.count(READ), 2)
  x.clock.now += 3_600_000; await x.chart()
  assert.equal(x.count(READ), 2, 'an unchanged token is never re-read for age')
  await x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'], input: null })
  await x.chart()
  assert.equal(x.count(READ), 3)
  x.cli.fail.add('source'); await x.chart()
  assert.equal(x.count(READ), 4)
  x.cli.fail.clear(); await x.chart()
  await x.chart()
  assert.equal(x.count(READ), 5)
  // A roster change alone re-projects the kept read: new member name, no CLI read.
  x.world.members = x.world.members.map(member => ({ ...member, name: member.id === 'bot-a' ? 'Renamed' : member.name }))
  const renamed = await x.chart()
  assert.deepEqual([renamed.members[0].name, renamed.version, x.count(READ)], ['Renamed', 2, 5])
  x.world.failMembers = true
  assert.deepEqual([(await x.chart()).degraded, x.count(READ)], [['members'], 5])
})

test('core: a chart waiting on another chart re-reads when that chart changes, not on a timer (task a95)', async () => {
  const x = rig()
  x.cli.reads.alpha = readOf([planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']], events: [ev('plan', 't1', 'bot-7b140b27', 1)],
    scoped: [{ kind: 'cross_plan_dependency', event_digest: 'e1', payload: { from: { project_id: 'other', plan_key: 'q', task_id: 'x' }, to: { project_id: 'alpha', plan_key: 'p1', task_id: 't1' } } }] })],
    { connections: [{ plan_key: 'p1', task_id: 't1', connections: [{ kind: 'task', ref: 'other/q/x', state: 'open', reason: 'r', since: at(1) }] }],
      external_tasks: [{ project_id: 'other', plan_key: 'q', task_id: 'x', status: 'in_progress', finished: false, reason: null, trigger: null }] })
  x.cli.charts.push('other'); x.cli.tokens.other = 1; x.cli.reads.other = chartRead()
  const alphaReads = () => x.cli.calls.filter(call => call === READ + ' alpha').length
  await x.chart('other')
  assert.deepEqual((await x.chart()).externals.map(item => [item.projectId, item.title]), [['other', null]])
  assert.equal((await x.chart()).externals[0].chartName, null, 'no other memo title in the projection yet')
  assert.equal(alphaReads(), 2, 'the first token had no externals yet, so the second sync reads once more')
  await x.chart(); x.clock.now += 3_600_000; await x.chart()
  assert.equal(alphaReads(), 2, 'stable while neither chart moves')
  x.cli.tokens.other = 2; await x.chart()
  assert.equal(alphaReads(), 3, "the other chart's source moved")
  await x.core.run({ from: 'bot-a', projectId: 'other', args: [], input: null, name: 'Other' }); x.cli.tokens.other = 3; await x.chart('other')
  const reprojected = await x.chart()
  assert.deepEqual([alphaReads(), reprojected.externals[0].chartName], [4, 'Other'], "the other chart's source moved; its new memo name rides along")
  x.cli.reads.other = chartRead({ status: 'done' }); x.clock.now += 1; await x.core.run({ from: 'bot-a', projectId: 'other', args: ['todo', 'start'], input: null }); await x.chart('other')
  await x.chart()
  assert.equal(alphaReads(), 4, "the other chart's memo version alone re-projects, no read (production 2026-11-14)")
  await x.chart('other'); await x.chart()
  assert.equal(alphaReads(), 4)
})

test('core: one source process per round also answers for the external predecessors; a list needs none (incident 2026-11-26)', async () => {
  const x = rig()
  x.cli.reads.alpha = readOf([planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']], events: [ev('plan', 't1', 'bot-7b140b27', 1)],
    scoped: [{ kind: 'cross_plan_dependency', event_digest: 'e1', payload: { from: { project_id: 'other', plan_key: 'q', task_id: 'x' }, to: { project_id: 'alpha', plan_key: 'p1', task_id: 't1' } } }] })],
    { connections: [{ plan_key: 'p1', task_id: 't1', connections: [{ kind: 'task', ref: 'other/q/x', state: 'open', reason: 'r', since: at(1) }] }],
      external_tasks: [{ project_id: 'other', plan_key: 'q', task_id: 'x', status: 'in_progress', finished: false, reason: null, trigger: null }] })
  x.cli.charts.push('other'); x.cli.tokens.other = 1; x.cli.reads.other = chartRead()
  await x.chart(); await x.chart()
  x.cli.calls.length = 0
  await x.core.refresh({ projectIds: ['alpha'] }, x.effect)
  assert.deepEqual(x.cli.calls.filter(call => call.startsWith(SOURCE)), [SOURCE + ' alpha,other'], 'one process for the chart and its external')
  await x.chart('other')
  x.cli.calls.length = 0
  await x.core.charts({}, x.effect)
  assert.deepEqual(x.cli.calls.filter(call => call.startsWith(SOURCE)), [], 'the list already holds every token (K1)')
})

test('core: an external predecessor on a chart that is gone is a stable part of the token, not a probe failure (live Z201 2026-11-26)', async () => {
  const x = rig()
  x.cli.reads.alpha = readOf([planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']], events: [ev('plan', 't1', 'bot-7b140b27', 1)],
    scoped: [{ kind: 'cross_plan_dependency', event_digest: 'e1', payload: { from: { project_id: 'gone', plan_key: 'q', task_id: 'x' }, to: { project_id: 'alpha', plan_key: 'p1', task_id: 't1' } } }] })],
    { connections: [{ plan_key: 'p1', task_id: 't1', connections: [{ kind: 'task', ref: 'gone/q/x', state: 'open', reason: 'r', since: at(1) }] }],
      external_tasks: [] })
  const reads = () => x.count(READ), probes = () => x.cli.calls.filter(call => call.startsWith(SOURCE) && call.includes('gone'))
  await x.chart(); await x.chart()
  assert.equal(reads(), 2, 'the first token had no externals yet')
  x.cli.calls.length = 0
  x.clock.now += 60_000; await x.core.charts({}, x.effect)
  x.clock.now += 60_000; await x.core.refresh({ projectIds: ['alpha'] }, x.effect)
  x.clock.now += 60_000; await x.chart()
  assert.deepEqual([reads(), probes()], [0, [SOURCE + ' alpha,gone', SOURCE + ' alpha,gone']], 'nothing moved: no read; the list knows every chart (K1); the round and chart each ask once for both')
  x.cli.fail.add('source'); x.clock.now += 60_000; await x.chart()
  assert.equal(reads(), 1, 'a failed probe is unknown: read')
  x.cli.fail.clear(); x.cli.charts.push('gone'); x.cli.tokens.gone = 1; x.clock.now += 60_000; await x.chart()
  assert.equal(reads(), 2, 'the chart came back: its source moved the token')
  x.clock.now += 60_000; await x.chart()
  assert.equal(reads(), 2)
})

test('core: a live round and a list keep a chart read inside its gap, max(10 s, 4 x the read); chart and nudge reads are never held (incident 2026-11-26)', async () => {
  const x = rig({ firstNudgeMs: 0 })
  const run = x.cli.run
  x.cli.run = async call => { if (call.args.join(' ') === READ) x.clock.now += 5000; return run(call) } // each display read takes 5 s -> gap 20 s
  const refresh = () => x.core.refresh({ projectIds: ['alpha'] }, x.effect)
  const reads = () => x.count(READ)
  await refresh()
  x.cli.reads.alpha = chartRead({ status: 'done' }); x.cli.tokens.alpha = 2
  assert.deepEqual([(await refresh()).snapshots, reads()], [[], 1], 'inside the gap the kept memo is served')
  await x.core.charts({}, x.effect)
  assert.equal(reads(), 1, 'a list is held too')
  x.clock.now += 19_999
  await refresh()
  assert.equal(reads(), 1)
  x.clock.now += 1
  assert.deepEqual([(await refresh()).snapshots.map(s => s.cards[0].state), reads()], [['done'], 2], 'the first tick after the gap reads once')
  x.cli.tokens.alpha = 3
  await x.chart()
  assert.equal(reads(), 3, 'an app opening the chart always reads')
  x.cli.tokens.alpha = 4; x.clock.now += 1000 // still inside the gap
  await x.core.nudge({ projectIds: ['alpha'] }, x.effect)
  assert.equal(reads(), 4, 'the nudge sweep is not held')
})

test('core: cold lists return while projections are blocked and share one pooled refresh', async () => {
  // The 30 s first-list wait is not what is proved here: only that a blocked list answers 503 after it.
  const x = rig({ firstListWaitMs: 100 })
  x.cli.charts = Array.from({ length: 40 }, (_, i) => `c${i}`)
  for (const id of x.cli.charts) { x.cli.reads[id] = chartRead({ agent: 'bot-a' }); x.cli.tokens[id] = 1 }
  x.cli.metas.c7 = { name: 'Coordinator chart', createdBy: 'bot-7b140b27' }

  const run = x.cli.run, started = []
  let release
  const blocked = new Promise(resolve => { release = resolve })
  x.cli.run = async call => {
    if (call.args.join(' ') === READ) {
      started.push(call.id)
      await blocked
    }
    return run(call)
  }

  const list = () => x.core.charts({}, x.effect)
  await Promise.all([assert.rejects(list(), { status: 503 }), assert.rejects(list(), { status: 503 })])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(started[0], 'c7', 'coordinator first')
  assert.equal(started.length, 16, 'the pool, not one chart at a time, and no second background scan')
  assert.equal(new Set(started).size, 16)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(started.length, 40)
  assert.equal(new Set(started).size, 40)
  const warmed = await list()
  assert.equal(warmed.charts.length, 40)
  assert.deepEqual([warmed.charts[0].projectId, warmed.charts[0].state, warmed.charts[0].counts.total], ['c7', 'verified', 2])
  assert.equal(warmed.charts[0].epoch, x.core.epoch)
})

test('core: version moves only when the projected content changes; refresh returns each change once', async () => {
  const x = rig()
  const refresh = async () => (await x.core.refresh({ projectIds: ['alpha', 'nope'] }, x.effect))
  const first = await refresh()
  assert.deepEqual([first.snapshots.map(s => [s.projectId, s.version]), first.nextRefreshMs], [[['alpha', 1]], 2000])
  const quiet1 = await refresh()
  assert.deepEqual([quiet1.snapshots, quiet1.nextRefreshMs], [[], 10_000], 'F22: nothing moved -> back off')
  x.cli.tokens.alpha = 2
  const quiet2 = await refresh()
  assert.deepEqual([quiet2.snapshots, quiet2.nextRefreshMs], [[], 30_000])
  x.cli.reads.alpha = chartRead({ status: 'done' }); x.cli.tokens.alpha = 3
  x.clock.now += 10_000
  const changed = await refresh()
  assert.deepEqual(changed.snapshots.map(s => [s.version, s.cards[0].state]), [[2, 'done']])
  assert.equal(changed.nextRefreshMs, 2000, 'a change returns the interval to 2 s')
  await x.chart()
  x.cli.reads.alpha = chartRead({ status: 'blocked' }); x.cli.tokens.alpha = 4
  await x.chart()
  assert.equal((await refresh()).snapshots[0].version, 3)
})

test('core: a failed read keeps the snapshot, shows lattice-read, logs one code line, and recovers', async () => {
  const x = rig()
  const good = await x.chart()
  x.cli.fail.add('read'); x.cli.tokens.alpha = 2
  const kept = await x.chart()
  assert.deepEqual([kept.degraded, kept.cards, kept.version], [['lattice-read'], good.cards, 2])
  await x.chart(); await x.chart()
  assert.deepEqual(x.logs, ['lattice-read alpha LATTICE_CLI_EXIT_1'])
  assert.equal(JSON.stringify(kept).includes('LATTICE_CLI'), false)
  x.cli.fail.clear()
  const back = await x.chart()
  assert.deepEqual([back.degraded, back.version, back.cards], [[], 3, good.cards])
  x.cli.fail.add('json'); x.cli.tokens.alpha = 5
  await x.chart()
  assert.deepEqual(x.logs.at(-1), 'lattice-read alpha LATTICE_CLI_BAD_JSON')
})

test('s6: an open read v2 carries next_ready, so no todo status process is spawned; a verified read without it falls back; an unverified store asks nothing', async () => {
  const x = rig()
  const states = chart => chart.cards.map(card => card.state)
  x.cli.reads.alpha = { ...chartRead({ status: 'done' }), schema: 'lattice.todo_display_open_result.v2', next_ready: [{ plan_key: 'p1', task_id: 't2' }] }
  assert.deepEqual(states(await x.chart()), ['done', 'ready'], "the read's own next_ready makes it ready")
  assert.equal(x.cli.calls.includes('todo status --json'), false, 'no second process per chart read')
  // A failed status read cannot matter when the read answered: it is not called.
  x.cli.fail.add('status'); x.cli.tokens.alpha = 2
  x.cli.reads.alpha = { ...x.cli.reads.alpha, next_ready: [] }
  const empty = await x.chart()
  assert.deepEqual([empty.degraded, states(empty)], [[], ['done', 'pending']], 'an empty next_ready is an answer: nothing is ready')
  // An older Lattice (no next_ready on a verified read) is asked with todo status, as before s6.
  x.cli.fail.clear(); x.cli.ready.alpha = ['t2']; x.cli.tokens.alpha = 3
  x.cli.reads.alpha = chartRead({ status: 'done' })
  assert.deepEqual(states(await x.chart()), ['done', 'ready'])
  assert.equal(x.cli.calls.includes('todo status --json'), true, 'the fallback asks todo status')
})

test("core: a card is ready only when Lattice's status lists it (K9, a448); a failed status read of a verified chart is a failed read", async () => {
  const x = rig()
  const states = chart => chart.cards.map(card => card.state)
  // t2 has every predecessor done in the read, but Lattice does not list it (a held edge or phase gate the projection cannot see).
  x.cli.reads.alpha = chartRead({ status: 'done' })
  assert.deepEqual(states(await x.chart()), ['done', 'pending'], 'predecessors done is not enough: Lattice decides')
  x.cli.ready.alpha = ['t2']; x.cli.tokens.alpha = 2
  assert.deepEqual(states(await x.chart()), ['done', 'ready'], "Lattice's next_ready makes it ready")
  x.cli.fail.add('status'); x.cli.tokens.alpha = 3
  const kept = await x.chart()
  assert.deepEqual([kept.degraded, states(kept), x.logs], [['lattice-read'], ['done', 'ready'], ['lattice-read alpha LATTICE_CLI_EXIT_1']], 'the last good snapshot stays, degraded, one log line')
  x.cli.fail.clear()
  const back = await x.chart()
  assert.deepEqual([back.degraded, states(back)], [[], ['done', 'ready']], 'the next call reads again')
  // No Lattice answer for a store that is not verified: the status result is not used, nothing is ready.
  x.cli.reads.alpha = { ...chartRead({ status: 'done' }), state: 'last_verified' }; x.cli.ready.alpha = ['t2']; x.cli.tokens.alpha = 4
  assert.deepEqual(states(await x.chart()), ['done', 'pending'])
})

test('core: history reads one page on demand, never keeps it, and tells a refused cursor from a failed read (a457)', async () => {
  const x = rig()
  x.cli.reads.alpha = { ...chartRead(), closed: { trees: 2, tasks: 3 } }
  const snapshot = await x.chart()
  assert.deepEqual(snapshot.history, { closed: 3 }, 'the snapshot says how many finished cards the closed trees hold; they are not in cards')
  const before = x.cli.calls.length
  x.cli.historyReply = historyOf([closedTask('a', 'done', { lane: 'bot-b' }), closedTask('b', 'retired')], { next_cursor: 'h1.abc' })
  const page = await x.core.history({ projectId: 'alpha', before: null, limit: 2 }, x.effect)
  assert.deepEqual([page.schema, page.projectId, page.state, page.closed, page.next], ['bellteam.lattice-history.v1', 'alpha', 'verified', 3, 'h1.abc'])
  assert.deepEqual(page.cards.map(card => [card.id, card.producer, card.archived]), [['p1/a', 'bot-b', true], ['p1/b', 'bot-a', true]])
  assert.deepEqual(page.members.map(member => member.name), ['BOT-A', 'BOT-B'])
  await x.core.history({ projectId: 'alpha', before: 'h1.abc', limit: 50 }, x.effect)
  assert.deepEqual(x.cli.calls.slice(before), ['todo display history --json --limit 2', 'todo display history --json --limit 50 --before h1.abc'], 'the page and the cursor go to Lattice as given')
  assert.equal(JSON.stringify(await x.chart()).includes('memo a'), false, 'a closed card never sits in the memo')
  x.cli.fail.add('history'); x.cli.historyExit = 2
  await assert.rejects(x.core.history({ projectId: 'alpha', before: 'h1.bad', limit: 5 }, x.effect), { code: 'LATTICE_INVALID', status: 400 })
  x.cli.historyExit = 1
  await assert.rejects(x.core.history({ projectId: 'alpha', before: null, limit: 5 }, x.effect), { code: 'LATTICE_CLI_EXIT_1', status: 503 })
  x.cli.fail.clear()
  await assert.rejects(x.core.history({ projectId: 'nope', before: null, limit: 5 }, x.effect), { code: 'LATTICE_CHART_NOT_FOUND' })
})

test('core: a chart that was never readable is unavailable, empty and degraded', async () => {
  const x = rig()
  x.cli.fail.add('read')
  const snapshot = await x.chart()
  assert.deepEqual([snapshot.state, snapshot.cards, snapshot.members, snapshot.degraded, snapshot.coordinator], ['unavailable', [], [], ['lattice-read'], false])
  const timeout = rig()
  timeout.cli.run = async () => ({ exitCode: null, stdout: '', stderr: 'LATTICE_CLI_TIMEOUT' })
  timeout.cli.record = { alpha: { at: at(1) } }
  await timeout.chart()
  assert.deepEqual(timeout.logs, ['lattice-read alpha LATTICE_CLI_TIMEOUT'])
})

test('core: a seat write killed without an exit code fails as unknown, never as a refusal; a read keeps its answer', async () => {
  const x = rig()
  x.cli.run = async () => ({ exitCode: null, stdout: '', stderr: 'LATTICE_CLI_TIMEOUT' })
  const run = args => x.core.run({ from: 'bot-a', projectId: 'alpha', args, input: null }, x.effect)
  await assert.rejects(run(['todo', 'note', '--plan', 'p1', '--task', 't1', '--message', 'm']), { code: 'LATTICE_CLI_TIMEOUT' })
  assert.equal((await run(['status'])).exitCode, null)
})

test('core: a failed roster read keeps the last roster and reports members', async () => {
  const x = rig()
  assert.equal((await x.chart()).members.length, 1)
  x.world.failMembers = true; x.cli.tokens.alpha = 2
  const kept = await x.chart()
  assert.deepEqual([kept.degraded, kept.members.length], [['members'], 1])
  x.world.failMembers = false; x.cli.tokens.alpha = 3
  assert.deepEqual((await x.chart()).degraded, [])
  const none = rig(); none.world.failMembers = true
  assert.deepEqual([(await none.chart()).members, none.world.effects], [[], 1])
})

test('core: chart of an unknown id is not found; refresh skips it', async () => {
  const x = rig()
  await assert.rejects(x.chart('nope'), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 })
  assert.deepEqual((await x.core.refresh({ projectIds: ['nope'] }, x.effect)).snapshots, [])
})

test('core: charts lists every chart, coordinator first then newest update', async () => {
  const x = rig()
  x.cli.charts = ['gamma', 'beta', 'alpha', 'empty']
  Object.assign(x.cli.reads, { alpha: chartRead({ minute: 1 }), beta: chartRead({ agent: 'bot-b', minute: 20 }), gamma: chartRead({ agent: 'bot-b', minute: 10 }), empty: readOf([]) })
  Object.assign(x.cli.tokens, { beta: 1, gamma: 1, empty: 1 })
  await Promise.all(x.cli.charts.map(id => x.chart(id)))
  x.world.effects = 0
  const list = await x.core.charts({}, x.effect)
  assert.deepEqual([list.schema, list.charts.map(chart => chart.projectId)], ['bellteam.lattice-charts.v1', ['alpha', 'beta', 'gamma', 'empty']])
  assert.deepEqual(list.charts[0], { projectId: 'alpha', name: null, coordinator: true, createdBy: 'bot-7b140b27', epoch: x.core.epoch, version: 1, counts: { total: 2, done: 0, working: 1, waiting: 1, blocked: 0, connections: 0 },
    activeMembers: ['bot-a'], updatedAt: at(2), state: 'verified' })
  assert.equal(x.world.effects, 1)
  x.cli.charts = ['alpha']; await x.core.charts({}, x.effect)
  assert.equal((await x.core.charts({}, x.effect)).charts.length, 1)
})

test('core: a read-only seat run on an existing chart skips the chart lock; on a missing chart it keeps it (README L3)', async () => {
  const x = rig()
  let release
  const slowRun = x.cli.run
  x.cli.run = async params => params.args[0] === 'todo' && params.args[1] === 'start' ? new Promise(resolve => { release = () => resolve(x.cli.out) }) : slowRun(params)
  const order = []
  const write = x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'], input: null }).then(() => order.push('write'))
  await new Promise(resolve => setImmediate(resolve))
  await x.core.run({ from: 'bot-b', projectId: 'alpha', args: ['status'], input: null }).then(() => order.push('read'))
  release(); await write
  assert.deepEqual(order, ['read', 'write'])
  // A read on a missing chart takes the locked path (Lattice answers it; nothing is made by BellTeam).
  await x.core.run({ from: 'bot-b', projectId: 'fresh', args: ['status'], input: null })
  assert.deepEqual(x.cli.runs.at(-1).id, 'fresh')
})

test('core: run passes the seat id, parses JSON, falls back to stdout, and refuses before creating anything', async () => {
  const x = rig()
  const run = (args, input = null, projectId = 'fresh') => x.core.run({ from: 'bot-a', projectId, args, input })
  assert.deepEqual(await run(['session-context']), { exitCode: 0, result: { ok: true }, stdout: null, stderr: '' })
  assert.deepEqual([x.cli.runs[0].env, x.cli.runs[0].id], [{ LATTICE_SEAT_ID: 'bot-a' }, 'fresh'])
  x.cli.out = { exitCode: 2, stdout: 'x'.repeat(100000), stderr: 'bad' }
  const text = await run(['help'])
  assert.deepEqual([text.exitCode, text.result, text.stdout.length, text.stderr], [2, null, 65536, 'bad'])
  const refusal = { schema: 'lattice.cli_error.v2', code: 'DESIGN_MEMO_REQUIRED', detail: { pointer: '/tasks/0/design_memo', next_action: 'lattice plan create --json' } }
  x.cli.out = { exitCode: 1, stdout: '', stderr: JSON.stringify(refusal) }
  const refused = await run(['plan', 'create', '--json'], { a: 1 })
  assert.deepEqual([refused.result, refused.stderr], [refusal, ''], 'a refusal on stderr is the result, and is not repeated as stderr (C7)')
  x.cli.out = { exitCode: 1, stdout: 'Usage', stderr: JSON.stringify(refusal) }
  assert.deepEqual([(await run(['help'])).result, (await run(['help'])).stdout], [null, 'Usage'], 'stdout text wins over stderr')
  x.cli.out = { exitCode: 0, stdout: 'null', stderr: '' }
  assert.deepEqual(await run(['status']), { exitCode: 0, result: null, stdout: null, stderr: '' }, 'JSON null on stdout is a parsed result')
  x.cli.out = { exitCode: 1, stdout: 'null', stderr: JSON.stringify(refusal) }
  assert.deepEqual([(await run(['status'])).result, (await run(['status'])).stdout], [null, null], 'JSON null on stdout wins over stderr')
  x.cli.out = { exitCode: 1, stdout: '', stderr: 'plain text' }
  assert.deepEqual(await run(['status']), { exitCode: 1, result: null, stdout: '', stderr: 'plain text' }, 'non-JSON stderr is not a result')
  const before = x.cli.runs.length
  await assert.rejects(run(['setup'], null, 'other'), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE', status: 400 })
  await assert.rejects(run(['plan', 'create', '--input', 'f'], { a: 1 }, 'other'), { code: 'LATTICE_INPUT_CONFLICT' })
  assert.deepEqual([x.cli.runs.length, x.cli.charts.includes('other')], [before, false], 'refused before anything reached Lattice')
  await run(['plan', 'create'], { a: 1 })
  assert.deepEqual(x.cli.runs.at(-1).input, { a: 1 })
})

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'lattice-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin.mjs')
  await writeFile(bin, `import { readFileSync, statSync, existsSync } from 'node:fs'
const argv = process.argv.slice(2), i = argv.indexOf('--input')
console.log(JSON.stringify({ argv, env: process.env, cwd: process.cwd(), input: i < 0 ? null : JSON.parse(readFileSync(argv[i + 1], 'utf8')),
  mode: i < 0 ? null : statSync(argv[i + 1]).mode & 0o777 }))
if (argv[0] === 'help') console.error('e'.repeat(70000))`)
  return { root, bin, chartsRoot: join(root, 'charts'), home: join(root, 'home') }
}

test('cli: a seat run goes to Lattice by project id (K8) with exactly the agreed env, then removes the input file', async t => {
  const { bin, chartsRoot, home } = await scratch(t)
  const cli = createLatticeCli({ bin, chartsRoot, home })
  const plain = await cli.run({ id: 'alpha', args: ['todo', 'start'], env: { LATTICE_SEAT_ID: 'bot-a' } })
  const out = JSON.parse(plain.stdout)
  assert.deepEqual([plain.exitCode, plain.stderr, out.argv, out.cwd], [0, '', ['todo', 'start'], home], 'cwd is Lattice HOME, never a chart path')
  assert.deepEqual(out.env, { PATH: process.env.PATH, HOME: home, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_CHARTS_ROOT: chartsRoot, GIT_CONFIG_NOSYSTEM: '1', LATTICE_PROJECT_ID: 'alpha', LATTICE_SEAT_ID: 'bot-a' })
  const withInput = JSON.parse((await cli.run({ id: 'alpha', args: ['plan', 'create'], input: { title: '日本語' } })).stdout)
  assert.deepEqual([withInput.argv[0], withInput.argv[1], withInput.argv[2], withInput.input, withInput.mode], ['plan', 'create', '--input', { title: '日本語' }, 0o600])
  assert.equal(existsSync(withInput.argv[3]), false)
  assert.equal((await cli.run({ id: 'alpha', args: ['help'] })).stderr.length, 64 * 1024)
  await assert.rejects(cli.run({ id: '../x', args: ['status'] }), { code: 'LATTICE_PROJECT_INVALID' })
  assert.equal(existsSync(chartsRoot), false, 'BellTeam makes nothing under the charts root')
})

test('cli: host calls go through the contract only (K1 list, K2 sources, K4 chart set, K7 repo)', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lattice-home-')); t.after(() => rm(home, { recursive: true, force: true }))
  const answers = {
    'charts list --json': { schema: 'lattice.charts_list_result.v1', charts: [{ project_id: 'alpha', name: '工程表', created_by: 'bot-a', created_at: 'x', source: 's1' },
      { project_id: 'beta', name: '\u0007', created_by: null, source: null }, { project_id: '../bad', name: 'x', source: 's' }], findings: [] },
    'charts source --project alpha --project nope --json': { charts: { alpha: 's1', nope: null } },
    'charts source --project alpha --json': { charts: { alpha: 's1' } },
    'chart set --name 新しい名前 --json': { project_id: 'alpha', name: '新しい名前', created_by: 'bot-a' },
    'chart set --no-code-lane approval-box,x --json': { no_code_lanes: ['approval-box', 'x'], unchanged: false },
    'chart repo bind --url u --branch main --json': { status: 'bound' }, 'chart repo sync --json': { status: 'synced', tip: 't' } }
  // Answer by the child's own args: the re-read after setName (README L6a) spawns in the background, so calls.at(-1) may be another child.
  const spawned = fakeSpawn((child, args) => {
    const key = args.slice(1).join(' ')
    if (answers[key]) child.stdout.emit('data', Buffer.from(JSON.stringify(answers[key]))); else child.stderr.emit('data', Buffer.from('nope'))
    child.emit('close', answers[key] ? 0 : 1)
  })
  const cli = createLatticeCli({ bin: '/x/lattice.mjs', chartsRoot: '/charts', home, spawnImpl: spawned.impl })
  assert.deepEqual(await cli.list(), [{ id: 'alpha', name: '工程表', createdBy: 'bot-a', source: 's1' }, { id: 'beta', name: null, createdBy: null, source: null }])
  assert.deepEqual([...await cli.sources(['alpha', 'nope', '../x'])], [['alpha', 's1'], ['nope', null]])
  assert.deepEqual([await cli.exists('alpha'), await cli.exists('../x')], [true, false])
  await cli.setName('alpha', '新しい名前', 'bot-b')
  const named = spawned.calls.find(call => call.args.includes('set'))
  assert.deepEqual([named.options.env.LATTICE_PROJECT_ID, named.options.env.LATTICE_SEAT_ID, named.options.cwd], ['alpha', 'bot-b', home])
  assert.deepEqual([(await cli.repoBind('bellteam', 'u', 'main')).status, (await cli.repoSync('bellteam')).status], ['bound', 'synced'])
  assert.deepEqual((await cli.setNoCodeLanes('bellteam', ['approval-box', 'x'])).no_code_lanes, ['approval-box', 'x'])
  await assert.rejects(cli.repoSync('nochart').then(() => cli.setName('alpha', 'x', 'y')), { code: 'LATTICE_CLI_EXIT_1' })
  assert.equal(spawned.calls.every(call => call.options.env.LATTICE_CHARTS_ROOT === '/charts' && !('cwd' in call.options && call.options.cwd.startsWith('/charts'))), true)
})

test('cli: the filing record lives in BellTeam state; the one-time move takes names and the old record out of Lattice\'s root (a102)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-migrate-')); t.after(() => rm(root, { recursive: true, force: true }))
  const chartsRoot = join(root, 'charts'), stateDir = join(root, 'state'), home = join(root, 'home')
  await mkdir(join(chartsRoot, 'alpha'), { recursive: true }); await mkdir(join(chartsRoot, 'beta'), { recursive: true })
  await writeFile(join(chartsRoot, 'alpha', '.bellteam-chart.json'), JSON.stringify({ name: '工程表', createdBy: 'bot-a' }))
  await writeFile(join(chartsRoot, '.bellteam-owner-decisions.json'), JSON.stringify({ 'alpha / p/t': { decisionId: 'K-ABCD', status: 'open' } }))
  const spawned = fakeSpawn(child => { child.stdout.emit('data', Buffer.from('{"ok":true}')); child.emit('close', 0) })
  const cli = createLatticeCli({ bin: '/x', chartsRoot, stateDir, home, spawnImpl: spawned.impl })
  assert.deepEqual(await cli.migrateLegacy([{ id: 'alpha', name: null, createdBy: null }, { id: 'beta', name: 'B', createdBy: 'bot-c' }]), { names: 1, record: true })
  assert.deepEqual(spawned.calls[0].args.slice(1), ['chart', 'set', '--name', '工程表', '--created-by', 'bot-a', '--json'])
  assert.deepEqual([existsSync(join(chartsRoot, 'alpha', '.bellteam-chart.json')), existsSync(join(chartsRoot, '.bellteam-owner-decisions.json'))], [false, false])
  assert.deepEqual(await cli.readOwnerRecord(), { 'alpha / p/t': { decisionId: 'K-ABCD', status: 'open' } })
  assert.deepEqual(await cli.migrateLegacy([{ id: 'alpha', name: '工程表', createdBy: 'bot-a' }]), { names: 0, record: false }, 'a second run moves nothing')
  // An unnamed chart whose old sidecar holds only the creator: the creator moves, no name is made up.
  await mkdir(join(chartsRoot, 'gamma')); await writeFile(join(chartsRoot, 'gamma', '.bellteam-chart.json'), JSON.stringify({ createdBy: 'bot-g' }))
  assert.deepEqual(await cli.migrateLegacy([{ id: 'gamma', name: null, createdBy: null }]), { names: 1, record: false })
  const creatorOnly = spawned.calls.at(-1)
  assert.deepEqual([creatorOnly.args.slice(1), creatorOnly.options.env.LATTICE_PROJECT_ID], [['chart', 'set', '--created-by', 'bot-g', '--json'], 'gamma'])
  assert.equal(existsSync(join(chartsRoot, 'gamma', '.bellteam-chart.json')), false)
  await cli.writeOwnerRecord({ x: 1 }); assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'owner-decisions.json'), 'utf8')), { x: 1 })
})
test('cli: allowlist and input conflict', async t => {
  const { bin, chartsRoot, home } = await scratch(t)
  const cli = createLatticeCli({ bin, chartsRoot, home })
  for (const command of ['plan', 'todo', 'status', 'session-context', 'help', '--help', '--version']) assert.equal((await cli.run({ id: 'alpha', args: [command] })).exitCode, 0)
  for (const args of [['setup'], ['hooks', 'install'], ['dashboard'], ['run'], ['sensor'], ['bridge'], [], ['PLAN'], ['--input', 'x']]) {
    await assert.rejects(cli.run({ id: 'alpha', args }), error => error.code === 'LATTICE_COMMAND_NOT_SEAT_SURFACE' && error.status === 400 && /plan, todo, status/u.test(error.detail))
  }
  await assert.rejects(cli.run({ id: 'alpha', args: ['plan', 'create', '--input', 'x'], input: {} }), { code: 'LATTICE_INPUT_CONFLICT' })
  // SEC-173 (d): a seat never names a file of the server; inline input and plain flags still pass.
  assert.throws(() => checkSeatArgs(['todo', 'block']), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE' })
  checkSeatArgs(['todo', 'unblock'])
  checkSeatArgs(['todo', 'blockers'])
  for (const verb of ['export', 'remove', 'restore']) assert.throws(() => checkSeatArgs(['todo', 'archive', verb, '--plan', 'p']), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE' })
  checkSeatArgs(['todo', 'archive']); checkSeatArgs(['todo', 'archive', 'list'])
  const ok = (args, input = null) => assert.doesNotThrow(() => checkSeatArgs(args, input))
  const refusedFile = (args, input = null) => assert.throws(() => checkSeatArgs(args, input), error => error.code === 'LATTICE_COMMAND_NOT_SEAT_SURFACE' && error.status === 400 && /file flag/u.test(error.detail))
  ok(['session-context']); ok(['todo', 'note', '--plan', 'p', '--task', 't', '--message', 'text']); ok(['plan', 'backchain', '--json'], { steps: [] })
  ok(['todo', 'structure', 'realize', '--plan', 'p', '--task', 't', '--realized', '@input'], { a: 1 })
  refusedFile(['todo', 'done', '--plan', 'p', '--task', 't', '--evidence', '/etc/passwd']); refusedFile(['todo', 'done', '--plan', 'p', '--task', 't', '--test-result', '/x'])
  refusedFile(['todo', 'structure', 'realize', '--realized', '/etc/passwd']); refusedFile(['todo', 'structure', 'realize', '--realized=/etc/passwd'])
  refusedFile(['plan', 'create', '--input=/etc/passwd']); refusedFile(['plan', 'create', '--input', '/etc/passwd']); refusedFile(['plan', 'compile', '--request', '/etc/passwd'])
  refusedFile(['todo', 'structure', 'realize', '--realized', '@input', '--evidence', '/etc/passwd'], { a: 1 })
  await assert.rejects(cli.run({ id: 'alpha', args: ['plan', 'create', '--input', 'x'] }), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE' }) // was passed through to Lattice before SEC-173 (d)
})

function fakeSpawn(behave) {
  const calls = []
  const impl = (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), killed: [], kill(signal) { this.killed.push(signal) } })
    calls.push({ command, args, options, child })
    setImmediate(() => behave(child, args))
    return child
  }
  return { impl, calls }
}

// A real chart dir for spawn-only tests: run() refuses a missing or linked chart dir before it spawns.
// Every CLI under test gets its own temp home and state dir: the defaults are /srv/bellteam paths a bare runner cannot create.
const tempDirs = async t => { const root = await mkdtemp(join(tmpdir(), 'lattice-dirs-')); t.after(() => rm(root, { recursive: true, force: true })); return { home: join(root, 'home'), stateDir: join(root, 'state') } }
const chartsWithAlpha = async t => { const root = await mkdtemp(join(tmpdir(), 'lattice-charts-')); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(join(root, 'alpha')); return root }

test('cli: a token already learned is held for 60 s with no process, a write forgets it, and each run is counted by caller (L4d)', async t => {
  const rows = { charts: [{ project_id: 'alpha', name: 'A', source: 's1' }, { project_id: 'beta', name: 'B', source: null }] }
  let during
  const spawn = fakeSpawn((child, args) => {
    const key = args.slice(1, 3).join(' ')
    if (key === 'todo note') during = cli.held(['alpha'])
    const out = key === 'charts list' ? rows : key === 'charts source' ? { charts: { gone: null, alpha: 's2' } } : {}
    child.stdout.emit('data', Buffer.from(JSON.stringify(out))); child.emit('close', 0)
  })
  let clock = 0
  const lines = [], cli = createLatticeCli({ bin: '/x', chartsRoot: await chartsWithAlpha(t), ...await tempDirs(t), spawnImpl: spawn.impl, now: () => clock, countMs: 20, writeCounts: line => lines.push(line) })
  await asCaller('charts', () => cli.list())
  assert.deepEqual([...cli.held(['alpha'])], [['alpha', 's1']])
  assert.equal(cli.held(['alpha', 'beta']), null, 'unreadable in K1 is not held')
  await asCaller('chart', () => cli.sources(['gone']))
  assert.deepEqual([...cli.held(['alpha', 'gone'])], [['alpha', 's1'], ['gone', null]])
  clock = 60000
  assert.equal(cli.held(['alpha']), null)
  await cli.sources(['alpha'])
  assert.deepEqual([...cli.held(['alpha'])], [['alpha', 's2']])
  await cli.run({ id: 'alpha', args: ['todo', 'note'] })
  assert.equal(during, null, 'a write in flight')
  await asCaller('chart', () => cli.run({ id: 'alpha', args: ['todo', 'display', 'read'] }))
  await waitFor(() => lines.length)
  assert.match(lines[0], /^BellTeam lattice reads 0s pid=\d+: /u)
  for (const part of ['K1=1', 'K1@charts=1', 'K2@chart=1', 'K2@other=1', 'K2@reread=1', 'K3@chart=1']) assert.ok(lines[0].includes(part), `${part} in ${lines[0]}`)
})

test('core: a chart with a held token is opened with no K2 (L4d)', async () => {
  const x = rig()
  const first = await x.chart()
  x.cli.held = ids => new Map(ids.map(id => [id, String(x.cli.tokens[id])]))
  const probes = () => x.cli.calls.filter(call => call.startsWith(SOURCE)).length, before = probes()
  assert.deepEqual((await x.chart()).cards, first.cards)
  assert.equal(probes(), before)
})

test('cli: a hung process is killed at the timeout and the next call runs', async t => {
  const chartsRoot = await chartsWithAlpha(t)
  const hung = fakeSpawn(child => child.stdout.emit('data', Buffer.from('partial')))
  const home = await mkdtemp(join(tmpdir(), 'lattice-home-')); t.after(() => rm(home, { recursive: true, force: true }))
  const cli = createLatticeCli({ bin: '/x/lattice.mjs', chartsRoot, home, spawnImpl: hung.impl, timeoutMs: 20 })
  assert.deepEqual(await cli.run({ id: 'alpha', args: ['status'] }), { exitCode: null, stdout: 'partial', stderr: 'LATTICE_CLI_TIMEOUT' })
  assert.deepEqual([hung.calls[0].child.killed, hung.calls[0].command, hung.calls[0].args, hung.calls[0].options.cwd], [['SIGKILL'], process.execPath, ['/x/lattice.mjs', 'status'], home])
  const fine = fakeSpawn(child => child.emit('close', 3))
  assert.deepEqual((await createLatticeCli({ bin: '/x', chartsRoot, ...await tempDirs(t), spawnImpl: fine.impl }).run({ id: 'alpha', args: ['status'] })).exitCode, 3)
})

test('cli: no spawn gate: three long writes and a read all start at once, and the read answers (bug-875b8287f496-r17)', async t => {
  const chartsRoot = await chartsWithAlpha(t)
  const held = []
  const spawn = fakeSpawn((child, argv) => { if (argv[1] === 'status') child.emit('close', 0); else held.push(child) })
  const cli = createLatticeCli({ bin: '/x', chartsRoot, ...await tempDirs(t), spawnImpl: spawn.impl })
  const writes = [1, 2, 3].map(n => cli.run({ id: 'alpha', args: ['todo', 'note', String(n)] }))
  assert.equal((await cli.run({ id: 'alpha', args: ['status'] })).exitCode, 0)
  while (held.length < 3) await new Promise(resolve => setImmediate(resolve)) // every write runs, none finished
  for (const child of held) child.emit('close', 0)
  await Promise.all(writes)
})

test('cli: probes of one turn share one process; a later turn shares a running probe of the same chart until a write (L4a)', async t => {
  const chartsRoot = await chartsWithAlpha(t)
  const open = []
  const spawn = fakeSpawn(child => { open.push(child) })
  const cli = createLatticeCli({ bin: '/x', chartsRoot, ...await tempDirs(t), spawnImpl: spawn.impl })
  const spawns = count => waitFor(() => open.length >= count)
  const answer = (child, body) => { child.stdout.emit('data', Buffer.from(body)); child.emit('close', 0) }
  const [a, b] = [cli.sources(['alpha']), cli.sources(['beta', 'alpha'])]
  await spawns(1)
  const late = cli.sources(['alpha']) // shares the running probe
  const mixed = cli.sources(['alpha', 'gamma']) // only gamma starts a process
  await spawns(2)
  const probe = (...ids) => ['charts', 'source', ...ids.flatMap(id => ['--project', id]), '--json']
  const spawned = () => spawn.calls.map(call => call.args.slice(1))
  assert.deepEqual(spawned(), [probe('alpha', 'beta'), probe('gamma')])
  // A notice ack moves no token, so the running probe stays shared; any other write ends that.
  const ack = cli.run({ id: 'alpha', args: ['todo', 'notice', 'ack', '--lane', 'x', '--notice', 'n'] })
  await spawns(3)
  const afterAck = cli.sources(['alpha']) // an extra probe would show in the list of spawns at the end
  assert.deepEqual(spawned().slice(2), [['todo', 'notice', 'ack', '--lane', 'x', '--notice', 'n']])
  const written = cli.run({ id: 'alpha', args: ['todo', 'note', '1'] })
  await spawns(4)
  const during = cli.sources(['alpha'])
  await spawns(5)
  answer(open[3], '{}')
  await written
  const afterWrite = cli.sources(['alpha'])
  await spawns(6)
  assert.deepEqual(spawned().slice(3).map(args => args[1]), ['note', 'source', 'source'], 'mid-write probe is not reused after the write')
  answer(open[0], '{"charts":{"alpha":"s1","beta":null}}')
  answer(open[1], '{"charts":{"gamma":null}}')
  answer(open[2], '{}')
  answer(open[4], '{"charts":{"alpha":"s2"}}')
  answer(open[5], '{"charts":{"alpha":"s3"}}')
  await ack
  assert.deepEqual([[...await a], [...await b], [...await late], [...await mixed], [...await afterAck], [...await during], [...await afterWrite]],
    [[['alpha', 's1']], [['beta', null], ['alpha', 's1']], [['alpha', 's1']], [['alpha', 's1'], ['gamma', null]], [['alpha', 's1']], [['alpha', 's2']], [['alpha', 's3']]])
})

test('cli: list callers without a kept copy join the running K1 read while another call runs', async t => {
  const { home, chartsRoot } = await scratch(t)
  let started
  const running = new Promise(resolve => { started = resolve })
  const spawn = fakeSpawn(child => {
    if (child === spawn.calls[0].child) { started(child); return }
    child.stdout.emit('data', Buffer.from('{"charts":[]}'))
    child.emit('close', 0)
  })
  const cli = createLatticeCli({ bin: '/x', home, chartsRoot, spawnImpl: spawn.impl, timeoutMs: 1000 })
  const occupied = cli.run({ id: 'alpha', args: ['status'] })
  const active = await running
  try {
    const summary = () => cli.list({ forSummary: true })
    assert.deepEqual(await Promise.all([summary(), summary()]), [[], []])
    assert.deepEqual(spawn.calls.map(call => call.args.slice(1)), [['status'], ['charts', 'list', '--json']])
    assert.deepEqual(active.killed, [])
  } finally {
    active.emit('close', 0)
    await occupied
  }
})

test('cli: aborting list hydration kills its active CLI; the next call runs', async t => {
  const { home, chartsRoot } = await scratch(t)
  let started
  const running = new Promise(resolve => { started = resolve })
  const spawn = fakeSpawn(child => {
    if (child === spawn.calls[0].child) {
      child.kill = signal => { child.killed.push(signal); child.emit('close', null) }
      started(child)
    } else {
      child.emit('close', 0)
    }
  })
  const cli = createLatticeCli({ bin: '/x', home, chartsRoot, spawnImpl: spawn.impl })
  const controller = new AbortController()
  const background = cli.run({ id: 'alpha', args: ['status'], signal: controller.signal })
  const active = await running
  const next = cli.run({ id: 'alpha', args: ['status'] })
  controller.abort()
  assert.equal((await background).exitCode, null)
  assert.deepEqual(active.killed, ['SIGKILL'])
  assert.equal((await next).exitCode, 0)
})

test('cli: stdout keeps the first 64 MiB (a453: a 17.5 MB display read must pass), stderr the last 64 KiB, spawn errors are a result', async t => {
  const chartsRoot = await chartsWithAlpha(t)
  const big = fakeSpawn(child => {
    for (let i = 0; i < 100; i++) child.stdout.emit('data', Buffer.alloc(700 * 1024, 'a'))
    child.stderr.emit('data', Buffer.from('x'.repeat(70000))); child.stderr.emit('data', Buffer.from('tail'))
    child.emit('close', 0)
  })
  const result = await createLatticeCli({ bin: '/x', chartsRoot, ...await tempDirs(t), spawnImpl: big.impl }).run({ id: 'alpha', args: ['status'] })
  assert.deepEqual([result.stdout.length, result.stderr.length, result.stderr.endsWith('tail')], [64 * 1024 * 1024, 64 * 1024, true])
  const broken = fakeSpawn(child => child.emit('error', new Error('ENOENT')))
  assert.deepEqual(await createLatticeCli({ bin: '/x', chartsRoot, ...await tempDirs(t), spawnImpl: broken.impl }).run({ id: 'alpha', args: ['status'] }), { exitCode: null, stdout: '', stderr: 'LATTICE_CLI_SPAWN_FAILED' })
})

test('cli: the bundled package is resolved at first use, not at creation', async t => {
  const cli = createLatticeCli({ chartsRoot: await chartsWithAlpha(t), ...await tempDirs(t), spawnImpl: () => assert.fail('must not spawn') })
  let installed = true
  try { createRequire(import.meta.url).resolve('@quolu/lattice/bin/lattice.mjs') } catch { installed = false }
  if (!installed) await assert.rejects(cli.run({ id: 'alpha', args: ['status'] }), { code: 'LATTICE_BIN_MISSING', status: 503 })
})

function fakeConnection(method = 'GET') {
  const request = new EventEmitter(), chunks = []
  request.method = method
  const response = { head: null, writeHead(status, headers) { this.head = [status, headers] }, write: chunk => chunks.push(chunk), end(chunk) { if (chunk) chunks.push(chunk); this.ended = true } }
  return { request, response, chunks }
}
const snap = (version, epoch = 'e1') => ({ schema: 'bellteam.lattice-chart.v1', epoch, version, projectId: 'alpha' })
const failure = code => Object.assign(new Error(code), { code })
function fakeFacade(overrides = {}) {
  const facade = { senders: new Set(), charts: async () => ({ schema: 'bellteam.lattice-charts.v1', charts: [] }), chart: async () => snap(1),
    subscribe(id, send) { facade.id = id; facade.senders.add(send); return () => facade.senders.delete(send) }, ...overrides }
  return facade
}
const call = async (api, path, method = 'GET') => {
  const { request, response, chunks } = fakeConnection(method)
  const result = await api(request, response, new URL(path, 'http://x'))
  return { request, response, chunks, result }
}

test('http-api: routes, auth and errors', async () => {
  const facade = fakeFacade({ chart: async id => id === 'missing' ? Promise.reject(failure('LATTICE_CHART_NOT_FOUND')) : id === 'down' ? Promise.reject(failure('LATTICE_UNAVAILABLE')) : snap(1) })
  const api = createLatticeApi({ facade, heartbeatMs: 1e9 })
  for (const path of ['/api/other', '/api/lattice', '/api/lattice/charts/a/b', '/api/lattice/charts/a/events/x']) assert.equal((await call(api, path)).result, false)
  const forbidden = await call(createLatticeApi({ facade, internal: true }), '/api/lattice/charts')
  assert.deepEqual([forbidden.response.head[0], JSON.parse(forbidden.chunks[0])], [403, { error: 'LATTICE_OWNER_REQUIRED' }])
  for (const path of ['/api/lattice/charts', '/api/lattice/charts/alpha', '/api/lattice/charts/alpha/events']) assert.equal((await call(api, path, 'POST')).response.head[0], 405)
  const list = await call(api, '/api/lattice/charts')
  assert.deepEqual([list.response.head[0], JSON.parse(list.chunks[0]).schema], [200, 'bellteam.lattice-charts.v1'])
  assert.deepEqual([JSON.parse((await call(api, '/api/lattice/charts/alpha')).chunks[0]).version], [1])
  for (const [id, status, code] of [['missing', 404, 'LATTICE_CHART_NOT_FOUND'], ['down', 503, 'LATTICE_UNAVAILABLE'], ['Bad_ID', 404, 'LATTICE_CHART_NOT_FOUND']]) {
    for (const suffix of ['', '/events']) {
      const result = await call(api, `/api/lattice/charts/${id}${suffix}`)
      assert.deepEqual([result.response.head[0], JSON.parse(result.chunks[0])], [status, { error: code }])
    }
  }
  assert.equal(facade.senders.size, 0)
  const unavailable = createLatticeApi({ facade: fakeFacade({ charts: async () => { throw failure('LATTICE_UNAVAILABLE') } }) })
  assert.equal((await call(unavailable, '/api/lattice/charts')).response.head[0], 503)
  await assert.rejects(call(createLatticeApi({ facade: fakeFacade({ chart: async () => { throw new Error('boom') } }) }), '/api/lattice/charts/alpha/events'), /boom/u)
})

test('http-api: a list asked during the first read is answered with the real counts, not refused', async () => {
  for (const includeEmpty of [false, true]) {
    const x = rig()
    if (includeEmpty) {
      x.cli.charts.push('empty')
      x.cli.reads.empty = readOf([])
      x.cli.tokens.empty = 1
    }
    let release
    const gate = new Promise(resolve => { release = resolve })
    const run = x.cli.run
    x.cli.run = async args => { await gate; return run(args) }

    // The facade turns the child's code into LATTICE_UNAVAILABLE with a cause (lattice-child.md); the route puts that cause in the 503 body.
    const api = createLatticeApi({ facade: { charts: () => x.core.charts({}, x.effect).catch(error => { throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503, cause: `CHILD_${error.code.replace(/^LATTICE_/u, '')}` }) }) } })
    const list = () => call(api, '/api/lattice/charts')
    const asked = list()
    await new Promise(resolve => setTimeout(resolve, 100))
    release()
    const ready = await asked
    const charts = JSON.parse(ready.chunks[0]).charts
    assert.equal(ready.response.head[0], 200)
    // The shipped Windows client uses Shown; the shipped Linux client uses the full catalogue.
    assert.deepEqual(charts.filter(chart => chart.counts.total > 0).map(chart => chart.projectId), ['alpha'])
    if (includeEmpty) assert.equal(charts.find(chart => chart.projectId === 'empty').counts.total, 0)
    else assert.deepEqual(charts.map(chart => chart.projectId), ['alpha'])
  }
})

test('http-api: a list whose first read never finishes is refused after the wait, keeping auto-open', async () => {
  const x = rig({ firstListWaitMs: 100 })
  x.cli.run = () => new Promise(() => {})
  const api = createLatticeApi({ facade: { charts: () => x.core.charts({}, x.effect).catch(error => { throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503, cause: `CHILD_${error.code.replace(/^LATTICE_/u, '')}` }) }) } })
  const cold = await call(api, '/api/lattice/charts')
  assert.deepEqual([cold.response.head[0], JSON.parse(cold.chunks[0])], [503, { error: 'LATTICE_UNAVAILABLE', cause: 'CHILD_LIST_UNREAD' }])
})

test('http-api: two known nonempty charts allow an immediate list while another is unread', async () => {
  const x = rig()
  x.cli.charts.push('beta', 'unread')
  x.cli.reads.beta = chartRead()
  x.cli.tokens.beta = 1
  await x.chart('alpha')
  await x.chart('beta')

  const api = createLatticeApi({ facade: { charts: () => x.core.charts({}, x.effect) } })
  const response = await call(api, '/api/lattice/charts')
  assert.equal(response.response.head[0], 200)
  const { charts } = JSON.parse(response.chunks[0])
  assert.deepEqual(charts.filter(chart => chart.counts.total > 0).map(chart => chart.projectId), ['alpha', 'beta'])
  assert.equal(charts.find(chart => chart.projectId === 'unread').state, 'unavailable')
})

test('http-api: the history route is Owner-only, bounds its page, and passes the cursor as given (a457)', async () => {
  const seen = []
  const facade = fakeFacade({ history: async params => { seen.push(params); if (params.projectId === 'missing') throw failure('LATTICE_CHART_NOT_FOUND'); if (params.before === 'bad') throw failure('LATTICE_INVALID'); if (params.projectId === 'down') throw failure('LATTICE_UNAVAILABLE'); return { schema: 'bellteam.lattice-history.v1', cards: [], next: null } } })
  const api = createLatticeApi({ facade })
  const ok = await call(api, '/api/lattice/charts/alpha/history')
  assert.deepEqual([ok.response.head[0], JSON.parse(ok.chunks[0]).schema, seen[0]], [200, 'bellteam.lattice-history.v1', { projectId: 'alpha', before: null, limit: 50 }])
  await call(api, '/api/lattice/charts/alpha/history?limit=100&before=h1.a%2Bb%3D')
  assert.deepEqual(seen[1], { projectId: 'alpha', before: 'h1.a+b=', limit: 100 }, 'the cursor is URL-decoded once and otherwise untouched')
  for (const query of ['limit=0', 'limit=101', 'limit=-1', 'limit=x', 'limit=1.5', 'limit=', 'before=', 'before=' + 'x'.repeat(513)]) assert.equal((await call(api, '/api/lattice/charts/alpha/history?' + query)).response.head[0], 400, query)
  assert.equal(seen.length, 2, 'a refused request never reaches the facade')
  assert.equal((await call(api, '/api/lattice/charts/alpha/history', 'POST')).response.head[0], 405)
  assert.deepEqual((await call(createLatticeApi({ facade, internal: true }), '/api/lattice/charts/alpha/history')).response.head[0], 403)
  for (const [path, status, code] of [['/api/lattice/charts/missing/history', 404, 'LATTICE_CHART_NOT_FOUND'], ['/api/lattice/charts/Bad_ID/history', 404, 'LATTICE_CHART_NOT_FOUND'],
    ['/api/lattice/charts/down/history', 503, 'LATTICE_UNAVAILABLE'], ['/api/lattice/charts/alpha/history?before=bad', 400, 'LATTICE_INVALID']]) {
    const result = await call(api, path)
    assert.deepEqual([result.response.head[0], JSON.parse(result.chunks[0])], [status, { error: code }], path)
  }
})

test('http-api: SSE sends the first snapshot, then only newer versions or a new epoch, with heartbeat and cleanup', async () => {
  let release
  const facade = fakeFacade({ chart: () => new Promise(resolve => { release = () => resolve(snap(5)) }) })
  const api = createLatticeApi({ facade, heartbeatMs: 5 })
  const { request, response, chunks } = fakeConnection()
  const pending = api(request, response, new URL('/api/lattice/charts/alpha/events', 'http://x'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(response.head, null)
  assert.equal(facade.id, 'alpha')
  for (const send of facade.senders) { send(snap(4)); send(snap(5)); send(snap(6)) }
  release()
  await pending
  assert.deepEqual([response.head[0], response.head[1]['content-type']], [200, 'text/event-stream'])
  assert.equal(chunks.filter(chunk => chunk.startsWith('event: snapshot')).length, 2)
  assert.match(chunks[0], /^event: snapshot\ndata: \{.*"version":5.*\}\n\n$/u)
  assert.match(chunks[1], /"version":6/u)
  for (const send of facade.senders) { send(snap(6)); send(snap(2, 'e2')); send(snap(3, 'e2')) }
  assert.deepEqual(chunks.filter(chunk => chunk.startsWith('event:')).map(chunk => JSON.parse(chunk.split('data: ')[1]).version), [5, 6, 2, 3])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(chunks.includes(': hb\n\n'), true)
  request.emit('close')
  const after = chunks.length
  assert.equal(facade.senders.size, 0)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(chunks.length, after)
})

test('mcp: plan list reads every open plan and never serves stale cards', async () => {
  const x = rig()
  const member = (plan, ...states) => planMember({ plan, tasks: states.map(task_id => ({ task_id })), states: states.map(s => [s, s]) })
  x.cli.reads.alpha = readOf([member('p1', 'pending', 'blocked', 'in-progress', 'done', 'retired'), member('closed', 'done'),
    ...Array.from({ length: 130 }, (_, i) => member('wait' + i, 'blocked')),
    { ...member('audit', 'done'), phases: [{ phase_id: 'a', status: 'reviewing' }] }], { next_ready: [ref('p1', 'pending')] })
  const list = () => latticeToolHandlers.lattice({ lattice: { run: params => x.core.run(params, x.effect) }, from: 'bot-a', args: { project: 'alpha', args: ['plan', 'list'] } })
  const { result: { plans } } = await list()
  assert.equal(plans.length, 132)
  assert.deepEqual(plans[0], { plan_key: 'p1', open_task_count: 3, startable_task_ids: ['pending'], in_progress_task_ids: ['in-progress'] })
  assert.equal(plans.find(p => p.plan_key === 'audit').open_task_count, 0)
  assert.deepEqual(x.cli.runs, [])
  x.cli.tokens.alpha++
  x.cli.fail.add('read')
  await assert.rejects(list(), { code: 'LATTICE_UNAVAILABLE' })
})

test('core: an unverified read refuses plan list and logs Lattice\'s inconsistency code once', async () => {
  const x = rig()
  x.cli.reads.alpha = { ...chartRead(), state: 'unverified', inconsistency: { code: 'STORE_INCONSISTENT', detail: { reason: 'manifest_journal_head_mismatch' } } }
  const list = () => x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['plan', 'list'] }, x.effect)
  for (const token of [2, 3]) {
    x.cli.tokens.alpha = token
    await assert.rejects(list(), { code: 'LATTICE_UNAVAILABLE' })
  }
  assert.deepEqual(x.logs, ['lattice-read alpha STORE_INCONSISTENT manifest_journal_head_mismatch'])
})

test('mcp: one tool with a strict schema; the handler runs the chart for the calling Bot', async () => {
  assert.deepEqual(latticeTools.map(tool => tool.name), ['lattice', 'read_diagrams'])
  const { inputSchema, description } = latticeTools[0]
  assert.deepEqual([inputSchema.required, inputSchema.additionalProperties, Object.keys(inputSchema.properties)], [['project', 'args'], false, ['project', 'name', 'args', 'input']])
  for (const word of ['session-context', 'plan', 'todo', 'next_action', '--input', 'bellteam']) assert.ok(description.includes(word), word)
  const calls = []
  const lattice = { run: async params => { calls.push(params); return { exitCode: 0 } } }
  await assert.rejects(latticeToolHandlers.lattice({ lattice, from: 'bot-a', args: { project: 'p', args: ['todo', 'block'] } }),
    /cross-chart task.*approval-box.*exactly one.*request_decision.*schedule.*no card/u)
  await latticeToolHandlers.lattice({ lattice, from: 'bot-a', args: { project: 'p', args: ['status'] } })
  await latticeToolHandlers.lattice({ lattice, from: 'bot-a', args: { project: 'p', args: ['plan', 'create'], input: { a: 1 } } })
  await latticeToolHandlers.lattice({ lattice, from: 'bot-a', args: { project: 'p', name: '工程', args: [] } })
  assert.deepEqual(calls, [{ from: 'bot-a', projectId: 'p', args: ['status'], input: null }, { from: 'bot-a', projectId: 'p', args: ['plan', 'create'], input: { a: 1 } },
    { from: 'bot-a', projectId: 'p', args: [], input: null, name: '工程' }])
})

test('core: a snapshot with waiters and addedBy passes the parent validator (older bodies take them as optional keys), and the connection check record is its own 0600 file', async () => {
  const x = rig()
  x.cli.reads.alpha = readOf([planMember({ tasks: [{ task_id: 't1' }], states: [['t1', 'pending']], events: [ev('plan', 't1', 'bot-a', 0), ev('add', 't1', 'bot-b', 1)] })],
    { waiters: [{ plan_key: 'p1', task_id: 't1', waiters: [{ project_id: 'other', plan_key: 'q', task_id: 'w', title: 'W', lane: 'bot-b', status: 'pending', kind: 'task', state: 'open', reason: 'r', since: at(2), event_digest: 'd' }] }] })
  const snapshot = await x.chart()
  validateLatticeResult('chart', snapshot)
  assert.deepEqual([snapshot.cards[0].addedBy, snapshot.cards[0].waiters, snapshot.externals.map(item => item.id)], ['bot-b', [{ ref: 'other:q/w', reason: 'r', since: at(2) }], ['other:q/w']])
  assert.equal(JSON.stringify(snapshot).includes('target_content_digest'), false, 'the side list of entry states never rides the snapshot')
  const stateDir = await mkdtemp(join(tmpdir(), 'lattice-news-'))
  try {
    const cli = createLatticeCli({ stateDir, bin: '/nonexistent' })
    assert.deepEqual(await cli.readAuditRecord(), {})
    await cli.writeAuditRecord({ lastCollectedAt: 1 })
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'connection-audit.json'), 'utf8')), { lastCollectedAt: 1 })
    assert.equal((await lstat(join(stateDir, 'connection-audit.json'))).mode & 0o777, 0o600)
    writeFileSync(join(stateDir, 'connection-news.json'), '{}')
    await cli.removeNewsRecord()
    await assert.rejects(lstat(join(stateDir, 'connection-news.json')), { code: 'ENOENT' })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a stale summary omits its stamp and a fresh detail never joins its background read', async () => {
  const x = rig()
  await x.chart()
  x.cli.tokens.alpha = 2
  x.cli.reads.alpha = chartRead({ status: 'done' })
  x.clock.now += 60_000
  const run = x.cli.run
  let release
  const gate = new Promise(resolve => { release = resolve })
  let background // the list refresh's read is the first signalled one; a chart call's own read carries its deadline signal
  x.cli.run = async call => {
    if (call.signal && call.args.join(' ') === READ && (background ??= call.signal) === call.signal) {
      const response = await run(call)
      await gate
      return response
    }
    return run(call)
  }
  const [stale] = (await x.core.charts({}, x.effect)).charts
  assert.deepEqual([stale.counts.working, stale.epoch, stale.version], [1, undefined, undefined])
  await new Promise(resolve => setImmediate(resolve))

  x.cli.tokens.alpha = 3
  x.cli.reads.alpha = chartRead({ status: 'in-progress', minute: 20 })
  const latest = await x.chart()
  release()
  await new Promise(resolve => setImmediate(resolve))
  const [current] = (await x.core.charts({}, x.effect)).charts
  assert.deepEqual([current.counts.working, current.updatedAt, current.epoch, current.version],
    [1, at(21), latest.epoch, latest.version], 'an older background result cannot overwrite the fresh detail')
})

test('core: callers of one chart at one token share one display read, and one cancel keeps it for the others', async () => {
  const x = rig()
  await x.chart()
  x.cli.tokens.alpha = 2
  const run = x.cli.run
  let release, started = 0, killed = 0
  const gate = new Promise(resolve => { release = resolve })
  x.cli.run = async call => {
    if (call.args.join(' ') !== READ) return run(call)
    started++
    call.signal?.addEventListener('abort', () => killed++, { once: true })
    await gate
    return run(call)
  }
  await x.core.charts({}, x.effect) // the cancellable list refresh
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const chart = x.chart(), state = x.core['tasks.state']({ taskKeys: ['alpha/p1/t1'] }, x.effect) // with and without a catalogue row
  await new Promise(resolve => setImmediate(resolve))
  x.cli.tokens.alpha = 3 // a write lands while the read runs
  await x.core.refresh({ projectIds: ['alpha'] }, x.effect) // a live round does not start a second read
  await x.core.stopListRefresh()
  release()
  await Promise.all([chart, state])
  assert.deepEqual([started, killed], [1, 0])
})

test('core: a chart deadline that passes before the display read starts no child (Eternity D1)', async () => {
  const x = rig({ chartDeadlineMs: 20 })
  await x.chart()
  const sources = x.cli.sources
  x.cli.sources = async ids => { await new Promise(resolve => setTimeout(resolve, 60)); return sources.call(x.cli, ids) }
  x.cli.tokens.alpha = 2
  const before = x.count(READ)
  assert.deepEqual((await x.chart()).degraded, ['lattice-read'])
  await new Promise(resolve => setTimeout(resolve, 80)) // an unhandled rejection here would fail the run
  assert.equal(x.count(READ), before)
})

test('core: a late joiner of a slow read keeps the re-read gap of the whole read (Eternity D2)', async () => {
  const x = rig()
  await x.chart()
  const run = x.cli.run
  let release
  const gate = new Promise(resolve => { release = resolve })
  x.cli.run = async call => { if (call.args.join(' ') === READ) await gate; return run(call) }
  const tick = () => new Promise(resolve => setImmediate(resolve))
  x.cli.tokens.alpha = 2
  const first = x.chart()
  await tick(); await tick()
  x.clock.now += 30_000
  const late = x.core['tasks.state']({ taskKeys: ['alpha/p1/t1'] }, x.effect)
  await tick(); await tick()
  release()
  await Promise.all([first, late])
  const reads = x.count(READ)
  x.cli.tokens.alpha = 3
  x.clock.now += 20_000
  await x.core.refresh({ projectIds: ['alpha'] }, x.effect)
  assert.equal(x.count(READ), reads)
})

test('core: a chart is archived once before its first display read, and never again once recorded', async () => {
  const x = rig()
  const run = x.cli.run, order = []
  x.cli.run = async call => { if (call.args.join(' ') === READ) order.push(x.cli.archived.length); return run(call) }
  await x.chart()
  x.cli.tokens.alpha = 2
  await x.chart()
  await x.core.drainArchives()
  assert.deepEqual([x.cli.archived, order, Object.keys(x.cli.record)], [['alpha'], [1, 1], ['alpha']])
  const next = rig()
  next.cli.record = { alpha: { at: at(1) } }
  await next.chart()
  assert.deepEqual(next.cli.archived, [])
  const empty = rig()
  empty.cli.archiveReply = { exitCode: 1, stdout: '', stderr: '{"code":"STORE_UNINITIALIZED"}' }
  await empty.chart()
  assert.deepEqual([Object.keys(empty.cli.record), empty.logs], [['alpha'], []])
  const broken = rig()
  broken.cli.archiveReply = { exitCode: null, stdout: '', stderr: 'LATTICE_CLI_TIMEOUT' }
  assert.equal((await broken.chart()).state, 'verified')
  assert.deepEqual([broken.cli.record, broken.logs], [{}, ['lattice-archive alpha LATTICE_CLI_TIMEOUT']])
})

test('projection: a finished tree still in the working store is counted in closed, not shown as cards; archived activity moves updatedAt', () => {
  const member = planMember({ tasks: [{ task_id: 't1' }, { task_id: 't2' }], states: [['t1', 'done'], ['t2', 'pending']], events: [ev('plan', 't1', 'bot-a', 1)] })
  const trees = [{ tree_id: 'p1/t1', tasks: [ref('p1', 't1')], total: 1, finished: 1 }, { tree_id: 'p1/t2', tasks: [ref('p1', 't2')], total: 1, finished: 0 }]
  const out = projectChart({ read: readOf([member], { trees, closed: { trees: 1, tasks: 1 }, archive: { state: 'read', last_activity_at: at(50) } }) })
  assert.deepEqual([out.cards.map(card => card.taskId), out.closedTasks, out.updatedAt], [['t2'], 1, at(50)])
})

test('core: a chart read answers at its deadline, degraded, and cancels its own display read (d0a42588)', async () => {
  const x = rig({ chartDeadlineMs: 20 })
  assert.equal((await x.chart()).degraded.length, 0)
  const run = x.cli.run
  let aborted = 0
  x.cli.run = call => call.args.join(' ') === READ ? new Promise((resolve, reject) => call.signal.addEventListener('abort', () => { aborted++; reject(call.signal.reason) }, { once: true })) : run(call)
  x.cli.tokens.alpha = 2
  const kept = await x.chart()
  validateLatticeResult('chart', kept)
  assert.deepEqual([kept.state, kept.cards.length > 0, kept.degraded, aborted], ['verified', true, ['lattice-read'], 1])
  // Never read, and stuck behind a merged probe that nothing cancels.
  const y = rig({ chartDeadlineMs: 20 })
  y.cli.sources = () => new Promise(() => {})
  const unread = await y.chart()
  validateLatticeResult('chart', unread)
  assert.deepEqual([unread.state, unread.cards, unread.degraded], ['unavailable', [], ['lattice-read']])
  // The next read succeeds.
  x.cli.run = run
  assert.deepEqual((await x.chart()).degraded, [])
})

test('core: a write that moves the token does not list every chart again (d0a42588)', async () => {
  const x = rig()
  await x.chart()
  const lists = x.count('list')
  x.cli.tokens.alpha = 2
  await x.chart()
  assert.deepEqual([x.count('list'), x.count(READ)], [lists, 2])
})

test('core: a read that brings no catalogue row does not list every chart for the name either, once the token moved', async () => {
  const x = rig()
  await x.chart()
  const lists = x.count('list')
  x.cli.tokens.alpha = 2
  await x.core['tasks.state']({ taskKeys: ['alpha/p1/t1'] }, x.effect)
  assert.deepEqual([x.count('list'), x.count(READ)], [lists, 2])
  // A chart no list has shown yet still asks once: only a list has its name and creator.
  x.cli.charts.push('beta'); x.cli.reads.beta = chartRead(); x.cli.tokens.beta = 1
  await x.core['tasks.state']({ taskKeys: ['beta/p1/t1'] }, x.effect)
  assert.equal(x.count('list'), lists + 1)
})

test('cli: code chart maintenance runs one at a time beside seat runs (d0a42588)', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lattice-home-')); t.after(() => rm(home, { recursive: true, force: true }))
  const held = []
  const spawned = fakeSpawn((child, argv) => {
    const args = argv.slice(1)
    const finish = () => { child.stdout.emit('data', Buffer.from('{"status":"synced"}')); child.emit('close', 0) }
    if (args[1] === 'repo') held.push(finish); else finish()
  })
  const cli = createLatticeCli({ bin: '/x/lattice.mjs', chartsRoot: '/charts', home, spawnImpl: spawned.impl })
  const syncs = [cli.repoSync('alpha'), cli.repoSync('beta')]
  while (!held.length) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cli.run({ id: 'alpha', args: ['status'] })).exitCode, 0, 'a seat run goes through while a sync runs')
  assert.equal(held.length, 1, 'one maintenance child at a time')
  // Either sync may start first: finish whichever child is held.
  for (let done = 0; done < 2; done++) {
    while (!held.length) await new Promise(resolve => setImmediate(resolve))
    held.shift()()
  }
  await Promise.all(syncs)
})

test('core + cli: the receipt read runs beside background runs and answers unknown at its deadline (d0a42588)', async t => {
  // The deadline runs on the test's clock, so a slow host cannot pass it before the receipt child is spawned.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = await mkdtemp(join(tmpdir(), 'lattice-home-')); t.after(() => rm(home, { recursive: true, force: true }))
  const held = []
  const spawned = fakeSpawn(child => {
    const args = spawned.calls.find(call => call.child === child).args.slice(1)
    if (args[1] === 'source') { child.stdout.emit('data', Buffer.from('{"charts":{"alpha":"s1"}}')); child.emit('close', 0) }
    else held.push({ args, child })
  })
  const cli = createLatticeCli({ bin: '/x/lattice.mjs', chartsRoot: '/charts', home, spawnImpl: spawned.impl })
  const core = createLatticeCore({ cli, log: () => {}, chartDeadlineMs: 200 })
  const until = async count => { while (held.length < count) await new Promise(resolve => setImmediate(resolve)) }
  const receipt = () => core.ownerTaskReceipt({ projectId: 'alpha', operationId: 'op' })
  const unknown = { projectId: 'alpha', operationId: 'op', invocationId: null, outcome: 'unknown', receipt: null }
  // Background runs in flight do not delay the read; at the deadline the answer is unknown and its child is killed.
  const first = cli.run({ id: 'alpha', args: ['status'] }); await until(1)
  const asked = receipt()
  await until(2)
  assert.equal(held[1].args[1], 'operation')
  t.mock.timers.tick(200)
  assert.deepEqual(await asked, unknown)
  assert.deepEqual(held[1].child.killed, ['SIGKILL'])
  held[1].child.emit('close', null); held[0].child.emit('close', 0)
  await first
  // A stuck K2 probe: unknown, and no run after the probe answers late.
  let answer
  let runs = 0
  const stuck = createLatticeCore({ cli: { exists: () => new Promise(resolve => { answer = resolve }), run: async () => { runs++ } }, log: () => {}, chartDeadlineMs: 10 })
  const late = stuck.ownerTaskReceipt({ projectId: 'alpha', operationId: 'op' })
  t.mock.timers.tick(10)
  assert.deepEqual(await late, unknown)
  answer(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runs, 0)
})

test('stopping list refresh cancels its active read and drops pending charts', async () => {
  const x = rig({ firstListWaitMs: 20 })
  x.cli.charts.push('beta')
  x.cli.record = { alpha: { at: at(1) }, beta: { at: at(1) } }
  const reads = []
  x.cli.run = ({ id, signal }) => {
    reads.push(id)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  await assert.rejects(x.core.charts({}, x.effect), { status: 503 })
  await assert.rejects(x.core.charts({}, x.effect), { status: 503 })
  await new Promise(resolve => setImmediate(resolve))
  await x.core.stopListRefresh()
  assert.deepEqual(reads, ['alpha', 'beta'], 'both charts are started by the pool, and both are cancelled')
  assert.deepEqual(x.logs, [], 'cancellation does not degrade the chart or emit a failure')
})

test('projection & IPC protocol: task.kind === "bug" projects card.kind === "bug" in open charts and closed history while leaving normal cards untouched', () => {
  const chart = projectChart({
    read: readOf([planMember({
      tasks: [{ task_id: 't1', title: 'Normal' }, { task_id: 't2', title: 'Bug fix', kind: 'bug' }],
      states: [['t1', 'pending'], ['t2', 'in_progress']],
    })]),
    members: [],
  })
  const cards = byId(chart)
  assert.equal(Object.hasOwn(cards['p1/t1'], 'kind'), false)
  assert.equal(cards['p1/t2'].kind, 'bug')
  validateLatticeResult('chart', {
    schema: 'bellteam.lattice-chart.v1', epoch: 'e1', version: 1, at: at(1), projectId: 'p1', name: 'P1',
    createdBy: null, coordinator: false, state: 'verified', verifiedAt: at(1), degraded: [],
    members: [], cards: chart.cards, edges: [], waits: [], phases: [], externals: [], history: { closed: 0 },
  })

  const page = projectHistory({
    result: {
      state: 'verified', closed: { trees: 1, tasks: 2 }, next_cursor: null,
      tasks: [
        { plan_key: 'p1', task_id: 'a', title: 'Normal', status: 'done', done_at: at(2), finished_at: at(2), activity: { changed_at: at(2), started: null } },
        { plan_key: 'p1', task_id: 'b', title: 'Bug', kind: 'bug', status: 'done', done_at: at(1), finished_at: at(1), activity: { changed_at: at(1), started: null } },
      ],
    },
    members: [],
  })
  assert.equal(Object.hasOwn(page.cards[0], 'kind'), false)
  assert.equal(page.cards[1].kind, 'bug')
  validateLatticeResult('history', { schema: 'bellteam.lattice-history.v1', projectId: 'p1', at: at(2), state: page.state, closed: page.closed, members: [], cards: page.cards, next: page.next })
})

// Cold boot 2026-12-17 (BugHub bug-875b8287f496-r9): the background list refresh read one chart at a time, so slow reads under setup load never reached the 30 s list wait's goal.
test('cold list: slow chart reads overlap, so the first list answers inside the wait instead of LATTICE_LIST_UNREAD', async () => {
  const count = 8
  const x = rig()
  for (let i = 0; i < count; i++) { const id = 'c' + i; x.cli.charts.push(id); x.cli.tokens[id] = 1; x.cli.reads[id] = chartRead() }
  // No read answers until all of them are in flight: serial reads would never get there.
  const run = x.cli.run, held = []
  x.cli.run = async params => {
    if (params.args.join(' ') === READ) await new Promise(resolve => { held.push(resolve); if (held.length === count + 1) for (const release of held) release() })
    return run(params)
  }
  const out = await x.core.charts({}, x.effect)
  assert.equal(out.charts.length, count + 1)
  assert.ok(out.charts.every(chart => chart.state !== 'unavailable'), 'every chart was read inside the wait')
  await x.core.stopListRefresh()
})

test('projection: the oldest-goal focus is Lattice\'s {planKey, goalCardIds, cardIds} carried as read, never walked here', () => {
  const p1 = planMember({ plan: 'p1', tasks: [{ task_id: 'u' }, { task_id: 'v' }], states: [['u', 'pending'], ['v', 'pending']], deps: [{ from: ref('p1', 'u'), to: ref('p1', 'v') }] })
  const read = readOf([p1]), focus = { planKey: 'p1', goalCardIds: ['p1/v'], cardIds: ['p1/u', 'p1/v'] }
  assert.deepEqual(projectChart({ read, focus, members: [] }).oldestGoal, focus)
  // A card Lattice does not list is not coloured, whatever the edges say.
  assert.deepEqual(projectChart({ read, focus: { ...focus, cardIds: ['p1/v'] }, members: [] }).oldestGoal.cardIds, ['p1/v'])
  for (const none of [null, undefined]) assert.equal(projectChart({ read, focus: none, members: [] }).oldestGoal, null, 'Lattice named no focus')
  assert.equal(projectChart({ read: { ...read, state: 'unverified' }, focus, members: [] }).oldestGoal, null, 'an unverified store has no focus')
})

test('core: the snapshot focus passes Lattice focus_plan_key / focus_goal_card_ids / focus_tree_card_ids through (open read, or todo status on an older Lattice), moves the version when it changes, and validates', async () => {
  const x = rig()
  const fields = { focus_plan_key: 'p2', focus_goal_card_ids: ['p2/t9'], focus_tree_card_ids: ['p1/t2', 'p2/t9'] }
  const withFocus = extra => ({ ...chartRead({ status: 'done' }), schema: 'lattice.todo_display_open_result.v2', next_ready: [{ plan_key: 'p1', task_id: 't2' }], ...extra })
  x.cli.reads.alpha = withFocus(fields)
  const first = await x.chart()
  assert.deepEqual(first.focus, { planKey: 'p2', goalCardIds: ['p2/t9'], cardIds: ['p1/t2', 'p2/t9'] }, 'the goal may sit in another plan than the cards it is fed by')
  validateLatticeResult('chart', first)
  x.cli.tokens.alpha = 2; x.cli.reads.alpha = withFocus({ focus_plan_key: null, focus_goal_card_ids: [], focus_tree_card_ids: [] })
  const none = await x.chart()
  assert.deepEqual([none.focus, none.version], [null, first.version + 1], 'a focus change is a new version')
  validateLatticeResult('chart', none)
  // Lattice 0.133.x names the plan only: no goal/tree lists, no focus (never a guess).
  x.cli.tokens.alpha = 3; x.cli.reads.alpha = withFocus({ focus_plan_key: 'p1' })
  assert.equal((await x.chart()).focus, null)
  // An older Lattice (no next_ready on a verified read): todo status answers both the ready set and the focus.
  x.cli.tokens.alpha = 4; x.cli.reads.alpha = chartRead({ status: 'done' }); x.cli.ready.alpha = ['t2']; x.cli.focus = { alpha: fields }
  assert.deepEqual((await x.chart()).focus, { planKey: 'p2', goalCardIds: ['p2/t9'], cardIds: ['p1/t2', 'p2/t9'] })
  assert.throws(() => validateLatticeResult('chart', { ...none, focus: { planKey: 'p1', cardIds: [] } }), undefined, 'a focus without goalCardIds is refused')
})

test('core: a cold one-chart read is one probe and one open read; the catalogue is listed once for names, never per chart (owner scan, 2026-12-19: ~7 s a chart on 215 charts)', async () => {
  const x = rig()
  x.cli.charts = ['alpha', 'beta']; x.cli.tokens.beta = 1; x.cli.reads.beta = chartRead(); x.cli.metas.beta = { name: 'B', createdBy: 'bot-b' }
  const read = id => x.core.chart({ projectId: id }, x.effect)
  x.cli.calls.length = 0
  assert.equal((await read('alpha')).projectId, 'alpha')
  assert.equal((await read('beta')).name, 'B')
  const listed = x.cli.calls.filter(call => call === 'list'), probes = x.cli.calls.filter(call => call.startsWith(SOURCE))
  assert.deepEqual([listed.length, probes.length], [1, 2], x.cli.calls.join(' | '))
  await assert.rejects(read('gone'), { code: 'LATTICE_CHART_NOT_FOUND' })
})

// Stage-4 F43 / F54 / F55: how many Lattice processes a list, a known-chart read and a sweep cost.
const ALERT = 'a'.repeat(64)
async function spawnCounter(t) {
  const home = await mkdtemp(join(tmpdir(), 'lattice-s4-')); t.after(() => rm(home, { recursive: true, force: true }))
  const world = { calls: [], ended: [], charts: ['alpha', 'beta'], now: 0, hold: null }
  const answer = args => {
    if (args[0] === 'charts' && args[1] === 'list') return { charts: world.charts.map(id => ({ project_id: id, name: id, created_by: 'bot-a', source: id })),
      wait_alerts: { deadlocks: [], broken_waits: [{ id: ALERT, task_ref: 'task:alpha/p/t', kind: 'k' }] } }
    if (args[0] === 'charts') return { charts: Object.fromEntries(args.filter((_, i) => args[i - 1] === '--project').map(id => [id, world.charts.includes(id) ? id : null])) }
    if (args[0] === 'todo' && args[1] === 'waits') return { waiting: [], deadlocks: [], broken_waits: [] }
    return { state: 'unavailable' }
  }
  const spawnImpl = (node, argv) => {
    const args = argv.slice(1), child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} })
    world.calls.push(args.join(' '))
    const finish = () => {
      const gone = args[0] === 'status' && world.gone
      if (gone) child.stderr.emit('data', Buffer.from(JSON.stringify({ code: 'CHART_NOT_FOUND' })))
      else child.stdout.emit('data', Buffer.from(JSON.stringify(answer(args))))
      child.emit('close', gone ? 1 : 0)
      world.ended.push(args.join(' '))
    }
    if (world.hold && args[1] === 'note') world.hold.push(finish); else setImmediate(finish)
    return child
  }
  const cli = createLatticeCli({ bin: '/x', chartsRoot: '/charts', home, stateDir: join(home, 'state'), spawnImpl, now: () => world.now })
  return { world, cli, count: prefix => world.calls.filter(call => call.startsWith(prefix)).length }
}
const summary = cli => cli.list({ forSummary: true })

// A write re-reads its row in the background: wait until no row of the list is unknown.
const reread = cli => waitFor(async () => (await summary(cli)).every(row => row.source !== undefined))

test('F54: the app list is served from the kept catalogue; a write re-reads only its row', async t => {
  const { world, cli, count } = await spawnCounter(t)
  await summary(cli); await summary(cli)
  await cli.run({ id: 'alpha', args: ['status'] })
  await cli.run({ id: 'alpha', args: ['todo', 'operation', 'show', '--json'] })
  assert.deepEqual([count('charts list'), count('charts source')], [1, 0], 'reads change nothing')
  world.hold = []
  const write = cli.run({ id: 'alpha', args: ['todo', 'note'] })
  while (!world.hold.length) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await summary(cli)).map(row => row.source), [undefined, 'beta'], 'the written row is unknown, never its old token')
  world.hold[0](); await write; await reread(cli)
  assert.deepEqual((await summary(cli)).map(row => row.source), ['alpha', 'beta'])
  await cli.setName('alpha', 'n', 'bot-a'); await reread(cli)
  assert.equal((await summary(cli))[0].name, 'n')
  assert.deepEqual([count('charts list'), count('charts source')], [1, 2])
})

test('F54: a new chart or a failed row read drops the copy; a refused write does not', async t => {
  const { world, cli, count } = await spawnCounter(t)
  await summary(cli)
  world.gone = true
  await cli.run({ id: 'typo', args: ['status'] })
  assert.equal((await cli.run({ id: 'typo', args: ['todo', 'start'] })).exitCode, 0)
  await summary(cli)
  assert.equal(count('charts list'), 2, 'a write of a chart the copy does not have')
  world.charts = ['beta']
  await cli.run({ id: 'alpha', args: ['todo', 'start'] }); await reread(cli)
  assert.deepEqual((await summary(cli)).map(row => row.id), ['beta'], 'the row read answered null')
  assert.equal(count('charts list'), 3)
})

test('F54: a 90 s old copy is served at once and read behind; an overlapping write is re-read', async t => {
  const { world, cli, count } = await spawnCounter(t)
  await summary(cli)
  world.now = 89999; await summary(cli)
  assert.equal(count('charts list'), 1)
  world.now = 90000; await summary(cli); await summary(cli)
  // The read behind has answered and been kept one turn after its process ended.
  await waitFor(() => world.ended.filter(call => call.startsWith('charts list')).length === 2)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count('charts list'), 2, 'one shared read behind')
  world.hold = []
  const write = cli.run({ id: 'alpha', args: ['todo', 'note'] })
  while (!world.hold.length) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await cli.list()).map(row => row.source), [undefined, 'beta'], 'a read during a write leaves that row unknown')
  world.hold[0](); await write; await reread(cli)
  assert.deepEqual((await summary(cli)).map(row => row.source), ['alpha', 'beta'])
})

test('a sweep with the diagram gate active lists every chart once: the entry sync reads, the sweep and the late notice use that answer', async t => {
  const { cli, count } = await spawnCounter(t)
  let switches = { default: true, charts: {} }
  const effect = async method => method === 'reminders.read' ? switches : method === 'members.list' ? { members: roster(['bot-a']) }
    : method === 'schedules.read' ? { schedules: [] } : method === 'messages.send' ? { delivery: 'running' } : {}
  const diagramGate = { config: () => ({ state: 'off', repos: [] }), active: () => true, apply() {}, noteShown() {}, store: () => '.' }
  const core = createLatticeCore({ cli, diagramGate, firstNudgeMs: 0, log: () => {} })
  assert.equal((await core.nudge({}, effect)).charts, 2)
  assert.equal(count('charts list'), 1)
  switches = { default: false, charts: {} }
  await core.nudge({}, effect)
  assert.equal(count('charts list'), 2, 'every switch OFF: still one list per tick')
})

test('tasks.state and link ask K2 once for their charts, not once per chart and again for the read', async t => {
  const { cli, count } = await spawnCounter(t)
  const effect = async method => method === 'members.list' ? { members: roster(['bot-a']) } : method === 'schedules.read' ? { schedules: [] } : {}
  const core = createLatticeCore({ cli, log: () => {} })
  assert.deepEqual(await core['tasks.state']({ taskKeys: ['alpha/p/t', 'beta/p/t', 'gone/p/t'] }, effect), { states: { 'alpha/p/t': 'unknown', 'beta/p/t': 'unknown', 'gone/p/t': 'unknown' } })
  assert.equal(count('charts source'), 1)
  await assert.rejects(core.link({ projectId: 'alpha', plan: 'p', taskId: 't' }, effect), { code: 'LATTICE_OWNER_TASK_REFUSED' })
  assert.equal(count('charts source'), 2)
  await assert.rejects(core.link({ projectId: 'gone', plan: 'p', taskId: 't' }, effect), { code: 'LATTICE_CHART_NOT_FOUND' })
})

test('F43: a sweep with {} applies the switches itself and lists once, wait alerts included', async t => {
  const { cli, count, world } = await spawnCounter(t)
  let switches = { default: false, charts: {} }
  const effect = async method => {
    if (method === 'reminders.read') return switches
    if (method === 'members.list') return { members: roster(['bot-a']) }
    if (method === 'schedules.read') return { schedules: [] }
    if (method === 'messages.send') return { delivery: 'running' }
    return {}
  }
  const core = createLatticeCore({ cli, firstNudgeMs: 0, log: () => {} })
  assert.equal((await core.nudge({}, effect)).charts, 0)
  assert.equal(count('charts list'), 1, 'every switch OFF and no process wait: the daily connection check still lists once')
  assert.equal(count('todo waits'), 0, 'no reminder sweep and no wait-alert checks')
  switches = { default: true, charts: { beta: false } }
  assert.equal((await core.nudge({}, effect)).charts, 1)
  assert.equal(count('charts list'), 2)
  assert.equal(count('todo waits'), 2, 'the dead-schedule check, plus the chain fetch for the alert that rode that one list')
})

test('F55: a chart of the last list is read without a probe; a removed one answers 404 and is forgotten', async t => {
  const { world, cli, count } = await spawnCounter(t)
  const core = createLatticeCore({ cli, log: () => {} })
  const effect = async () => ({ members: [] })
  await core.deliver({}, effect)
  const before = count('charts source')
  await core.run({ from: 'bot-a', projectId: 'alpha', args: ['status'] }, effect)
  assert.equal(count('charts source'), before, 'known chart: one process')
  world.gone = true; world.charts = ['beta']
  assert.equal((await core.run({ from: 'bot-a', projectId: 'alpha', args: ['status'] }, effect)).result.code, 'CHART_NOT_FOUND')
  await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'blockers'] }, effect)
  assert.ok(count('charts source') > before, 'forgotten: probed again')
})

test('F55: plan list of a chart removed after the last list is 404, not 503', async t => {
  const { world, cli } = await spawnCounter(t)
  const core = createLatticeCore({ cli, log: () => {} })
  const effect = async () => ({ members: [] })
  await core.deliver({}, effect)
  world.charts = ['beta']
  await assert.rejects(core.run({ from: 'bot-a', projectId: 'alpha', args: ['plan', 'list'] }, effect), { code: 'LATTICE_CHART_NOT_FOUND' })
})

test('dispatcher: quiesce waits for the ack queues and exit refuses while one runs (L11a)', async () => {
  let release, busy = true
  const drained = new Promise(resolve => { release = () => { busy = false; resolve() } })
  const dispatcher = createLatticeDispatcher({ core: { drainAcks: () => drained, acksPending: () => busy } })
  await dispatcher.control('initialize', { generation: 'builtin:fixture', mode: 'restore' })
  let done = false
  const quiesce = dispatcher.control('quiesce', {}).then(value => { done = true; return value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  release()
  assert.deepEqual(await quiesce, { quiesced: true })
  busy = true
  await assert.rejects(dispatcher.control('exit', {}), { code: 'LATTICE_NOT_QUIESCED' })
})
