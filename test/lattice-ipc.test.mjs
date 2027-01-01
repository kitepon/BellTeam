import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLatticeChildChannel, createLatticeParentChannel } from '../src/lattice-ipc.mjs'
import { LATTICE_STATE_COMPATIBILITY, validateLatticeControl, validateLatticeControlResult, validateLatticeEffect, validateLatticeEffectResult,
  validateLatticeReady, validateLatticeRequest, validateLatticeResult, latticeWireError, latticeCliCode, latticeRunReads } from '../src/lattice-protocol.mjs'
import { waitNotificationsChildClose } from '../src/notifications-ipc.mjs'

const generation = 'builtin:fixture'
const context = { generation }
const bad = (fn, code) => assert.throws(fn, error => code ? error.code === code : true)

test('protocol: latticeRunReads names only commands that write nothing (README L3)', () => {
  for (const args of [['--version'], ['help'], ['status', '--json'], ['session-context'], ['plan', 'show', '--plan', 'p'], ['todo', 'show', '--plan', 'p', '--task', 't'],
    ['todo', 'status'], ['todo', 'blockers', '--json'], ['todo', '--help'], ['plan', 'revise', '--help'], ['plan', 'create', '--template', '--json'], ['plan', 'backchain', '--plan', 'p', '--template', '--json'], ['todo', 'display', 'read', '--json'], ['todo', 'note', 'list'], ['todo', 'notice', 'list']]) assert.equal(latticeRunReads({ args }), true, args.join(' '))
  for (const args of [['todo', 'start'], ['todo', 'note', '--message', 'x'], ['todo', 'notice', 'ack'], ['todo', 'add'], ['plan', 'create'], ['plan', 'revise'], ['todo'], [], 'status'])
    assert.equal(latticeRunReads({ args }), false, String(args))
  assert.equal(latticeRunReads({ args: ['status'], input: { a: 1 } }), false, 'an input always writes')
  assert.equal(latticeRunReads({ args: ['status'], name: '名前' }), false, 'a name renames the chart: a write (Epinel #1393)')
  assert.equal(latticeRunReads(), false)
})

test('protocol: request validators are exact', () => {
  validateLatticeRequest('charts', {}, context)
  validateLatticeRequest('chart', { projectId: 'a' }, context)
  validateLatticeRequest('chart', { projectId: 'a'.repeat(63) }, context)
  validateLatticeRequest('refresh', { projectIds: ['a', 'b-2'] }, context)
  validateLatticeRequest('history', { projectId: 'a', before: null, limit: 1 }, context)
  validateLatticeRequest('history', { projectId: 'a', before: 'h1.' + 'x'.repeat(509), limit: 100 }, context)
  for (const patch of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { before: '' }, { before: 'x'.repeat(513) }, { before: 5 }, { before: undefined }, { extra: 1 }, { projectId: 'A' }])
    bad(() => validateLatticeRequest('history', { projectId: 'a', before: null, limit: 5, ...patch }, context), patch.projectId ? 'LATTICE_PROJECT_INVALID' : 'LATTICE_INVALID')
  validateLatticeRequest('run', { from: 'bot-a', projectId: 'p1', args: ['status'], input: null }, context)
  validateLatticeRequest('run', { from: 'bot-a', projectId: 'p1', args: [], input: { a: [1] } }, context)
  bad(() => validateLatticeRequest('charts', { x: 1 }, context), 'LATTICE_INVALID')
  bad(() => validateLatticeRequest('charts', {}, { generation, extra: 1 }), 'LATTICE_INVALID')
  bad(() => validateLatticeRequest('other', {}, context), 'LATTICE_INVALID')
  for (const projectId of ['', 'A', '-a', 'a_b', 'a/b', '..', 'a'.repeat(64), 5]) bad(() => validateLatticeRequest('chart', { projectId }, context), 'LATTICE_PROJECT_INVALID')
  bad(() => validateLatticeRequest('chart', { projectId: 'a', extra: 1 }, context), 'LATTICE_INVALID')
  bad(() => validateLatticeRequest('refresh', { projectIds: [] }, context), 'LATTICE_INVALID')
  bad(() => validateLatticeRequest('refresh', { projectIds: ['a', 'a'] }, context), 'LATTICE_INVALID')
  bad(() => validateLatticeRequest('refresh', { projectIds: Array.from({ length: 51 }, (_, i) => `p${i}`) }, context), 'LATTICE_INVALID')
  validateLatticeRequest('refresh', { projectIds: Array.from({ length: 50 }, (_, i) => `p${i}`) }, context)
  bad(() => validateLatticeRequest('refresh', { projectIds: ['a', 'B'] }, context), 'LATTICE_PROJECT_INVALID')
  const run = { from: 'bot-a', projectId: 'p1', args: ['status'], input: null }
  for (const patch of [{ from: '' }, { from: 'x'.repeat(129) }, { args: 'status' }, { args: [1] }, { args: ['x'.repeat(8193)] }, { args: Array(201).fill('a') },
    { input: [] }, { input: 'x' }, { input: undefined }, { extra: 1 }]) bad(() => validateLatticeRequest('run', { ...run, ...patch }, context), 'LATTICE_INVALID')
  validateLatticeRequest('run', { ...run, args: ['x'.repeat(8192)] }, context)
  validateLatticeRequest('run', { ...run, args: Array(200).fill('a') }, context)
  validateLatticeRequest('run', { ...run, args: [], name: 'Lattice組込' }, context)
  for (const name of ['', ' a', 'a ', 'a\nb', 'x'.repeat(41), 5, null]) bad(() => validateLatticeRequest('run', { ...run, name }, context), 'LATTICE_NAME_INVALID')
  bad(() => validateLatticeRequest('run', { ...run, projectId: 'Bad' }, context), 'LATTICE_PROJECT_INVALID')
})

