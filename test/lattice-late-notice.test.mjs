import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { projectChart } from '../src/lattice/projection.mjs'
import { lateNoticeSweep, waitAlertSweep } from '../src/lattice/wait-alerts.mjs'

const H = 3_600_000, T0 = Date.parse('2026-12-31T00:00:00Z'), iso = ms => new Date(ms).toISOString()
const card = (id, state, extra = {}) => ({ id, state, lane: 'bot-a', connections: [], ...extra })
const link = (ref, kind = 'task') => ({ kind, ref, state: 'open', since: iso(T0) })
const chart = (cards, extra = {}) => ({ projectId: 'alpha', verified: true, cards, since: new Map(cards.map(c => [c.id, iso(T0)])), ...extra })

function rig({ delivery = 'queued', failWrite = false } = {}) {
  const sent = [], told = {}, x = { sent, told, delivery }
  x.run = (at, charts, listed = ['alpha']) => lateNoticeSweep(charts, { listed: new Set(listed), told, log() {}, nowMs: T0 + at * H, ownerOf: () => 'bot-own',
    effect: async (_, params) => { sent.push(params); return { delivery: x.delivery } }, save: async () => { if (failWrite) throw new Error('disk') },
    schedules: [{ id: 's1', name: 'review' }] })
  return x
}

test('late: a run is told once per start after 1 h; one message per owner; a new start counts anew', async () => {
  const x = rig(), cards = [card('p/t1', 'in-progress'), card('p/t2', 'ready', { connections: [link('schedule:s1', 'schedule'), { kind: 'priority', since: iso(T0) }] })]
  await x.run(0.9, [chart(cards)])
  assert.equal(x.sent.length, 0)
  await x.run(1, [chart(cards)])
  assert.equal(x.sent.length, 1)
  assert.equal(x.sent[0].target, 'bot-own')
  assert.match(x.sent[0].message, /- alpha\/p\/t1 \(lane bot-a\): in progress since 2026-12-31 09:00 JST \(1 h\)\n- alpha\/p\/t2 .*waiting .* for schedule s1 「review」$/u)
  await x.run(100, [chart([cards[0]])])
  assert.equal(x.sent.length, 1)
  await x.run(102, [chart([cards[0]], { since: new Map([['p/t1', iso(T0 + 100 * H)]]) })])
  assert.equal(x.sent.length, 2)
})

test('late: a 接続 wait is told again after 1, 2, 4, 8, 16, 24, 24 h and ends with the wait', async () => {
  const x = rig(), waiting = [chart([card('p/t1', 'pending', { connections: [link('beta:q/t9')] })])], at = []
  for (let h = 1; h <= 80; h++) { const before = x.sent.length; await x.run(h, waiting); if (x.sent.length > before) at.push(h) }
  assert.deepEqual(at, [1, 2, 4, 8, 16, 32, 56, 80])
  await x.run(81, [chart([card('p/t1', 'ready')])])
  assert.deepEqual(x.told, {})
})

test('late: entries are cleared only by a verified read or an absent chart; a blocked run keeps its entry', async () => {
  const x = rig()
  await x.run(1, [chart([card('p/t1', 'in-progress'), card('p/t2', 'pending', { connections: [link('beta:q/t9')] })])])
  await x.run(2, [chart([], { verified: false })])
  assert.equal(Object.keys(x.told).length, 2)
  await x.run(3, [chart([card('p/t1', 'blocked'), card('p/t2', 'done', { connections: [link('beta:q/t9')] })])])
  assert.deepEqual(Object.keys(x.told), ['late:run:alpha/p/t1'])
  await x.run(4, [chart([card('p/t1', 'in-progress')])])
  assert.equal(x.sent.length, 1, 'unblocked: the same start is not told twice')
  await x.run(5, [], [])
  assert.deepEqual(x.told, {})
})

test('late: a send not accepted records nothing and is retried; a failed write repeats nothing', async () => {
  const x = rig({ delivery: 'unknown', failWrite: true }), charts = [chart([card('p/t1', 'in-progress')])]
  await x.run(1, charts)
  assert.deepEqual(x.told, {})
  x.delivery = 'queued'
  await x.run(2, charts)
  await x.run(3, charts)
  assert.equal(x.sent.length, 2)
})

test('late: the L28 clear step leaves late entries', async () => {
  const record = { 'late:run:alpha/p/t1': { since: iso(T0), n: 1, at: iso(T0) } }
  await waitAlertSweep({ deadlocks: [], brokenWaits: [] }, { ownerOf: () => null, fetchChain: async () => null, effect: async () => ({}), record, save: async () => {}, log() {} })
  assert.equal(Object.keys(record).length, 1)
})

