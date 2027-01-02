import './helpers/no-live-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { latticeWriteLane, validateLatticeEffect, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'

// README "The task is started before the clone exists".
const session = 'bot-a-clone-0123456789ab', key = 'alpha/p/t1'
const make = ({ show = { state: { status: 'pending' } }, answers = {}, lease = null } = {}) => {
  const effects = [], runs = [], holds = {}
  const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli: { exists: async id => id === 'alpha', readRetractHoldRecord: async () => holds, writeRetractHoldRecord: async () => {},
    run: async ({ args, env }) => {
      const verb = args[1] === 'independence' ? (args[2] === 'witness' ? 'declare' : 'independence') : args[1]
      runs.push({ verb, args, env })
      const { exitCode = 0, body = verb === 'show' ? show : {} } = answers[verb] ?? {}
      return { exitCode, stdout: exitCode === 0 ? JSON.stringify(body) : '', stderr: exitCode === 0 ? '' : JSON.stringify(body) }
    } } })
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: [] }
    validateLatticeEffect(method, params); if (method !== 'lane.release') effects.push([method, params])
    return method === 'clones.leaseOf' ? { lease } : method === 'clones.bind' ? { bound: true } : { ok: true }
  }
  const call = async (method, params) => {
    validateLatticeRequest(method, params, { generation: 'g' })
    const value = await core[method](params, effect)
    validateLatticeResult(method, value)
    return value
  }
  return { core, effect, call, effects, runs, holds }
}
const start = { botId: 'bot-a', sessionName: session, taskKey: key }, release = { ...start, reason: 'launch not started' }
const names = effects => effects.map(([name]) => name)

test('tasks.start: the clone session passes the start gate; refused, split and unknown are told apart', async () => {
  const ok = make({ answers: { start: { body: { status: 'in-progress' } } } })
  assert.deepEqual(await ok.call('tasks.start', start), { started: true })
  assert.deepEqual(names(ok.effects), ['clones.bind', 'clones.confirm'])
  assert.equal(ok.runs.find(run => run.verb === 'start').env.LATTICE_TODO_ACTOR_SESSION, session)
  const refused = make({ answers: { start: { exitCode: 1, body: { code: 'TASK_NOT_READY' } } } })
  assert.deepEqual(await refused.call('tasks.start', start), { refused: 'TASK_NOT_READY' })
  assert.deepEqual(names(refused.effects), ['clones.bind', 'clones.unbind'])
  const split = make({ answers: { start: { body: { status: 'pending' } } } })
  assert.deepEqual(await split.call('tasks.start', start), { refused: 'FUNCTION_SPLIT_HELD' })
  assert.deepEqual(names(split.effects), ['clones.bind', 'clones.unbind'])
  assert.deepEqual(await make({ answers: { start: { exitCode: null, body: {} } } }).call('tasks.start', start), { unknown: true })
  assert.deepEqual(await make().call('tasks.start', { ...start, taskKey: 'beta/p/t1' }), { refused: 'CHART_NOT_FOUND' })
  assert.equal(latticeWriteLane('tasks.start', start), 'project:alpha')
  assert.equal(latticeWriteLane('tasks.release', release), 'project:alpha')
})

test('tasks.release: only the holding session is taken back, with no retract hold', async () => {
  const held = make({ show: { state: { status: 'in-progress' }, started_session: session } })
  assert.deepEqual(await held.call('tasks.release', release), { released: true })
  assert.deepEqual(held.runs.find(run => run.verb === 'retract').args.slice(-2), ['--reason', 'launch not started'])
  assert.deepEqual(held.holds, {})
  for (const show of [{ state: { status: 'in-progress' }, started_session: 'session' }, { state: { status: 'pending' } }]) {
    const other = make({ show })
    assert.deepEqual(await other.call('tasks.release', release), { refused: 'TASK_NOT_HELD_BY_SESSION' })
    assert.ok(!other.runs.some(run => run.verb === 'retract'))
  }
  assert.deepEqual(await make({ answers: { show: { exitCode: 1, body: { code: 'PLAN_ARCHIVED' } } } }).call('tasks.release', release), { refused: 'TASK_NOT_HELD_BY_SESSION' })
  assert.deepEqual(await make({ answers: { show: { exitCode: null, body: {} } } }).call('tasks.release', release), { unknown: true })
})

test('main todo start of a task whose lease is reserving or releasing is refused', async () => {
  for (const state of ['reserving', 'releasing']) {
    const x = make({ show: { state: { status: 'in-progress' }, started_session: session }, lease: { cloneId: 'c', sessionName: session, state } })
    const value = await x.core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start', '--plan', 'p', '--task', 't1'], input: null }, x.effect)
    assert.equal(value.result.code, 'TASK_LEASED_TO_CLONE')
  }
})

