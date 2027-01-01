import './helpers/no-live-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { liveHold, nudgeSweep, RETRACT_HOLD_MS } from '../src/lattice/nudge.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeEffects } from '../src/lattice-facade.mjs'
import { latticeRunReads, latticeWriteLane, validateLatticeEffect, validateLatticeEffectResult, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'
import { laneResolver } from '../src/lattice/projection.mjs'

// README "Seat clones (SC1, SC1b, SC3 lease)".
const session = 'bot-a-clone-0123456789ab'
const card = (taskId, state) => ({ id: `p/${taskId}`, plan: 'p', taskId, title: taskId, state, lane: 'bot-a' })
const mainStarted = [{ verified: true, cards: [card('m', 'in-progress')], holders: new Map([['p/m', 'bot-a']]), sessions: new Map() }]
const sweep = async ({ held, independence, turn = 'idle', cards, ended = null, starts = mainStarted, retractHeld }) => {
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
  await nudgeSweep(charts, { laneOf: laneResolver([{ id: 'bot-a' }]), log: () => {}, effect, independence, retractHeld, starts: async () => starts, clock: () => 1_000_000 })
  return { calls, sent, dispatch: calls.find(([name]) => name === 'clones.dispatch')?.[1] }
}

test('sweep: held tasks leave the main message; an unreachable seat-clones skips only clone-session in-progress cards', async () => {
  const held = await sweep({ held: { available: true, heldTaskKeys: ['alpha/p/t2'], leasedTaskKeys: ['alpha/p/t2'], openKeys: [] } })
  assert.ok(!held.sent[0].includes('p/t2') && held.sent[0].includes('p/t4'))
  assert.equal(held.dispatch, undefined)
  const down = await sweep({ held: { available: false } })
  assert.ok(down.sent[0].includes('p/t2') && !down.sent[0].includes('p/t4'))
})

// README "Sweep" step 0: a clone only after the main seat has started a task; no time value.
test('sweep: no clone until the main seat has started; a clone, another Bot, a finished task or an unread chart is not its start', async () => {
  const held = { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: ['alpha/p/t1'] }
  const run = async (starts, turn = 'working') => sweep({ turn, held, independence: async () => null, starts })
  const chart = ({ state = 'in-progress', agent = 'bot-a', by, verified = true, lane = 'bot-a' } = {}) => [{ verified, cards: [{ ...card('m', state), lane }], holders: new Map([['p/m', agent]]), sessions: new Map(by ? [['p/m', by]] : []) }]
  for (const starts of [[], chart({ state: 'ready' }), chart({ state: 'done' }), chart({ agent: 'bot-b' }), chart({ by: session }), chart({ verified: false })]) assert.equal((await run(starts)).dispatch, undefined, JSON.stringify(starts[0]?.cards))
  for (const starts of [chart(), chart({ by: 'session' }), chart({ lane: 'bot-b' })]) assert.ok((await run(starts)).dispatch)
  const woken = await run([], 'idle')
  assert.deepEqual([woken.sent.length, woken.dispatch], [1, undefined])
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

test('sweep: no ready task is held back from clones, with or without in-progress work of main', async () => {
  const held = { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: ['alpha/p/t1', 'alpha/p/t2'] }, independence = async () => null
  for (const extra of [[], [card('t5', 'in-progress')]]) {
    const x = await sweep({ held, independence, ended: 0, cards: [card('t1', 'ready'), card('t2', 'ready'), ...extra] })
    assert.deepEqual(x.dispatch.readyTasks.map(task => task.taskKey), ['alpha/p/t1', 'alpha/p/t2'])
  }
})

const gate = async ({ clone, show = { state: { status: 'pending' } }, bind = { bound: true }, lease = null, exit = 0, holds = {} }) => {
  const effects = [], runs = []
  const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli: { exists: async () => true, readRetractHoldRecord: async () => holds, writeRetractHoldRecord: async () => {},
    run: async ({ args, env }) => { runs.push({ args, env }); return { exitCode: args[1] === 'show' ? 0 : exit, stdout: JSON.stringify(args[1] === 'show' ? show : {}), stderr: '' } } } })
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: [] }
    validateLatticeEffect(method, params); if (method !== 'lane.release') effects.push(method)
    if (method === 'clones.leaseOf') return { lease }
    if (method === 'clones.bind') { if (!bind) throw new Error('timeout'); return bind }
    return { ok: true }
  }
  const value = await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start', '--plan', 'p', '--task', 't1'], input: null, ...(clone && { session }) }, effect).catch(error => error)
  return { value, effects, started: runs.find(run => run.args[1] === 'start') }
}