test('protocol: effect and its result', () => {
  const member = { id: 'a', name: 'A', color: '', avatarVersion: '', deleting: false }
  validateLatticeEffect('reminders.read', {})
  validateLatticeEffectResult('reminders.read', { default: true, charts: { a: false } })
  bad(() => validateLatticeEffectResult('reminders.read', { default: true, charts: { a: 'no' } }))
  validateLatticeEffect('members.list', {})
  bad(() => validateLatticeEffect('members.list', { x: 1 }), 'LATTICE_INVALID')
  bad(() => validateLatticeEffect('queue.read', {}), 'LATTICE_INVALID')
  validateLatticeEffectResult('members.list', { members: [member] })
  bad(() => validateLatticeEffectResult('members.list', { members: [{ ...member, extra: 1 }] }))
  bad(() => validateLatticeEffectResult('members.list', { members: [{ ...member, deleting: 'no' }] }))
  bad(() => validateLatticeEffectResult('members.list', { members: [], extra: 1 }))
  bad(() => validateLatticeEffectResult('turns.read', {}))
})

const card = { id: 'p1/t1', plan: 'p1', taskId: 't1', title: 'A', doneCondition: null, designMemo: null, state: 'ready', lane: null, producer: null,
  startedAt: null, changedAt: null, blockedReason: null, depth: 0 }
const snapshot = { schema: 'bellteam.lattice-chart.v1', epoch: 'e', version: 1, at: '2026-11-11T10:00:00.000Z', projectId: 'alpha', name: null, createdBy: null, coordinator: false, state: 'verified',
  verifiedAt: null, degraded: [], members: [{ botId: 'a', name: 'A', color: 'sky', avatarVersion: '' }], cards: [card],
  edges: [{ from: 'p1/t1', to: 'p1/t2', waiting: true }],
  waits: [{ waiter: null, waitingCard: 'p1/t2', forCard: 'p1/t1', producer: 'a', producerState: 'ready', since: null }] }
const summary = { projectId: 'alpha', name: null, coordinator: true, createdBy: null, counts: { total: 1, done: 0, working: 0, waiting: 0, blocked: 0 }, activeMembers: [], updatedAt: null, state: 'unavailable' }

