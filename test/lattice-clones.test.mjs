import test from 'node:test'
import assert from 'node:assert/strict'
import { nudgeSweep } from '../src/lattice/nudge.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeEffects } from '../src/lattice-facade.mjs'
import { latticeRunReads, validateLatticeEffect, validateLatticeEffectResult, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'
import { laneResolver } from '../src/lattice/projection.mjs'

// README "Seat clones (SC1, SC1b, SC3 lease)".
const session = 'bot-a-clone-0123456789ab'
const card = (taskId, state) => ({ id: `p/${taskId}`, plan: 'p', taskId, title: taskId, state, lane: 'bot-a' })
const sweep = async ({ held, independence, turn = 'idle', cards, picks, ended = null }) => {
  const calls = [], sent = []
  const effect = async (method, params) => {
    calls.push([method, params])
    if (method === 'turns.read') return { turns: { 'bot-a': calls.some(([name]) => name === 'messages.send') ? 'working' : turn } }
    if (method === 'turns.lastEndedAt') return { endedAt: { 'bot-a': ended } }
    if (method === 'claude.load') return { cap: 5, claude: ['bot-a'], working: [] }
    if (method === 'clones.held') { validateLatticeEffect(method, params); return held }
    if (method === 'clones.dispatch') { validateLatticeEffect(method, params); return { spawnedCloneId: '0123456789ab' } }
    sent.push(params.message); return { delivery: 'running' }
  }
  const charts = [{ projectId: 'alpha', createdBy: 'bot-a', cards: cards ?? [card('t1', 'ready'), card('t2', 'ready'), card('t3', 'ready'), card('t4', 'in-progress')], sessions: new Map([['p/t4', session]]) }]
  await nudgeSweep(charts, { laneOf: laneResolver([{ id: 'bot-a' }]), log: () => {}, effect, independence, picks })
  return { calls, sent, dispatch: calls.find(([name]) => name === 'clones.dispatch')?.[1] }
}

test('sweep: held tasks leave the main message; an unreachable seat-clones skips only clone-session in-progress cards', async () => {
  const held = await sweep({ held: { available: true, heldTaskKeys: ['alpha/p/t2'], leasedTaskKeys: ['alpha/p/t2'], openKeys: [] } })
  assert.ok(!held.sent[0].includes('p/t2') && held.sent[0].includes('p/t4'))
  assert.equal(held.dispatch, undefined)
  const down = await sweep({ held: { available: false } })
  assert.ok(down.sent[0].includes('p/t2') && !down.sent[0].includes('p/t4'))
})

test('sweep: dispatch carries only demand tasks; an unread conflict verdict is unjudged', async () => {
  const open = ['alpha/p/t1', 'alpha/p/t2', 'alpha/p/t3']
  const x = await sweep({ turn: 'working', held: { available: true, heldTaskKeys: [], leasedTaskKeys: ['alpha/p/t4'], openKeys: open },
    independence: async () => ({ coverage: 'verified', uncovered_active_task_ids: [], frontier: { serialize_pairs: [{ task_ids: ['t1', 't2'] }], conflicts_with_active: [{ ready_task_id: 't3', active_task_id: 't4' }], unknown: [] } }) })
  assert.deepEqual(x.dispatch.readyTasks.map(task => [task.taskKey, task.conflict]), [['alpha/p/t1', { conflictsWith: ['alpha/p/t2'] }]])
  assert.ok(x.dispatch.nudgePrompt.includes('p/t1') && !x.dispatch.nudgePrompt.includes('p/t2'))
  const unread = await sweep({ turn: 'working', held: { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: ['alpha/p/t1'] }, independence: async () => { throw new Error('timeout') } })
  assert.equal(unread.dispatch.readyTasks[0].conflict, 'unjudged')
})

test('sweep: one ready task is held back for main only while it has no in-progress task of its own', async () => {
  const held = { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: ['alpha/p/t1', 'alpha/p/t2'] }, independence = async () => null
  const offered = x => x.dispatch.readyTasks.map(task => task.taskKey)
  const busy = await sweep({ held, independence, ended: 0, cards: [card('t1', 'ready'), card('t2', 'ready'), card('t5', 'in-progress')] })
  assert.deepEqual(offered(busy), ['alpha/p/t1', 'alpha/p/t2'])
  const picks = new Map()
  const idle = await sweep({ held, independence, ended: 0, picks, cards: [card('t1', 'ready'), card('t2', 'ready')] })
  assert.deepEqual(offered(idle), ['alpha/p/t2'])
  // main then starts the other one: the first is no longer held back
  const later = await sweep({ held: { ...held, openKeys: ['alpha/p/t1'] }, independence, ended: 0, picks, turn: 'working', cards: [card('t1', 'ready'), card('t2', 'in-progress')] })
  assert.deepEqual(offered(later), ['alpha/p/t1'])
})

const gate = async ({ clone, show = { state: { status: 'pending' } }, bind = { bound: true }, lease = null, exit = 0 }) => {
  const effects = [], runs = []
  const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli: { exists: async () => true,
    run: async ({ args, env }) => { runs.push({ args, env }); return { exitCode: args[1] === 'show' ? 0 : exit, stdout: JSON.stringify(args[1] === 'show' ? show : {}), stderr: '' } } } })
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: [] }
    validateLatticeEffect(method, params); effects.push(method)
    if (method === 'clones.leaseOf') return { lease }
    if (method === 'clones.bind') { if (!bind) throw new Error('timeout'); return bind }
    return { ok: true }
  }
  const value = await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start', '--plan', 'p', '--task', 't1'], input: null, ...(clone && { session }) }, effect)
  return { value, effects, started: runs.find(run => run.args[1] === 'start') }
}