test("a clone's accepted witness declare confirms verified only for its own started task with no active conflict", async () => {
  const declared = { compiled: true, declaration: { written: true, conflicts: [{ with: 't9' }] } }
  const clear = { coverage: 'verified', uncovered_active_task_ids: [], active_task_ids: ['t1', 't2'] }
  const run = async ({ answer = declared, judged = clear, holder = session } = {}) => {
    const x = make({ show: { state: { status: 'in-progress' }, started_session: holder }, answers: { declare: { body: answer }, independence: { body: judged } } })
    await x.core.run({ from: 'bot-a', projectId: 'alpha', session, args: ['todo', 'independence', 'witness', 'declare', '--plan', 'p', '--task', 't1', '--owns', 'a.mjs#f'], input: null }, x.effect)
    return x.effects.filter(([name]) => name === 'clones.confirm').map(([, params]) => params)
  }
  assert.deepEqual(await run(), [{ sessionName: session, taskKey: key, verified: true }])
  for (const not of [{ answer: { ...declared, compiled: false } }, { answer: { compiled: true, declaration: { written: true, conflicts: [{ with: 't2' }] } } },
    { judged: { ...clear, coverage: 'stale' } }, { judged: { ...clear, uncovered_active_task_ids: ['t2'] } }, { holder: 'session' }]) assert.deepEqual(await run(not), [], JSON.stringify(not))
})

test('tasks.createAdhoc and tasks.archiveAdhoc: lane routing, strict validation, v7 schema, and idempotent archive', async () => {
  const adhocReq = { botId: 'bot-a', planKey: 'dm-1234', title: 'Handle DM', prompt: 'Do work', sessionName: session }
  assert.equal(latticeWriteLane('tasks.createAdhoc', adhocReq), 'project:bot-a')
  assert.equal(latticeWriteLane('tasks.archiveAdhoc', { botId: 'bot-a', planKey: 'manual-abcd' }), 'project:bot-a')
  assert.throws(() => validateLatticeRequest('tasks.createAdhoc', { ...adhocReq, planKey: 'product-plan' }, { generation: 'g' }))
  assert.throws(() => validateLatticeRequest('tasks.archiveAdhoc', { botId: 'bot-a', planKey: 'not-adhoc' }, { generation: 'g' }))

  const calls = []
  let showStatus = 'pending'
  const core = createLatticeCore({ log: () => {}, codeCharts: { maintain: async () => {} }, cli: {
    exists: async id => id === 'bot-a',
    readRetractHoldRecord: async () => ({}),
    writeRetractHoldRecord: async () => {},
    run: async ({ id, args, input, env }) => {
      calls.push({ id, args, input, env })
      if (args[0] === 'plan' && args[1] === 'create') return { exitCode: 0, stdout: '{}', stderr: '' }
      if (args[0] === 'todo' && args[1] === 'start') { showStatus = 'in-progress'; return { exitCode: 0, stdout: JSON.stringify({ status: 'in-progress' }), stderr: '' } }
      if (args[0] === 'todo' && args[1] === 'show') return { exitCode: 0, stdout: JSON.stringify({ state: { status: showStatus } }), stderr: '' }
      if (args[0] === 'todo' && args[1] === 'phase' && args[2] === 'status') return { exitCode: 1, stdout: '', stderr: JSON.stringify({ code: 'phase_gate_not_ready' }) }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    },
  } })
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: [] }
    if (method !== 'lane.release') validateLatticeEffect(method, params)
    return method === 'clones.leaseOf' ? { lease: null } : method === 'clones.bind' ? { bound: true } : { ok: true }
  }
  validateLatticeRequest('tasks.createAdhoc', adhocReq, { generation: 'g' })
  const created = await core['tasks.createAdhoc'](adhocReq, effect)
  validateLatticeResult('tasks.createAdhoc', created)
  assert.deepEqual(created, { started: true, taskKey: 'bot-a/dm-1234/run' })
  const planInput = calls.find(c => c.args[0] === 'plan').input
  assert.equal(planInput.schema, 'lattice.plan_create_input.v7')
  assert.equal(Object.hasOwn(planInput, 'title'), false, 'top-level title omitted for v7 schema')
  assert.equal(planInput.tasks[0].kind, 'task')
  assert.equal(planInput.tasks[0].lane, 'bot-a')
  assert.ok(planInput.tasks[0].purpose.includes('dm-1234'))
  assert.notEqual(planInput.tasks[0].purpose, planInput.tasks[0].title)

  validateLatticeRequest('tasks.archiveAdhoc', { botId: 'bot-a', planKey: 'dm-1234' }, { generation: 'g' })
  const archived = await core['tasks.archiveAdhoc']({ botId: 'bot-a', planKey: 'dm-1234' }, effect)
  validateLatticeResult('tasks.archiveAdhoc', archived)
  assert.deepEqual(archived, { archived: true })
  assert.ok(calls.some(c => c.args[0] === 'todo' && c.args[1] === 'retire'))
  assert.ok(calls.some(c => c.args[0] === 'todo' && c.args[1] === 'archive'))

  const absent = await core['tasks.archiveAdhoc']({ botId: 'bot-missing', planKey: 'dm-1234' }, effect)
  assert.deepEqual(absent, { archived: true })
})