test('protocol: root results are exact', () => {
  validateLatticeResult('chart', snapshot)
  validateLatticeResult('chart', { ...snapshot, history: { closed: 0 } }) // a457: optional, so a body with this validator takes an older child too
  for (const history of [{ closed: -1 }, { closed: '3' }, {}, { closed: 1, extra: 1 }, null]) bad(() => validateLatticeResult('chart', { ...snapshot, history }))
  const page = { schema: 'bellteam.lattice-history.v1', projectId: 'alpha', at: 'x', state: 'verified', closed: 3, members: [{ botId: 'a', name: 'A', color: 'sky', avatarVersion: '' }], cards: [{ ...card, state: 'done', archived: true, counted: false, connections: [] }], next: null }
  validateLatticeResult('history', page)
  validateLatticeResult('history', { ...page, next: 'h1.abc', cards: [], members: [] })
  for (const patch of [{ schema: 'x' }, { state: 'weird' }, { closed: -1 }, { next: 5 }, { cards: [{ ...card, state: 'weird' }] }, { extra: 1 }, { members: [{}] }]) bad(() => validateLatticeResult('history', { ...page, ...patch }))
  validateLatticeResult('chart', { ...snapshot, degraded: ['lattice-read', 'members'], state: 'last_verified', verifiedAt: 'x' })
  validateLatticeResult('charts', { schema: 'bellteam.lattice-charts.v1', at: 'x', charts: [summary] })
  validateLatticeResult('chart', { ...snapshot, phases: [{ id: 'p1/ph1', title: null }], cards: [{ ...card, phase: 'p1/ph1', parent: null, doneAt: null, archived: false }] }) // tree and archive keys are optional
  // Predecessors on another chart (task a60): optional externals, edge flag, unread state null.
  const ext = { id: 'other:p1/t1', projectId: 'other', cardId: 'p1/t1', chartName: null, title: null, state: null, finished: false, producer: null }
  validateLatticeResult('chart', { ...snapshot, externals: [ext, { ...ext, state: 'in-progress', title: 'T', chartName: 'O', producer: 'bot-a' }],
    edges: [{ from: 'other:p1/t1', to: 'p1/t1', waiting: true, external: true }],
    waits: [{ waiter: null, waitingCard: 'p1/t1', forCard: 'other:p1/t1', producer: null, producerState: null, since: null }] })
  for (const patch of [{ externals: [{ ...ext, projectId: 'Bad' }] }, { externals: [{ ...ext, state: 'weird' }] }, { externals: [{ ...ext, finished: null }] }, { externals: [{ ...ext, extra: 1 }] },
    { edges: [{ from: 'a', to: 'b', waiting: true, external: false }] }]) bad(() => validateLatticeResult('chart', { ...snapshot, ...patch }))
  // 接続 (a161): optional card connections and counts.connections.
  const open = { kind: 'task', state: 'open', reason: null, since: null, ref: 'other:p1/t1' }
  validateLatticeResult('chart', { ...snapshot, cards: [{ ...card, connections: [open, { ...open, kind: 'priority', ref: undefined, agent: 'a' }] }] })
  validateLatticeResult('charts', { schema: 'bellteam.lattice-charts.v1', at: 'x', charts: [{ ...summary, counts: { ...summary.counts, connections: 2 } }] })
  for (const connections of [[{ ...open, state: 'settled' }], [{ ...open, kind: 'other' }], [{ ...open, extra: 1 }], 'x']) bad(() => validateLatticeResult('chart', { ...snapshot, cards: [{ ...card, connections }] }))
  validateLatticeResult('refresh', { snapshots: [snapshot], nextRefreshMs: 2000 })
  validateLatticeResult('refresh', { snapshots: [], nextRefreshMs: 0 })
  for (const result of [{ exitCode: 0, result: { a: 1 }, stdout: null, stderr: '' }, { exitCode: null, result: null, stdout: 'text', stderr: 'LATTICE_CLI_TIMEOUT' },
    { exitCode: 1, result: [1, 'x', null], stdout: null, stderr: 'e' }]) validateLatticeResult('run', result)
  for (const patch of [{ extra: 1 }, { schema: 'x' }, { version: 0 }, { epoch: '' }, { projectId: 'Bad' }, { state: 'weird' }, { degraded: ['codes'] }, { coordinator: 1 },
    { members: [{ botId: 'a' }] }, { cards: [{ ...card, state: 'weird' }] }, { cards: [{ ...card, depth: -1 }] }, { cards: [{ ...card, extra: 1 }] },
    { edges: [{ from: 'a', to: 'b' }] }, { waits: [{ waiter: null }] }, { phases: [{ id: 'p1/ph1' }] }, { phases: 'x' }, { cards: [{ ...card, phase: 1 }] }, { cards: [{ ...card, archived: 'no' }] }, { cards: [{ ...card, doneAt: 3 }] }]) bad(() => validateLatticeResult('chart', { ...snapshot, ...patch }))
  bad(() => validateLatticeResult('charts', { schema: 'bellteam.lattice-charts.v1', at: 'x', charts: [{ ...summary, counts: { total: 1 } }] }))
  bad(() => validateLatticeResult('charts', { schema: 'bellteam.lattice-charts.v1', at: 'x', charts: [{ ...summary, createdBy: 1 }] }))
  bad(() => validateLatticeResult('refresh', { snapshots: [snapshot] }))
  bad(() => validateLatticeResult('refresh', { snapshots: [snapshot], nextRefreshMs: -1 }))
  bad(() => validateLatticeResult('run', { exitCode: '0', result: null, stdout: null, stderr: '' }))
  bad(() => validateLatticeResult('run', { exitCode: 0, result: null, stdout: null }))
  bad(() => validateLatticeResult('run', { exitCode: 0, stdout: null, stderr: '' }))
  bad(() => validateLatticeResult('nope', {}))
})