test('todo start: main is refused a leased task; a clone binds before the start and confirms or unbinds after it', async () => {
  const main = await gate({ lease: { cloneId: 'c', sessionName: session, state: 'running' } })
  assert.equal(main.value.result.code, 'TASK_LEASED_TO_CLONE'); assert.equal(main.started, undefined)
  assert.ok((await gate({ lease: { cloneId: 'c', sessionName: session, state: 'folded' } })).started)
  const ok = await gate({ clone: true })
  assert.deepEqual(ok.effects, ['clones.bind', 'clones.confirm']); assert.equal(ok.started.env.LATTICE_TODO_ACTOR_SESSION, session)
  assert.deepEqual((await gate({ clone: true, exit: 1 })).effects, ['clones.bind', 'clones.unbind'])
  assert.deepEqual((await gate({ clone: true, exit: null })).effects, ['clones.bind'])
  const lost = await gate({ clone: true, bind: null })
  assert.equal(lost.value.result.code, 'SEAT_CLONES_UNAVAILABLE'); assert.deepEqual(lost.effects, ['clones.bind', 'clones.unbind'])
  const other = await gate({ clone: true, show: { state: { status: 'in_progress' }, started_session: null } })
  assert.equal(other.value.result.code, 'TASK_IN_PROGRESS_ELSEWHERE'); assert.equal(other.started, undefined)
})

test('tasks.state: own process wait, other wait, holder session; an unmatched pw wait and an unknown chart are unknown', async () => {
  const task = (id, extra = {}) => ({ task_id: id, title: id, lane: 'bot-a', ...extra })
  const read = { state: 'verified', next_ready: [], store: { members: [{ plan: { plan_key: 'p', tasks: [task('t1'), task('t2'), task('t3')], hard_dependencies: [{ from: { plan_key: 'p', task_id: 't1' }, to: { plan_key: 'p', task_id: 't2' } }], joins: [] },
    tasks: [{ task_id: 't1', status: 'in_progress' }, { task_id: 't2', status: 'pending' }, { task_id: 't3', status: 'in_progress' }],
    activity: { first: null, last_at: null, tasks: [{ task_id: 't1', started: { at: '2026-12-28T00:00:00Z', agent: 'bot-a', session } }] } }] },
    connections: [{ plan_key: 'p', task_id: 't1', connections: [{ kind: 'schedule', ref: 'pw-1', state: 'open' }] }, { plan_key: 'p', task_id: 't3', connections: [{ kind: 'schedule', ref: 'pw-2', state: 'open' }] }] }
  const core = createLatticeCore({ log: () => {}, cli: { coordinator: async () => ({ state: 'absent' }), exists: async id => id === 'alpha', sources: async ids => new Map(ids.map(id => [id, 'tok'])),
    list: async () => [{ id: 'alpha', name: 'A', createdBy: 'bot-a', source: 'tok' }], run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }) } })
  const effect = async method => method === 'schedules.read' ? { schedules: [{ id: 'pw-1', cloneId: '0123456789ab' }] } : { members: [] }
  const value = await core['tasks.state']({ taskKeys: ['alpha/p/t1', 'alpha/p/t2', 'alpha/p/t3', 'beta/p/t1'] }, effect)
  validateLatticeResult('tasks.state', value)
  assert.deepEqual(value.states['alpha/p/t1'], { status: 'in-progress', openWait: 'process_wait_own', holderSession: session, evidence: null })
  assert.equal(value.states['alpha/p/t2'].openWait, 'other_wait')
  assert.equal(value.states['alpha/p/t3'], 'unknown'); assert.equal(value.states['beta/p/t1'], 'unknown')
})

test('effects and protocol: an absent module holds nothing, a failing one is unavailable; independence reads, witness writes', async () => {
  const params = { botId: 'bot-a', readyKeys: [], inProgressCloneTasks: [] }
  const absent = await createLatticeEffects({})('clones.held', params)
  assert.deepEqual(absent, { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: [] })
  const broken = await createLatticeEffects({ seatClones: () => ({ held: async () => { throw new Error('down') } }) })('clones.held', params)
  assert.deepEqual(broken, { available: false })
  for (const value of [absent, broken]) validateLatticeEffectResult('clones.held', value)
  assert.equal(latticeRunReads({ args: ['todo', 'independence', '--plan', 'p', '--json'] }), true)
  assert.equal(latticeRunReads({ args: ['todo', 'independence', 'witness', 'declare'] }), false)
  validateLatticeRequest('run', { from: 'bot-a', projectId: 'alpha', args: [], input: null, session }, { generation: 'g' })
  assert.throws(() => validateLatticeRequest('run', { from: 'bot-a', projectId: 'alpha', args: [], input: null, session: 'bot-a' }, { generation: 'g' }), { code: 'LATTICE_INVALID' })
  validateLatticeRequest('tasks.state', { taskKeys: ['alpha/p/t1'] }, { generation: 'g' })
})