test('late: the run start is the snapshot started_at', () => {
  const read = { state: 'verified', store: { members: [{ plan: { plan_key: 'p', tasks: [{ task_id: 't1' }] }, tasks: [{ task_id: 't1', status: 'in-progress', started_at: iso(T0) }], activity: { tasks: [{ task_id: 't1', started: { at: iso(T0 + H), agent: 'bot-a' } }] } }] } }
  assert.equal(projectChart({ read }).runningSince.get('p/t1'), iso(T0))
})

test('late: held tokens answer the notice, and only a chart without one is probed (L4d)', async () => {
  const asked = [], read = { state: 'verified', next_ready: [], store: { members: [] } }
  const cli = { list: async () => ['alpha', 'beta'].map(id => ({ id, name: id, createdBy: 'bot-a', source: 's' })), held: ([id]) => id === 'alpha' ? new Map([[id, 's']]) : null,
    sources: async ids => (asked.push(...ids), new Map(ids.map(id => [id, 's']))), run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }),
    coordinator: async () => ({ state: 'absent' }), readArchiveRecord: async () => ({}), writeArchiveRecord: async () => {}, readWaitAlertRecord: async () => ({}), writeWaitAlertRecord: async () => {} }
  await createLatticeCore({ cli, firstNudgeMs: 0, now: () => T0 + 4 * H, log() {} }).nudge({ projectIds: [] }, async method => method === 'members.list' ? { members: [] } : {})
  assert.deepEqual(asked, ['beta'])
})

test('late: with every chart OFF the tick still reads and tells; a restart sends nothing again', async () => {
  let clock = T0, record = {}
  const sent = [], read = { state: 'verified', next_ready: [], store: { members: [{ plan: { plan_key: 'p', tasks: [{ task_id: 't1', title: 'T', lane: 'bot-a' }] }, tasks: [{ task_id: 't1', status: 'in-progress', started_at: iso(T0) }] }] } }
  const cli = { list: async () => [{ id: 'alpha', name: 'A', createdBy: 'bot-a', source: 's' }], sources: async () => new Map([['alpha', 's']]), run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }),
    coordinator: async () => ({ state: 'absent' }), readArchiveRecord: async () => ({}), writeArchiveRecord: async () => {}, readWaitAlertRecord: async () => structuredClone(record), writeWaitAlertRecord: async value => { record = structuredClone(value) } }
  const effect = async (method, params) => method === 'members.list' ? { members: [{ id: 'bot-a', name: 'a', color: 'sky', avatarVersion: 'v1', deleting: false }] }
    : method === 'messages.send' ? (sent.push(params), { delivery: 'queued' }) : {}
  for (let restart = 0; restart < 2; restart++) {
    const core = createLatticeCore({ cli, now: () => clock, log() {} })
    clock += 4 * H
    await core.nudge({ projectIds: [] }, effect)
  }
  assert.equal(sent.length, 1)
})

const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
test('late: real Lattice: a started task and a cross-chart wait reach the chart owner', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-late-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let ahead = 0
  const sent = [], core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), firstNudgeMs: 0, now: () => Date.now() + ahead, log() {} })
  const effect = async (method, params) => method === 'members.list' ? { members: ['bot-a', 'bot-b'].map(id => ({ id, name: id, color: 'sky', avatarVersion: 'v', deleting: false })) }
    : method === 'messages.send' ? (params.message.startsWith('Lattice: tasks in charts you own') && sent.push(params), { delivery: 'queued' }) : method === 'schedules.read' ? { schedules: [] } : {}
  const run = async (from, projectId, args, input = null) => { const out = await core.run({ from, projectId, args, input }, effect); assert.equal(out.exitCode, 0, JSON.stringify(out.result)) }
  const plan = lane => ({ schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: 'one', phase_id: 'a', design_memo: 'm', lane }], hard_dependencies: [] })
  await run('bot-a', 'alpha', ['plan', 'create', '--json'], plan('bot-b'))
  await run('bot-a', 'beta', ['plan', 'create', '--json'], plan('bot-b'))
  await run('bot-b', 'alpha', ['todo', 'start', '--plan', 'p1', '--task', 't1'])
  await run('bot-b', 'beta', ['todo', 'connect', 'condition', 'add', '--plan', 'p1', '--task', 't1', '--to', 'task:alpha/p1/t1', '--reason', 'needs it'])
  await core.nudge({ projectIds: [] }, effect)
  assert.equal(sent.length, 0, 'not late yet')
  ahead = 2 * H
  await core.nudge({ projectIds: [] }, effect)
  await core.nudge({ projectIds: [] }, effect)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].target, 'bot-a')
  assert.match(sent[0].message, /- alpha\/p1\/t1 \(lane bot-b\): in progress since /u)
  assert.match(sent[0].message, /- beta\/p1\/t1 \(lane bot-b\): waiting since .* for task alpha:p1\/t1/u)
})