test('protocol: controls, ready and wire errors', () => {
  validateLatticeControl('initialize', { generation, mode: 'restore' })
  validateLatticeControl('quiesce', {})
  bad(() => validateLatticeControl('initialize', { generation, mode: 'other' }), 'LATTICE_CONTROL_INVALID')
  bad(() => validateLatticeControl('resume', { x: 1 }), 'LATTICE_CONTROL_INVALID')
  bad(() => validateLatticeControl('stop', {}), 'LATTICE_CONTROL_INVALID')
  validateLatticeControlResult('initialize', { stateCompatibility: LATTICE_STATE_COMPATIBILITY })
  validateLatticeControlResult('quiesce', { quiesced: false })
  validateLatticeControlResult('resume', { resumed: true })
  validateLatticeControlResult('exit', { closed: true })
  bad(() => validateLatticeControlResult('resume', { resumed: false }))
  bad(() => validateLatticeControlResult('initialize', { stateCompatibility: { state: 'x' } }), 'LATTICE_STATE_INCOMPATIBLE')
  validateLatticeReady({ versionId: null, protocolVersion: 1, stateCompatibility: LATTICE_STATE_COMPATIBILITY })
  validateLatticeReady({ versionId: 'a'.repeat(64), protocolVersion: 1, stateCompatibility: LATTICE_STATE_COMPATIBILITY })
  bad(() => validateLatticeReady({ versionId: 'zz', protocolVersion: 1, stateCompatibility: LATTICE_STATE_COMPATIBILITY }), 'LATTICE_READY_INVALID')
  bad(() => validateLatticeReady({ versionId: null, protocolVersion: 2, stateCompatibility: LATTICE_STATE_COMPATIBILITY }), 'LATTICE_READY_INVALID')
  assert.deepEqual(latticeWireError(new Error('secret path /srv'), 'unknown'), { code: 'LATTICE_OPERATION_FAILED', status: 503, outcome: 'unknown' })
  const statuses = { LATTICE_INVALID: 400, LATTICE_CONTROL_INVALID: 400, LATTICE_CHART_NOT_FOUND: 404, LATTICE_PROJECT_INVALID: 400, LATTICE_INPUT_CONFLICT: 400,
    LATTICE_COMMAND_NOT_SEAT_SURFACE: 400, LATTICE_NOT_ACCEPTED: 503, LATTICE_UNAVAILABLE: 503, LATTICE_NOT_QUIESCED: 503, LATTICE_EFFECT_FAILED: 503 }
  for (const [code, status] of Object.entries(statuses)) assert.deepEqual(latticeWireError({ code }, 'unknown'), { code, status, outcome: 'unknown' })
  // The cause rides in the code (lattice-child.md, LATTICE_UNAVAILABLE causes): named paths and CLI exit / errno codes pass, free text never does.
  for (const code of ['LATTICE_CLI_TIMEOUT', 'LATTICE_LIST_UNREAD', 'LATTICE_GENERATION_EXITING', 'LATTICE_CLI_EXIT_2', 'LATTICE_IO_EIO'])
    assert.deepEqual(latticeWireError({ code }, 'unknown'), { code, status: 503, outcome: 'unknown' })
  for (const code of ['LATTICE_CLI_EXIT_9999', 'LATTICE_IO_eio', 'LATTICE_IO_', 'spawn /srv/x failed'])
    assert.equal(latticeWireError({ code }, 'unknown').code, 'LATTICE_OPERATION_FAILED')
  assert.deepEqual([[0, ''], [2, ''], [null, 'LATTICE_CLI_TIMEOUT'], [null, 'LATTICE_CLI_SPAWN_FAILED'], [null, 'secret stderr /srv']].map(([exit, reason]) => latticeCliCode(exit, reason)),
    ['LATTICE_CLI_BAD_JSON', 'LATTICE_CLI_EXIT_2', 'LATTICE_CLI_TIMEOUT', 'LATTICE_CLI_SPAWN_FAILED', 'LATTICE_CLI_FAILED'])
})

// A fake child end of the IPC pipe: the test sends raw frames to the parent channel.
function fakeEndpoint() {
  const endpoint = new EventEmitter(), sent = []
  Object.assign(endpoint, { connected: true, send: (message, done) => { sent.push(message); done?.(); return true }, disconnect() { this.connected = false } })
  return { endpoint, sent }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5))

test('parent: an effect outside a pending root call is rejected', async () => {
  const { endpoint, sent } = fakeEndpoint()
  const effects = []
  const channel = createLatticeParentChannel(endpoint, { generation, onEffect: async (...args) => { effects.push(args); return { members: [] } } })
  endpoint.emit('message', { type: 'call', kind: 'effect', id: 1, method: 'members.list', params: {}, context: { operation: 99 } })
  await tick()
  assert.deepEqual(sent.map(message => message.type + ':' + (message.ok ?? '')), ['result:false'])
  assert.deepEqual([sent[0].error.code, sent[0].error.outcome], ['LATTICE_IPC_INVALID', 'not_accepted'])
  assert.equal(effects.length, 0)
  channel.reaped()
})