test('todo start: main is refused a leased task; a clone binds before the start and confirms or unbinds after it', async () => {
  const main = await gate({ lease: { cloneId: 'c', sessionName: session, state: 'running' }, show: { state: { status: 'in-progress' }, started_session: session } })
  assert.equal(main.value.result.code, 'TASK_LEASED_TO_CLONE'); assert.equal(main.started, undefined)
  assert.ok((await gate({ lease: { cloneId: 'c', sessionName: session, state: 'folded' } })).started)
  // A retracted (pending) task, or one main already took over, is not held by the clone's lease.
  for (const show of [{ state: { status: 'pending' } }, { state: { status: 'in-progress' }, started_session: 'session' }]) assert.ok((await gate({ lease: { cloneId: 'c', sessionName: session, state: 'running' }, show })).started)
  const ok = await gate({ clone: true })
  assert.deepEqual(ok.effects, ['clones.bind', 'clones.confirm']); assert.equal(ok.started.env.LATTICE_TODO_ACTOR_SESSION, session)
  assert.deepEqual((await gate({ clone: true, exit: 1 })).effects, ['clones.bind', 'clones.unbind'])
  const killed = await gate({ clone: true, exit: null })
  assert.deepEqual([killed.value.code, killed.effects], ['LATTICE_CLI_FAILED', ['clones.bind']])
  const lost = await gate({ clone: true, bind: null })
  assert.equal(lost.value.result.code, 'SEAT_CLONES_UNAVAILABLE'); assert.deepEqual(lost.effects, ['clones.bind', 'clones.unbind'])
  const other = await gate({ clone: true, show: { state: { status: 'in-progress' }, started_session: null } })
  assert.equal(other.value.result.code, 'TASK_IN_PROGRESS_ELSEWHERE'); assert.equal(other.started, undefined)
})

test('tasks.state: own process wait, other wait, holder session; an unmatched pw wait and an unknown chart are unknown', async () => {
  const task = (id, extra = {}) => ({ task_id: id, title: id, lane: 'bot-a', ...extra })
  const read = { state: 'verified', next_ready: [], store: { members: [{ plan: { plan_key: 'p', tasks: [task('t1'), task('t2'), task('t3'), task('t4')], hard_dependencies: [{ from: { plan_key: 'p', task_id: 't1' }, to: { plan_key: 'p', task_id: 't2' } }], joins: [] },
    tasks: [{ task_id: 't1', status: 'in_progress' }, { task_id: 't2', status: 'pending' }, { task_id: 't3', status: 'in_progress' }, { task_id: 't4', status: 'in_progress' }],
    activity: { first: null, last_at: null, tasks: [{ task_id: 't1', started: { at: '2026-12-28T00:00:00Z', agent: 'bot-a', session } }] } }] },
    connections: [{ plan_key: 'p', task_id: 't1', connections: [{ kind: 'schedule', ref: 'pw-0', state: 'gone', state_reason: 'schedule_removed' }, { kind: 'schedule', ref: 'pw-1', state: 'open' }] }, { plan_key: 'p', task_id: 't3', connections: [{ kind: 'schedule', ref: 'pw-2', state: 'open' }] },
      { plan_key: 'p', task_id: 't4', connections: [{ kind: 'schedule', ref: 'nightly', state: 'gone', state_reason: 'schedule_removed' }] }] }
  const core = createLatticeCore({ log: () => {}, cli: { coordinator: async () => ({ state: 'absent' }), exists: async id => id === 'alpha', sources: async ids => new Map(ids.map(id => [id, 'tok'])),
    list: async () => [{ id: 'alpha', name: 'A', createdBy: 'bot-a', source: 'tok' }], run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }) } })
  const effect = async method => method === 'schedules.read' ? { schedules: [{ id: 'pw-1', cloneId: '0123456789ab' }] } : { members: [] }
  const value = await core['tasks.state']({ taskKeys: ['alpha/p/t1', 'alpha/p/t2', 'alpha/p/t3', 'alpha/p/t4', 'beta/p/t1'] }, effect)
  validateLatticeResult('tasks.state', value)
  assert.deepEqual(value.states['alpha/p/t1'], { status: 'in-progress', openWait: 'process_wait_own', holderSession: session, evidence: null })
  assert.equal(value.states['alpha/p/t2'].openWait, 'other_wait')
  assert.equal(value.states['alpha/p/t4'].openWait, 'other_wait') // t1's gone pw- is a finished wait and holds nothing; any other gone 接続 still does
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