test('parent: root calls validate first, run gets a longer timeout, effects map failures to a fixed code except the two decisions outcomes', async () => {
  const { endpoint, sent } = fakeEndpoint()
  const effects = []
  let answer = async () => ({ members: [] })
  const channel = createLatticeParentChannel(endpoint, { generation, onEffect: async (...args) => { effects.push(args); return answer() } })
  await assert.rejects(channel.request('chart', { projectId: 'Bad' }), { code: 'LATTICE_PROJECT_INVALID' })
  await assert.rejects(channel.request('charts', { x: 1 }), { code: 'LATTICE_INVALID' })
  assert.equal(sent.length, 0)
  const timers = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => { timers.push(ms); return realSetTimeout(fn, ms, ...rest) }
  const root = channel.request('charts', {}); root.catch(() => {})
  const running = channel.request('run', { from: 'bot-a', projectId: 'p1', args: ['status'], input: null }); running.catch(() => {})
  globalThis.setTimeout = realSetTimeout
  assert.deepEqual(timers.slice(-2), [60000, 70000])
  const call = sent[0]
  assert.deepEqual([call.type, call.kind, call.method, call.context], ['call', 'root', 'charts', { generation }])
  const effect = (id, method, params, operation = call.id) => endpoint.emit('message', { type: 'call', kind: 'effect', id, method, params, context: { operation } })
  effect(1, 'members.list', {})
  await tick()
  assert.deepEqual(effects, [['members.list', {}]])
  answer = async () => { throw new Error('/srv/secret') }
  effect(2, 'members.list', {})
  await tick()
  assert.deepEqual(sent.at(-1).error, { code: 'LATTICE_EFFECT_FAILED', outcome: 'unknown', status: 503 })
  answer = async () => ({ members: [{ extra: 1 }] })
  effect(3, 'members.list', {})
  await tick()
  assert.equal(sent.at(-1).error.code, 'LATTICE_EFFECT_FAILED')
  answer = async () => { throw Object.assign(new Error('LATTICE_DECISIONS_REFUSED'), { code: 'LATTICE_DECISIONS_REFUSED', status: 409 }) }
  effect(4, 'members.list', {})
  await tick()
  assert.deepEqual(sent.at(-1).error, { code: 'LATTICE_DECISIONS_REFUSED', outcome: 'unknown', status: 409 })
  answer = async () => { throw Object.assign(new Error('LATTICE_DECISIONS_GONE'), { code: 'LATTICE_DECISIONS_GONE', status: 404 }) }
  effect(5, 'members.list', {})
  await tick()
  assert.deepEqual(sent.at(-1).error, { code: 'LATTICE_DECISIONS_GONE', outcome: 'unknown', status: 404 }, 'a490f: gone crosses the effect wire like refused')
  answer = async () => { throw Object.assign(new Error('LATTICE_DECISIONS_UNAVAILABLE'), { code: 'LATTICE_DECISIONS_UNAVAILABLE', status: 418 }) }
  effect(6, 'members.list', {})
  await tick()
  assert.deepEqual(sent.at(-1).error, { code: 'LATTICE_DECISIONS_UNAVAILABLE', outcome: 'unknown', status: 503 })
  effect(8, 'members.list', { x: 1 })
  await tick()
  assert.equal(sent.at(-1).error.code, 'LATTICE_INVALID')
  effect(9, 'turns.read', {})
  await tick()
  assert.equal(sent.at(-1).error.code, 'LATTICE_INVALID')
  channel.reaped()
  await assert.rejects(root, { code: 'LATTICE_IPC_DISCONNECTED' })
})

const CHILD = (base, setup = '') => `import { existsSync, unlinkSync } from 'node:fs'
import { createLatticeCore } from '${base}/src/lattice/core.mjs'
import { createLatticeDispatcher } from '${base}/src/lattice-dispatcher.mjs'
import { createLatticeChildChannel } from '${base}/src/lattice-ipc.mjs'
const read = { state: 'verified', verified_at: '2026-11-11T10:00:00.000Z', store: { members: [{ plan: { plan_key: 'p1', tasks: [{ task_id: 't1', title: 'A' }] },
  tasks: [{ task_id: 't1', status: 'in-progress' }], activity: { first: { at: '2026-11-11T10:00:00.000Z', agent: 'a' }, last_at: '2026-11-11T10:00:00.000Z', tasks: [{ task_id: 't1', changed_at: '2026-11-11T10:00:00.000Z', started: { at: '2026-11-11T10:00:00.000Z', agent: 'a' } }] }, cross_plan_dependencies: [] }] } }
const ok = value => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' })
// A 'todo slow' run stays in flight until the test writes the release file beside this script.
const release = new URL('release', import.meta.url)
const held = () => new Promise(resolve => { const timer = setInterval(() => { if (!existsSync(release)) return; clearInterval(timer); unlinkSync(release); resolve() }, 5) })
const cli = { coordinator: async () => ({ state: 'absent' }), list: async () => [{ id: 'alpha', name: 'Lattice組込', createdBy: null, source: 's1' }], sources: async ids => new Map(ids.map(id => [id, id === 'alpha' ? 's1' : null])),
  exists: async id => id === 'alpha', readOwnerRecord: async () => ({}), readArchiveRecord: async () => ({ alpha: { at: '2026-11-11T10:00:00.000Z' } }), setName: async () => {}, migrateLegacy: async () => ({ names: 0, record: false }),
  run: async ({ args, env }) => args.join(' ') === 'todo display read --json --open' ? ok({ ...read, closed: { trees: 1, tasks: 4 } })
    : args[2] === 'history' ? ok({ schema: 'lattice.todo_display_history_result.v1', state: 'verified', closed: { trees: 1, tasks: 4 }, next_cursor: null, tasks: [{ tree_id: 'p1/h', plan_key: 'p1', task_id: 'h', title: 'Old', lane: null, phase_id: 'ph', parent_task_id: null, design_memo: 'm', done_condition: null, status: 'done', done_at: '2026-11-11T09:00:00.000Z', finished_at: '2026-11-11T09:00:00.000Z', activity: { changed_at: '2026-11-11T09:00:00.000Z', started: { at: '2026-11-11T08:00:00.000Z', agent: 'a' } } }] }) : args.join(' ') === 'todo status --json' ? ok({ next_ready: [] })
    : args[0] === 'todo' && args[1] === 'slow' ? held().then(() => ok({ slow: true }))
    : args[0] === 'todo' && args[1] === 'show' ? new Promise(resolve => setTimeout(() => resolve(ok({ shown: true })), 300)) : ok({ args, seat: env.LATTICE_SEAT_ID }) }
${setup}
createLatticeChildChannel({ dispatcher: createLatticeDispatcher({ core: createLatticeCore({ cli }) }), versionId: null })
`

test('actual IPC: initialize, ready, resume, charts, chart, refresh, run, errors, quiesce, exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lattice-child-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'child.mjs')
  await writeFile(script, CHILD(new URL('..', import.meta.url).pathname.replace(/\/$/u, '')))
  const release = () => writeFile(join(dir, 'release'), '')
  const child = fork(script, [], { env: { BELLTEAM_ROOT: process.env.BELLTEAM_ROOT }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' })
  const ended = waitNotificationsChildClose(child)
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes })
  const effects = []
  const channel = createLatticeParentChannel(child, { generation, onEffect: async method => {
    effects.push(method)
    return { members: [{ id: 'a', name: 'A', color: 'sky', avatarVersion: 'v', deleting: false }] }
  } })
  t.after(async () => { child.kill('SIGKILL'); await ended; channel.reaped() })
  assert.deepEqual(await channel.control('initialize', { generation, mode: 'restore' }, 15000), { stateCompatibility: LATTICE_STATE_COMPATIBILITY })
  assert.deepEqual(await channel.ready, { versionId: null, protocolVersion: 1, stateCompatibility: LATTICE_STATE_COMPATIBILITY })
  await assert.rejects(channel.request('charts', {}), { outcome: 'not_accepted' })
  assert.deepEqual(await channel.control('resume'), { resumed: true })
  // The first list waits for the first read and is answered (BugHub d0a42588 r3), not refused.
  assert.deepEqual((await channel.request('charts', {})).charts.map(chart => [chart.projectId, chart.counts.total > 0]), [['alpha', true]])
  const first = await channel.request('chart', { projectId: 'alpha' })
  assert.deepEqual([first.version, first.members.map(member => member.name), first.cards.map(card => card.producer)], [1, ['A'], ['a']])
  const warmed = await channel.request('charts', {})
  assert.deepEqual(warmed.charts.map(chart => [chart.projectId, chart.state, chart.activeMembers]), [['alpha', 'verified', ['a']]])
  assert.deepEqual(first.history, { closed: 4 }, 'a457: the snapshot counts the closed trees')
  const page = await channel.request('history', { projectId: 'alpha', before: null, limit: 10 })
  assert.deepEqual([page.schema, page.closed, page.next, page.cards.map(card => [card.id, card.state, card.producer]), page.members.map(member => member.name)], ['bellteam.lattice-history.v1', 4, null, [['p1/h', 'done', 'a']], ['A']])
  await assert.rejects(channel.request('history', { projectId: 'alpha', before: null, limit: 101 }), { outcome: 'not_accepted' })
  assert.deepEqual((await channel.request('refresh', { projectIds: ['alpha'] })).snapshots.map(s => s.version), [1])
  assert.deepEqual((await channel.request('refresh', { projectIds: ['alpha'] })).snapshots, [])
  assert.deepEqual(await channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['status'], input: null }),
    { exitCode: 0, result: { args: ['status'], seat: 'bot-a' }, stdout: null, stderr: '' })
  await assert.rejects(channel.request('chart', { projectId: 'nope' }), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 })
  // Reads never wait behind a write (README L3, incident 2026-11-14); writes keep their order.
  const order = []
  const slow = channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'slow'], input: null }).then(() => order.push('slow run'))
  const next = channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'], input: null }).then(() => order.push('next run'))
  await channel.request('chart', { projectId: 'alpha' }).then(() => order.push('chart'))
  await channel.request('charts', {}).then(() => order.push('charts'))
  // A read-only seat run (Centi Z2: --version waited 37 s behind a write) goes beside the write too.
  await channel.request('run', { from: 'bot-b', projectId: 'alpha', args: ['--version'], input: null }).then(() => order.push('seat read'))
  // A named status run renames the chart: it waits its turn like any write.
  const named = channel.request('run', { from: 'bot-b', projectId: 'alpha', args: ['status'], input: null, name: '名前' }).then(() => order.push('named run'))
  await release()
  await Promise.all([slow, next, named])
  assert.deepEqual(order, ['chart', 'charts', 'seat read', 'slow run', 'next run', 'named run'])
  // f20: a slow write of one project holds no write of another project (lanes), while nudge and deliver share one lane.
  const lanes = []
  const slowAlpha = channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'slow'], input: null }).then(() => lanes.push('alpha slow'))
  const beta = channel.request('run', { from: 'bot-a', projectId: 'beta', args: ['todo', 'start'], input: null }).then(() => lanes.push('beta'), () => lanes.push('beta'))
  await beta
  assert.deepEqual(lanes, ['beta'], 'beta finished while alpha was still running')
  await release()
  await slowAlpha
  assert.deepEqual(lanes, ['beta', 'alpha slow'])
  // L20: the receipt and link-state reads (and the identity pair on ownerTask) pass beside a write of the same project.
  const l20 = []
  const slowL20 = channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'slow'], input: null }).then(() => l20.push('slow write'))
  const opId = '0b0f6f1e-65d9-4a53-9b0e-3f4d5a6b7c8d'
  assert.equal((await channel.request('ownerTaskReceipt', { projectId: 'alpha', operationId: opId })).outcome, 'unknown')
  assert.equal((await channel.request('ownerLinkState', { projectId: 'alpha', plan: 'p1', taskId: 't1' })).state, 'absent')
  assert.deepEqual(l20, [], 'both reads answered before the write')
  await release()
  await slowL20
  await assert.rejects(channel.request('ownerTask', { projectId: 'alpha', args: ['todo', 'start', '--plan', 'approval-box', '--task', 'dec-k-a'], input: null, operationId: opId }), { outcome: 'not_accepted' })
  // Reads under load are served, never refused for being many (Fragile 2026-12-10 18:22Z: 8 chart reads got CHILD_NOT_ACCEPTED at 8 active): 20 slow reads at once all answer.
  const shown = await Promise.all(Array.from({ length: 20 }, () => channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'show', '--plan', 'p', '--task', 't'], input: null })))
  assert.deepEqual(shown.map(value => value.exitCode), Array(20).fill(0))
  await assert.rejects(channel.request('run', { from: 'bot-a', projectId: 'alpha', args: ['setup'], input: null }), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE', status: 400 })
  assert.equal(effects.length >= 1, true)
  assert.equal(channel.snapshot().root, 0)
  assert.deepEqual(await channel.control('quiesce', {}, 15000), { quiesced: true })
  await assert.rejects(channel.request('charts', {}), { outcome: 'not_accepted' })
  await channel.control('exit')
  assert.deepEqual(await ended, { code: 0, signal: null })
  assert.equal(stderr, '')
})