// SC1c (README "Seat clones").
test('tasks.note: a plain note as the Bot on the project lane; only a missing chart, plan or task is a refusal value', async () => {
  const runs = [], answer = { exitCode: 0, stdout: '{}', stderr: '' }
  const core = createLatticeCore({ log: () => {}, cli: { exists: async id => id === 'alpha', run: async call => { runs.push(call); return answer } } })
  const params = { botId: 'bot-a', taskKey: 'alpha/p/t1', text: '--weird' }
  validateLatticeRequest('tasks.note', params, { generation: 'g' })
  const note = async () => { const value = await core['tasks.note'](params); validateLatticeResult('tasks.note', value); return value }
  assert.deepEqual(await note(), { ok: true })
  assert.deepEqual([runs[0].args, runs[0].env], [['todo', 'note', '--plan', 'p', '--task', 't1', '--message', ' --weird'], { LATTICE_SEAT_ID: 'bot-a' }])
  Object.assign(answer, { exitCode: 1, stderr: JSON.stringify({ code: 'NOTE_TASK_NOT_FOUND' }) })
  assert.deepEqual(await note(), { refused: 'NOTE_TASK_NOT_FOUND' })
  Object.assign(answer, { stderr: JSON.stringify({ code: 'PLAN_ARCHIVED' }) }) // the last done archived the plan: no retry can ever land
  assert.deepEqual(await note(), { refused: 'PLAN_NOT_FOUND' })
  Object.assign(answer, { stderr: JSON.stringify({ code: 'CHART_BUSY' }) })
  await assert.rejects(core['tasks.note'](params), { code: 'LATTICE_CLI_EXIT_1' })
  assert.deepEqual(await core['tasks.note']({ ...params, taskKey: 'beta/p/t1' }), { refused: 'CHART_NOT_FOUND' })
  assert.equal(latticeWriteLane('tasks.note', params), 'project:alpha')
})

test('todo start: a clone confirm says verified only when the start answer itself is verified with no conflict or uncovered task', async () => {
  const clean = { coverage: 'verified', conflicts_with_active: [], uncovered_active_task_ids: [] }
  const confirmed = async advisory => {
    let sent
    const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli: { exists: async () => true,
      run: async ({ args }) => ({ exitCode: 0, stdout: JSON.stringify(args[1] === 'show' ? { state: { status: 'pending' } } : { advisory }), stderr: '' }) } })
    await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start', '--plan', 'p', '--task', 't1'], input: null, session }, async (method, params) => {
      if (method === 'members.list') return { members: [] }
      validateLatticeEffect(method, params)
      if (method === 'clones.confirm') sent = params
      return method === 'clones.bind' ? { bound: true } : { ok: true }
    })
    return sent.verified
  }
  assert.equal(await confirmed(clean), true)
  for (const advisory of [undefined, { ...clean, coverage: 'missing' }, { ...clean, conflicts_with_active: ['t2'] }, { ...clean, uncovered_active_task_ids: ['t2'] }])
    assert.equal(await confirmed(advisory), undefined)
})

test('retract hold: other clones are refused and dispatch skips it for 30 min; main and the retracting clone start; a start clears it; the record survives a new child', async () => {
  let now = 1_000_000, file = {}
  const other = 'bot-a-clone-ba9876543210'
  const cli = { exists: async () => true, readRetractHoldRecord: async () => structuredClone(file), writeRetractHoldRecord: async value => { file = structuredClone(value) },
    run: async ({ args }) => ({ exitCode: 0, stdout: JSON.stringify(args[1] === 'show' ? { state: { status: 'pending' } } : {}), stderr: '' }) }
  const effect = async method => method === 'members.list' ? { members: [] } : method === 'clones.leaseOf' ? { lease: null } : method === 'clones.bind' ? { bound: true } : { ok: true }
  const child = () => createLatticeCore({ log: () => {}, now: () => now, codeCharts: { maintain: async () => {} }, cli })
  const run = (core, verb, by) => core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', verb, '--plan', 'p', '--task', 't1'], input: null, ...(by && { session: by }) }, effect)
  const code = async (core, by) => (await run(core, 'start', by)).result?.code ?? 'started'
  let core = child()
  await run(core, 'retract', session)
  assert.deepEqual(file, { 'alpha/p/t1': { retractedAt: now, session } })
  core = child()
  assert.equal(await code(core, other), 'TASK_HELD_AFTER_RETRACT')
  assert.equal(await code(core, session), 'started')
  assert.deepEqual(file, {}, 'an accepted start clears the hold')
  await run(core, 'retract')
  assert.equal(await code(core, session), 'TASK_HELD_AFTER_RETRACT', 'a main retract holds every clone')
  assert.equal(await code(core), 'started')
  await run(core, 'retract')
  now += RETRACT_HOLD_MS - 1
  assert.equal(await code(core, other), 'TASK_HELD_AFTER_RETRACT')
  now += 1
  assert.equal(await code(core, other), 'started')
  for (const row of [{ retractedAt: now + 1, session: null }, { retractedAt: 'x', session: null }, { retractedAt: now }]) assert.ok(!liveHold(row, now))
})

test('retract hold: writes from two charts at once are queued, and both rows are kept', async () => {
  let file = {}, writing = 0
  const cli = { exists: async () => true, readRetractHoldRecord: async () => ({}), writeRetractHoldRecord: async value => { assert.equal(++writing, 1); await new Promise(resolve => setTimeout(resolve, 5)); file = value; writing-- },
    run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }) }
  const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli })
  await Promise.all(['alpha', 'beta'].map(projectId => core.run({ from: 'bot-a', projectId, args: ['todo', 'retract', '--plan', 'p', '--task', 't1', '--reason', 'x'], input: null })))
  assert.deepEqual(Object.keys(file).sort(), ['alpha/p/t1', 'beta/p/t1'])
})

test('sweep: a retract-held task is not dispatched but holds no conflict partner; main keeps a retracted ready card a clone still leases', async () => {
  const held = { available: true, heldTaskKeys: ['alpha/p/t1'], leasedTaskKeys: [], openKeys: ['alpha/p/t1', 'alpha/p/t2'] }
  const cards = [card('t1', 'ready'), card('t2', 'ready')]
  const independence = async () => ({ coverage: 'verified', uncovered_active_task_ids: [], frontier: { serialize_pairs: [{ task_ids: ['t1', 't2'] }], conflicts_with_active: [], unknown: [] } })
  const x = await sweep({ turn: 'working', held, cards, independence, retractHeld: key => key === 'alpha/p/t1' })
  assert.deepEqual(x.dispatch.readyTasks.map(task => task.taskKey), ['alpha/p/t2'])
  const idle = await sweep({ held, cards, independence, retractHeld: key => key === 'alpha/p/t1' })
  assert.ok(idle.sent[0].includes('p/t1'))
  const unretracted = await sweep({ held, cards, independence })
  assert.ok(!unretracted.sent[0].includes('p/t1'), 'a lease on a never-retracted ready card still hides it')
})

// A chart made before Lattice 0.142.6 has no commit: its declarations were never judged, so a clone's work was never folded.
const realBin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
test('real Lattice: a clone lease is confirmed verified on a chart without a commit', { skip: !existsSync(realBin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-commitless-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const core = createLatticeCore({ cli: createLatticeCli({ bin: realBin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), log: () => {} })
  const confirmed = []
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: [] }
    if (method === 'clones.bind') return {}
    if (method === 'clones.confirm') { confirmed.push(params); return {} }
    throw new Error('old body')
  }
  const run = async (args, input = null) => {
    const result = await core.run({ from: 'bot-a', projectId: 'alpha', session, args, input }, effect)
    assert.equal(result.exitCode, 0, result.stderr)
  }
  await run(['plan', 'create', '--json'], { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: 'one', phase_id: 'a', design_memo: 'm', lane: 'bot-a' }], hard_dependencies: [] })
  const git = (...args) => execFileSync('git', ['-C', join(root, 'charts', 'alpha'), ...args], { stdio: 'pipe' })
  git('update-ref', '-d', 'HEAD')
  assert.throws(() => git('rev-parse', '--verify', 'HEAD'))
  await run(['todo', 'independence', 'witness', 'declare', '--plan', 'p1', '--task', 't1', '--owns', 'src/a.mjs#f'])
  await run(['todo', 'start', '--plan', 'p1', '--task', 't1'])
  assert.deepEqual(confirmed, [{ sessionName: session, taskKey: 'alpha/p1/t1', verified: true }])
})