test('actual IPC: quiesce cancels list hydration while an SSE refresh keeps the read it shares', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lattice-quiesce-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'child.mjs')
  await writeFile(script, CHILD(new URL('..', import.meta.url).pathname.replace(/\/$/u, ''), `
const run = cli.run
cli.run = async call => {
  if (call.args.join(' ') !== 'todo display read --json --open') return run(call)
  console.error('read started')
  await new Promise((resolve, reject) => {
    setTimeout(resolve, 200)
    call.signal?.addEventListener('abort', () => reject(call.signal.reason), { once: true })
  })
  return run(call)
}
`))
  const child = fork(script, [], { env: { BELLTEAM_ROOT: process.env.BELLTEAM_ROOT }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' })
  const ended = waitNotificationsChildClose(child)
  const channel = createLatticeParentChannel(child, { generation, onEffect: async () => ({ members: [] }) })
  t.after(async () => { child.kill('SIGKILL'); await ended; channel.reaped() })

  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const waitFor = marker => new Promise(resolve => {
    const check = () => {
      if (!stderr.includes(marker)) return
      child.stderr.off('data', check)
      resolve()
    }
    child.stderr.on('data', check)
    check()
  })
  await channel.control('initialize', { generation, mode: 'restore' })
  await channel.ready
  await channel.control('resume')
  const listing = channel.request('charts', {}).then(() => null, error => error)
  await waitFor('read started')
  const refresh = channel.request('refresh', { projectIds: ['alpha'] })
  await new Promise(resolve => setTimeout(resolve, 50))
  const [quiesced, result] = await Promise.all([channel.control('quiesce', {}, 1000), refresh])
  assert.equal(stderr.split('read started').length - 1, 1, 'one display read for the list refresh and the SSE refresh')
  assert.deepEqual(quiesced, { quiesced: true })
  await listing // a list still waiting for the first read ends with quiesce, answered or refused

  assert.deepEqual(result.snapshots.map(snapshot => snapshot.projectId), ['alpha'])
  await channel.control('resume')
  assert.equal((await channel.request('charts', {})).charts[0].counts.total, 1)
})

// Parent and child channels over an in-memory pipe, the child with a stub dispatcher that waits for its signal or a release.
async function linked(t) {
  const ends = [new EventEmitter(), new EventEmitter()], frames = []
  ends.forEach((end, i) => Object.assign(end, { connected: true, disconnect() { this.connected = false },
    send: (message, done) => { if (i === 0) frames.push(message); setImmediate(() => ends[1 - i].emit('message', structuredClone(message))); done?.(); return true } }))
  const runs = []
  const channel = createLatticeParentChannel(ends[0], { generation, onEffect: async () => ({}) })
  createLatticeChildChannel({ event: ends[1], versionId: null, dispatcher: {
    validateRequest: () => {}, disconnect: async () => {}, stopListRefresh: () => {},
    control: async method => method === 'initialize' ? { stateCompatibility: LATTICE_STATE_COMPATIBILITY } : { resumed: true },
    dispatch: (method, params, context, effect, signal) => new Promise(resolve => {
      const answer = stderr => resolve({ exitCode: 0, result: null, stdout: '', stderr })
      runs.push({ signal, answer })
      signal?.addEventListener('abort', () => answer('killed'), { once: true })
    })
  } })
  await channel.control('initialize', { generation, mode: 'bootstrap' }); await channel.ready
  await channel.control('resume')
  t.after(() => channel.dispose())
  const run = (args, options) => channel.request('run', { from: 'bot-a', projectId: 'p1', args, input: null }, options)
  return { run, runs, cancels: () => frames.filter(frame => frame.method === 'cancel').length }
}

test('F46: aborting a read run cancels it in the child; a write and plan list are never cancelled', async t => {
  const { run, runs, cancels } = await linked(t)
  const controller = new AbortController(), options = { signal: controller.signal }
  const read = run(['status'], options), write = run(['todo', 'start'], options), list = run(['plan', 'list'], options)
  while (runs.length < 3) await tick()
  assert.deepEqual(runs.map(item => !!item.signal), [true, false, false])
  controller.abort()
  assert.equal((await read).stderr, 'LATTICE_CANCELLED')
  await tick()
  assert.equal(cancels(), 1)
  runs[1].answer('wrote'); runs[2].answer('listed')
  assert.deepEqual([(await write).stderr, (await list).stderr], ['wrote', 'listed'])
  assert.equal((await run(['status'], options)).stderr, 'LATTICE_CANCELLED')
  assert.equal(runs.length, 3, 'an already aborted read sends nothing')
})

test('F46: a read that finished is left alone by a late abort', async t => {
  const { run, runs, cancels } = await linked(t)
  const controller = new AbortController()
  const read = run(['status'], { signal: controller.signal })
  while (!runs.length) await tick()
  runs[0].answer('done')
  assert.equal((await read).stderr, 'done')
  await tick(); controller.abort(); await tick()
  assert.equal(cancels(), 0, 'the listener is gone')
})

test('lane.release frees the write lane of both ends while the write still runs; the drain still waits for it', async t => {
  const ends = [new EventEmitter(), new EventEmitter()]
  ends.forEach((end, i) => Object.assign(end, { connected: true, disconnect() { this.connected = false },
    send: (message, done) => { setImmediate(() => ends[1 - i].emit('message', structuredClone(message))); done?.(); return true } }))
  const runs = [], body = []
  const channel = createLatticeParentChannel(ends[0], { generation, onEffect: async method => { body.push(method); return {} } })
  createLatticeChildChannel({ event: ends[1], versionId: null, dispatcher: {
    validateRequest: () => {}, disconnect: async () => {}, stopListRefresh: () => {},
    control: async method => method === 'initialize' ? { stateCompatibility: LATTICE_STATE_COMPATIBILITY } : { resumed: true },
    dispatch: (method, params, context, effect) => new Promise(resolve => runs.push({ effect, answer: () => resolve({ exitCode: 0, result: null, stdout: '', stderr: '' }) }))
  } })
  await channel.control('initialize', { generation, mode: 'bootstrap' }); await channel.ready
  await channel.control('resume')
  t.after(() => channel.dispose())
  const run = () => channel.request('run', { from: 'bot-a', projectId: 'p1', args: ['todo', 'start'], input: null })
  const first = run(), second = run()
  let freed = false, answered = false
  first.laneFree.then(() => { freed = true }); first.then(() => { answered = true })
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual([runs.length, freed], [1, false], 'the second write waits behind the first')
  await runs[0].effect('lane.release', {})
  while (runs.length < 2) await tick()
  assert.deepEqual([freed, answered, body], [true, false, []], 'released, not answered, never passed to the body')
  runs[0].answer(); runs[1].answer()
  await Promise.all([first, second, second.laneFree])
})
