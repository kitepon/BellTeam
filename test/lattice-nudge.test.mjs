import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { nudgeSweep, nudgeMessage } from '../src/lattice/nudge.mjs'
import { laneResolver } from '../src/lattice/projection.mjs'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { validateLatticeEffect, validateLatticeEffectResult, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'

const members = ['bot-a', 'bot-b', 'bot-c', 'bot-del'].map(id => ({ id, name: id === 'bot-c' ? 'Cee' : id, color: 'sky', avatarVersion: 'v1', deleting: id === 'bot-del' }))
const card = (taskId, state, lane) => ({ plan: 'p1', taskId, title: taskId.toUpperCase(), state, lane })

function rig({ charts, turns = {}, deliveries = {}, turnsFail = false }) {
  const sent = [], logs = [], reads = [], warned = new Map()
  const effect = async (method, params) => { if (method === 'turns.lastEndedAt' || method.startsWith('clones.')) throw new Error('old body');
    if (method.startsWith('clones.')) throw new Error('old body')
    if (method === 'claude.load') return {}
    if (method === 'turns.read') { reads.push(params.botIds); if (turnsFail) throw new Error('down'); return { turns } }
    assert.equal(method, 'messages.send')
    sent.push(params)
    return { delivery: deliveries[params.target] ?? 'running', deliveryId: 'd' }
  }
  return { sent, logs, reads, charts, go: () => nudgeSweep(charts, { laneOf: laneResolver(members), log: line => logs.push(line), effect, warned }) }
}

test('nudge: in-progress and startable cards, ONE prompt per lane Bot that is not working; no todo nudge, no other condition', async () => {
  const x = rig({
    charts: [
      { projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'in-progress', 'bot-a'), card('t3', 'ready', 'bot-b'), card('t4', 'ready', 'owner'),
        card('t5', 'blocked', 'bot-a'), card('t6', 'pending', 'bot-a'), card('t7', 'done', 'bot-a'), card('t8', 'retired', 'bot-a'), card('t9', 'ready', 'stranger')] },
      { projectId: 'beta', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'in-progress', 'Cee'), card('t3', 'ready', 'bot-del')] },
      { projectId: 'empty', cards: [] },
    ],
    turns: { 'bot-a': 'idle', 'bot-b': 'working', 'bot-c': 'unknown' },
  })
  const out = await x.go()
  assert.deepEqual(x.reads, [['bot-a', 'bot-b', 'bot-c'], ['bot-a'], ['bot-c']], 'owner, deleting and non-roster lanes have no seat; a lane by name resolves; each Bot to be prompted is read again right before its send')
  assert.deepEqual(x.sent.map(item => [item.from, item.target]), [['scheduler', 'bot-a'], ['scheduler', 'bot-c']], 'a working Bot is not prompted')
  const text = x.sent[0].message
  assert.ok(text.startsWith('Lattice: you are not running') && text.includes('Work on at least one now: continue in-progress tasks first.'))
  assert.ok(text.includes('your chart setup is wrong') && text.includes('do not just reply "waiting"') && text.includes('`todo retract`'), 'the head names the chart fault and the retract fix')
  assert.ok(text.includes('common rules SECTION waiting') && !text.includes('lattice todo predecessor add'), 'the head points to the common rules instead of repeating the CLI how-to (Tronie 2026-11-28)')
  assert.ok(text.split('\nChart ')[0].trimEnd().split('\n').length === 2, 'the head is two lines and no task is named to start')
  assert.ok(!text.includes('such as apple') && !text.includes('done yourself'))
  // The in-progress tasks first, then the startable ones across the charts in focus order (equal keys keep chart order).
  assert.match(text, /Run `todo start` before working on a task\.\n/)
  assert.ok(text.endsWith('\nChart alpha (bellteam MCP tool lattice, project alpha; never shell lattice):\n- p1/t2 「T2」: in progress\n- p1/t1 「T1」: can start'
    + '\nChart beta (bellteam MCP tool lattice, project beta; never shell lattice):\n- p1/t1 「T1」: can start'), text)
  assert.ok(!text.includes('t5') && !text.includes('t6') && !text.includes('t7') && !text.includes('t8'), 'stopped, waiting on prerequisites and finished cards are not prompted')
  assert.deepEqual(out, { charts: 3, prompted: 2, skipped: 1, failed: 0 })
})

test('nudge back-off: unchanged cards are re-prompted at 1, then 5, then 15 min; any change resets to 1 min (Tronie 2026-11-28)', async () => {
  const sent = []; let t = 0
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'turns.read' ? { turns: { 'bot-a': 'idle' } } : method === 'claude.load' ? {} : (sent.push(t), { delivery: 'running' })
  const again = new Map(), cards = [card('t1', 'ready', 'bot-a')]
  const tick = async min => { t = min * 60_000; await nudgeSweep([{ projectId: 'alpha', cards }], { laneOf: laneResolver(members), log() {}, effect, again, clock: () => t }) }
  for (const min of [0, 1, 2, 6, 7, 11, 12, 20, 21, 36, 37, 50, 51]) await tick(min)
  assert.deepEqual(sent.map(ms => ms / 60_000), [0, 1, 6, 21, 36, 51], 'gaps 1, 5, 15, 15, 15')
  cards.push(card('t2', 'ready', 'bot-a'))
  await tick(52)
  assert.equal(sent.at(-1) / 60_000, 52, 'a card added resets: prompted at once')
  await tick(53)
  assert.equal(sent.at(-1) / 60_000, 53, 'and the gap is 1 min again')
  cards.length = 0
  await tick(54); cards.push(card('t1', 'ready', 'bot-a'), card('t2', 'ready', 'bot-a'))
  await tick(55)
  assert.equal(sent.at(-1) / 60_000, 55, 'a tick with no entry forgets the Bot')
})

// Owner 2026-11-28 rate-limit order: a Claude seat is started only while fewer than cap Claude seats work; fairest first; others and a failed read are not capped.
function capRig({ load, turns = {} }) {
  const sent = [], logs = [], promptedAt = new Map()
  const effect = async (method, params) => { if (method === 'turns.lastEndedAt' || method.startsWith('clones.')) throw new Error('old body');
    if (method === 'claude.load') { if (load instanceof Error) throw load; return load }
    if (method === 'turns.read') return { turns: Object.fromEntries(params.botIds.map(id => [id, turns[id] ?? 'idle'])) }
    sent.push(params.target)
    return { delivery: 'running', deliveryId: 'd' }
  }
  const charts = [{ projectId: 'alpha', cards: ['bot-a', 'bot-b', 'bot-c'].map(lane => card('t-' + lane, 'ready', lane)) }]
  return { sent, logs, promptedAt, go: () => nudgeSweep(charts, { laneOf: laneResolver(members), log: line => logs.push(line), effect, promptedAt }) }
}

test('nudge cap: at or above the cap no Claude seat is prompted; below it at most cap - working, the one prompted longest ago first', async () => {
  const full = capRig({ load: { cap: 2, claude: ['bot-a', 'bot-b', 'bot-c', 'bot-x'], working: ['bot-x', 'bot-y'] } })
  assert.deepEqual(await full.go(), { charts: 1, prompted: 0, skipped: 3, failed: 0 })
  assert.deepEqual(full.sent, [])
  assert.deepEqual(full.logs, ['lattice-nudge-skip bot-a cap', 'lattice-nudge-skip bot-b cap', 'lattice-nudge-skip bot-c cap', 'lattice-nudge-cap 2/2'])
  const some = capRig({ load: { cap: 3, claude: ['bot-a', 'bot-b', 'bot-c', 'bot-x'], working: ['bot-x', 'bot-y'] } })
  some.promptedAt.set('bot-a', 5); some.promptedAt.set('bot-b', 1)
  assert.deepEqual(await some.go(), { charts: 1, prompted: 1, skipped: 2, failed: 0 })
  assert.deepEqual(some.sent, ['bot-c'], 'one place: the Bot never prompted goes before the older and the newer prompt')
  assert.ok(some.promptedAt.has('bot-c'))
  const again = capRig({ load: { cap: 3, claude: ['bot-a', 'bot-b', 'bot-c'], working: [] } })
  again.promptedAt.set('bot-a', 5); again.promptedAt.set('bot-b', 1); again.promptedAt.set('bot-c', 3)
  await again.go()
  assert.deepEqual(again.sent, ['bot-b', 'bot-c', 'bot-a'], 'three places: all are sent, longest ago first')
})

test('nudge cap: a seat that is not Claude, a seat already working and a failed claude.load are not limited', async () => {
  const other = capRig({ load: { cap: 1, claude: ['bot-a'], working: ['bot-y'] } })
  assert.deepEqual(await other.go(), { charts: 1, prompted: 2, skipped: 1, failed: 0 })
  assert.deepEqual(other.sent, ['bot-b', 'bot-c'], 'bot-a (Claude, cap full) is held; the others go')
  const failed = capRig({ load: new Error('old body') })
  assert.deepEqual(await failed.go(), { charts: 1, prompted: 3, skipped: 0, failed: 0 })
  assert.deepEqual(failed.logs, failed.sent.map(bot => `lattice-nudge-send ${bot} prompted running`))
})

test('nudge: a Bot that started a turn after the batch read is not prompted (a481)', async () => {
  const sent = [], effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read'
    ? { turns: { 'bot-a': params.botIds.length > 1 ? 'idle' : 'working', 'bot-c': 'idle' } }
    : (sent.push(params.target), { delivery: 'running' })
  const out = await nudgeSweep([{ projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'ready', 'bot-c')] }], { laneOf: laneResolver(members), log() {}, effect })
  assert.deepEqual(sent, ['bot-c'])
  assert.deepEqual(out, { charts: 1, prompted: 1, skipped: 1, failed: 0 })
})

function cooldownRig(endedAt, { reject = false, late = null } = {}) {
  let t = 1_000_000
  const sent = [], logs = [], calls = []
  const effect = async (method, params) => {
    if (method.startsWith('clones.')) throw new Error('old body')
    if (method === 'claude.load') return {}
    if (method === 'turns.read') return { turns: {} }
    if (method === 'turns.lastEndedAt') { calls.push(params.botIds); if (reject) throw new Error('unsupported'); return { endedAt: calls.length > 1 && late ? late : endedAt } }
    sent.push(params); return { delivery: 'running', deliveryId: 'd' }
  }
  const charts = [{ projectId: 'p', cards: [card('t1', 'ready', 'bot-a')] }]
  return { sent, logs, calls, at: ms => { t = ms }, go: () => nudgeSweep(charts, { laneOf: laneResolver(members), log: line => logs.push(line), effect, clock: () => t }) }
}

test('nudge: post-turn cooldown skips a Bot whose turn ended under 60 s ago, and lets go after 60 s', async () => {
  const x = cooldownRig({ 'bot-a': 1_000_000 - 59_000 })
  await x.go()
  assert.equal(x.sent.length, 0)
  assert.ok(x.logs.includes('lattice-nudge-skip bot-a post-turn-cooldown'))
  x.at(1_000_000 + 1_000) // 60 s since the end
  await x.go()
  assert.equal(x.sent.length, 1, 'self-exit: no stored lockout')
})

test('nudge: cooldown fails open on null, a clock stepped back, and an old body that rejects the effect', async () => {
  for (const x of [cooldownRig({ 'bot-a': null }), cooldownRig({ 'bot-a': 1_000_001 }), cooldownRig({}, { reject: true })]) {
    await x.go()
    assert.equal(x.sent.length, 1)
  }
})

test('nudge: cooldown re-read right before the send catches a turn that ended mid-tick', async () => {
  const x = cooldownRig({ 'bot-a': null }, { late: { 'bot-a': 999_000 } })
  await x.go()
  assert.deepEqual(x.calls, [['bot-a'], ['bot-a']])
  assert.equal(x.sent.length, 0)
  assert.ok(x.logs.includes('lattice-nudge-skip bot-a post-turn-cooldown'))
})

test('protocol: effect turns.lastEndedAt validates botIds like turns.read and endedAt values', () => {
  validateLatticeEffect('turns.lastEndedAt', { botIds: ['bot-a'] })
  for (const botIds of [[], ['a', 'a'], [''], 'bot-a', Array.from({ length: 201 }, (_, i) => 'b' + i)]) assert.throws(() => validateLatticeEffect('turns.lastEndedAt', { botIds }), { code: 'LATTICE_INVALID' })
  validateLatticeEffectResult('turns.lastEndedAt', { endedAt: { 'bot-a': 0, 'bot-b': null, 'bot-c': 1.7e12 } })
  for (const bad of [-1, NaN, Infinity, '1', undefined]) assert.throws(() => validateLatticeEffectResult('turns.lastEndedAt', { endedAt: { 'bot-a': bad } }), { code: 'LATTICE_IPC_INVALID' })
  assert.throws(() => validateLatticeEffectResult('turns.lastEndedAt', { endedAt: {}, extra: 1 }), { code: 'LATTICE_IPC_INVALID' })
})

test('nudge: a failed turns read prompts every Bot; a send not accepted counts failed and the next tick sends again', async () => {
  const x = rig({ charts: [{ projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'ready', 'bot-b')] }], turnsFail: true, deliveries: { 'bot-b': 'refused' } })
  assert.deepEqual(await x.go(), { charts: 1, prompted: 1, skipped: 0, failed: 1 })
  assert.deepEqual(x.sent.map(item => item.target), ['bot-a', 'bot-b'])
  assert.deepEqual(x.logs, ['lattice-nudge-send bot-a prompted running', `lattice-nudge-send bot-b not accepted refused code=none length=${x.sent[1].message.length}`])
  const quiet = rig({ charts: [{ projectId: 'alpha', cards: [card('t1', 'done', 'bot-a')] }] })
  assert.deepEqual(await quiet.go(), { charts: 1, prompted: 0, skipped: 0, failed: 0 })
  assert.deepEqual(quiet.reads, [], 'nothing actionable: no turn read')
})

test('nudge: a task list over 4000 chars is ONE send per Bot, bounded, the rest counted', async () => {
  const cards = Array.from({ length: 40 }, (_, i) => ({ ...card(`t${i}`, 'ready', 'bot-a'), title: 'x'.repeat(80) }))
  const sends = []
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: { 'bot-a': 'idle' } } : (sends.push(params), { delivery: 'running' })
  const out = await nudgeSweep([{ projectId: 'a', cards }], { laneOf: lane => lane, log: () => {}, effect })
  assert.equal(sends.length, 1, 'exactly one prompt')
  assert.deepEqual([out.prompted, out.failed], [1, 0])
  const text = sends[0].message
  assert.ok(text.length <= 4000)
  const shown = text.split('「').length - 1
  assert.ok(shown > 0 && shown < 40)
  assert.ok(text.endsWith(`... and ${40 - shown} more of your tasks are in progress or can start: see \`lattice status\` on each chart.`))
  const mixed = nudgeMessage([...cards.map(card => ({ projectId: 'a', card })), { projectId: 'b', card: cards[0], reassign: true }])
  validateLatticeEffect('messages.send', { from: 'scheduler', target: 'bot-a', message: mixed })
  assert.match(mixed, /on charts you created/)
  assert.equal(nudgeMessage(cards.slice(0, 2).map(c => ({ projectId: 'a', card: c }))).includes('more of your tasks'), false, 'a short list has no tail')
})

test('nudge: distinguish memory refusal from IPC failure without logging exception text', async () => {
  const logs = [], charts = [{ projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a')] }]
  for (const code of ['BOT_MEMORY_PRESSURE', 'LATTICE_EFFECT_FAILED']) {
    const effect = async method => {
      if (method === 'turns.read') return { turns: {} }
      if (method.startsWith('clones.')) throw new Error('old body')
      if (method === 'claude.load') return {}
      if (code === 'BOT_MEMORY_PRESSURE') return { delivery: 'failed', code }
      throw Object.assign(new Error('private'), { code })
    }
    await nudgeSweep(charts, { laneOf: laneResolver(members), log: line => logs.push(line), effect })
  }
  assert.match(logs[0], /not accepted failed code=BOT_MEMORY_PRESSURE length=\d+$/)
  assert.match(logs[1], /not accepted error code=LATTICE_EFFECT_FAILED length=\d+$/)
})

test('nudge a145: a card whose lane is no Bot and not the Owner goes to the chart creator in its ONE message; no creator is logged once per chart', async () => {
  const x = rig({
    charts: [
      { projectId: 'alpha', createdBy: 'bot-b', cards: [card('t1', 'ready', 'stranger'), card('t2', 'in-progress', 'bot-del'), card('t3', 'ready', ''),
        card('t4', 'ready', 'bot-a'), card('t5', 'pending', 'stranger'), card('t6', 'ready', 'owner')] },
      { projectId: 'beta', createdBy: null, cards: [card('t1', 'ready', 'ghost'), card('t2', 'ready', 'ghost')] },
      { projectId: 'gamma', createdBy: 'bot-a', cards: [card('t1', 'ready', 'ghost')] },
    ],
  })
  const out = await x.go()
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-a'])
  const creator = x.sent[0].message
  assert.ok(creator.startsWith('Lattice: on charts you created') && !creator.includes('you are not running'), 'a creator with only reassignments gets no start head')
  assert.ok(creator.includes('lattice plan revise --plan <P>') && creator.includes('lattice plan backchain --template --plan <P>') && creator.includes('`todo add` is retired'))
  assert.ok(creator.endsWith('\nChart alpha (bellteam MCP tool lattice, project alpha; never shell lattice):\n- p1/t1 「T1」: lane "stranger" is not a Bot\n- p1/t2 「T2」: lane "bot-del" is not a Bot\n- p1/t3 「T3」: lane is empty'),
    'a deleting Bot and an empty lane are no Bot; pending and Owner cards are not listed')
  const both = x.sent[1].message
  assert.ok(both.startsWith('Lattice: you are not running') && both.indexOf('Lattice: on charts you created') > both.indexOf('p1/t4'), 'own tasks first, then reassignments, one message')
  assert.ok(both.endsWith('\nChart gamma (bellteam MCP tool lattice, project gamma; never shell lattice):\n- p1/t1 「T1」: lane "ghost" is not a Bot'))
  assert.deepEqual(x.logs, ['lattice-nudge-lane beta no-creator', 'lattice-nudge-send bot-b prompted running', 'lattice-nudge-send bot-a prompted running'])
  assert.deepEqual(out, { charts: 3, prompted: 2, skipped: 0, failed: 0 })
})

test('protocol: root nudge and effect turns.read', () => {
  const context = { generation: 'g1' }
  validateLatticeRequest('nudge', { projectIds: ['alpha', 'beta'] }, context)
  validateLatticeRequest('nudge', { projectIds: [] }, context)
  validateLatticeRequest('nudge', {}, context)
  for (const params of [{ extra: true }, { projectIds: ['Bad'] }, { projectIds: ['alpha', 'alpha'] }]) {
    assert.throws(() => validateLatticeRequest('nudge', params, context), { code: 'LATTICE_INVALID' })
  }
  validateLatticeResult('nudge', { charts: 1, prompted: 0, skipped: 0, failed: 0 })
  assert.throws(() => validateLatticeResult('nudge', { charts: 1 }), { code: 'LATTICE_IPC_INVALID' })
  validateLatticeEffect('turns.read', { botIds: ['bot-a'] })
  for (const botIds of [[], ['a', 'a'], [''], 'bot-a']) assert.throws(() => validateLatticeEffect('turns.read', { botIds }), { code: 'LATTICE_INVALID' })
  validateLatticeEffectResult('turns.read', { turns: { 'bot-a': 'working', 'bot-b': 'unknown' } })
  validateLatticeEffect('claude.load', {})
  assert.throws(() => validateLatticeEffect('claude.load', { botIds: ['a'] }), { code: 'LATTICE_INVALID' })
  validateLatticeEffectResult('claude.load', { cap: 5, claude: ['bot-a'], working: [] })
  for (const bad of [{ cap: 0, claude: [], working: [] }, { cap: 5, claude: 'a', working: [] }, { cap: 5, claude: [] }]) assert.throws(() => validateLatticeEffectResult('claude.load', bad), { code: 'LATTICE_IPC_INVALID' })
  assert.throws(() => validateLatticeEffectResult('turns.read', { turns: { 'bot-a': 'busy' } }), { code: 'LATTICE_IPC_INVALID' })
})

// Task a60 (Lattice 0.99.0): a task waiting on a task of another chart is prompted only after that task is done.
const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
// d0a42588 (Lattice 0.142.4): a read between a writer's publishes goes on to the journal tail, so plan list is not refused.
test('real Lattice: plan list answers while writes run', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-writes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), log: () => {} })
  const effect = async method => method === 'members.list' ? { members: [] } : Promise.reject(new Error('old body'))
  const run = (args, input = null) => core.run({ from: 'bot-a', projectId: 'alpha', args, input }, effect)
  assert.equal((await run(['plan', 'create', '--json'], { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: 'one', phase_id: 'a', design_memo: 'm', lane: 'bot-a' }], hard_dependencies: [] })).exitCode, 0)
  let writing = true
  const writes = (async () => {
    try { for (let i = 0; i < 40; i++) assert.equal((await run(['todo', 'note', '--plan', 'p1', '--task', 't1', '--message', `n${i}`])).exitCode, 0) } finally { writing = false }
  })()
  let lists = 0
  while (writing) { assert.deepEqual((await run(['plan', 'list'])).result.plans.map(plan => plan.plan_key), ['p1']); lists++ }
  await writes
  assert.ok(lists > 5, `${lists} lists during the writes`)
})

test('real Lattice: a predecessor on another chart holds the prompt until it is done, and the snapshot names it', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-cross-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), firstNudgeMs: 0, log: () => {} })
  const sent = []
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.|lane\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'members.list' ? { members: ['bot-a', 'bot-b'].map(id => ({ id, name: id, color: 'c', avatarVersion: 'v', deleting: false })) }
    : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : method === 'schedules.read' ? { schedules: [] } : (sent.push(params), { delivery: 'queued', deliveryId: 'd' })
  const run = (from, projectId, args, input = null) => core.run({ from, projectId, args, input }, effect)
  const plan = (key, lane) => ({ schema: 'lattice.plan_create_input.v5', plan_key: key, phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: `${key} one`, phase_id: 'a', design_memo: 'm', lane }], hard_dependencies: [] })
  assert.equal((await run('bot-a', 'alpha', ['plan', 'create', '--json'], plan('p1', 'bot-a'))).exitCode, 0)
  // a102: K1/K2 on the real Lattice: the chart, its creator (the seat whose run made the store) and its token.
  const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') })
  const [row] = await cli.list()
  assert.deepEqual([row.id, row.createdBy, typeof row.source], ['alpha', 'bot-a', 'string'])
  assert.deepEqual([...await cli.sources(['alpha', 'nochart'])], [['alpha', row.source], ['nochart', null]])
  assert.equal((await run('bot-b', 'beta', ['plan', 'create', '--json'], plan('p1', 'bot-b'))).exitCode, 0)
  assert.equal((await core.nudge({ projectIds: ['alpha', 'deleted-chart'] }, effect)).charts, 1)
  assert.deepEqual(sent.map(item => item.target), ['bot-a'], 'beta is ready but OFF; a deleted chart is ignored')
  // f1 on the real Lattice (>= 0.133.0): the open read's next_ready carries the order data, and the message names the task to start first.
  const open = JSON.parse((await cli.run({ id: 'alpha', args: ['todo', 'display', 'read', '--json', '--open'] })).stdout)
  assert.deepEqual([open.next_ready.length, open.next_ready[0].severity_rank, typeof open.next_ready[0].goal_created_at, open.next_ready[0].tree_rank, open.next_ready[0].tree_severity_rank], [1, 2, 'string', 0, 2])
  // Oldest-goal focus on the real Lattice: the snapshot carries the open read's goal and tree as read (Lattice >= 0.134.0); a Lattice that names only the plan gives no focus.
  assert.equal(open.focus_plan_key, 'p1')
  const real = await core.chart({ projectId: 'alpha' }, effect)
  assert.deepEqual(real.focus, open.focus_tree_card_ids ? { planKey: 'p1', goalCardIds: open.focus_goal_card_ids, cardIds: open.focus_tree_card_ids } : null)
  if (open.focus_tree_card_ids) assert.deepEqual([open.focus_goal_card_ids, open.focus_tree_card_ids], [['p1/t1'], ['p1/t1']])
  validateLatticeResult('chart', real)
  assert.match(sent[0].message, /- p1\/t1 「p1 one」: can start/)
  sent.length = 0
  await run('bot-a', 'alpha', ['todo', 'start', '--plan', 'p1', '--task', 't1'])
  const connect = await run('bot-b', 'beta', ['todo', 'dependency', 'connect', '--from-project', 'alpha', '--from-plan', 'p1', '--from-task', 't1', '--to-plan', 'p1', '--to-task', 't1', '--reason', 'waits on alpha'])
  assert.equal(connect.exitCode, 0, connect.stderr)
  await core.nudge({ projectIds: ['alpha', 'beta'] }, effect)
  assert.deepEqual(sent.map(item => item.target), ['bot-a'], 'bot-b waits on alpha/p1/t1 and is not prompted')
  const before = await core.chart({ projectId: 'beta' }, effect)
  assert.equal(before.cards[0].state, 'pending')
  assert.deepEqual(before.externals, [{ id: 'alpha:p1/t1', projectId: 'alpha', cardId: 'p1/t1', chartName: null, title: 'p1 one', state: 'in-progress', finished: false, producer: 'bot-a' }])
  assert.deepEqual([before.edges, before.waits], [[], []], 'a 接続 is never an edge or a wait (a161)')
  assert.deepEqual(before.cards[0].connections.map(item => [item.kind, item.ref, item.reason]), [['task', 'alpha:p1/t1', 'waits on alpha']])
  await run('bot-a', 'alpha', ['todo', 'done', '--plan', 'p1', '--task', 't1', '--message', 'ok'])
  sent.length = 0
  await core.nudge({ projectIds: ['alpha', 'beta'] }, effect)
  assert.deepEqual(sent.map(item => item.target), ['bot-b', 'bot-a'], 'beta can start and alpha awaits phase closure')
  assert.match(sent[1].message, /audit_pending[\s\S]*p1\/a/u)
  assert.match(sent[0].message, /beta[\s\S]*p1\/t1 「p1 one」: can start/u)
})

test('AI stop: no sweep and no deliver while paused; after resume one current prompt at once, marked repeatable', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-stop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const clock = { now: Date.now() }, control = { paused: false, epoch: 0 }, sent = []
  const core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), firstNudgeMs: 0, now: () => clock.now, log: () => {} })
  let stopOnSend = false
  const effect = async (method, params) => { validateLatticeEffect(method, params); if (/^(turns\.lastEndedAt|clones\.)/.test(method)) throw new Error('old body')
    if (method === 'aiControl.read') return { ...control }
    if (method === 'members.list') return { members: [{ id: 'bot-a', name: 'a', color: 'c', avatarVersion: 'v', deleting: false }] }
    if (method === 'claude.load') return {}
    if (method === 'turns.read') return { turns: {} }
    if (method === 'schedules.read') return { schedules: [] }
    sent.push(params)
    return { delivery: stopOnSend ? 'stopped' : 'queued', deliveryId: null }
  }
  const input = { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: 'one', phase_id: 'a', design_memo: 'm', lane: 'bot-a' }], hard_dependencies: [] }
  assert.equal((await core.run({ from: 'bot-a', projectId: 'alpha', args: ['plan', 'create', '--json'], input }, effect)).exitCode, 0)
  const tick = async minutes => { clock.now += minutes * 60_000; return core.nudge({ projectIds: ['alpha'] }, effect) }
  sent.length = 0
  stopOnSend = true
  assert.deepEqual([(await tick(1)).prompted, sent.length], [0, 1], 'a stop that began mid-tick: nothing counted')
  stopOnSend = false
  assert.equal((await tick(1)).prompted, 1, 'nothing advanced by the stopped send')
  assert.equal(sent.at(-1).repeatable, true)
  sent.length = 0
  Object.assign(control, { paused: true, epoch: 1 })
  for (let i = 0; i < 4; i++) await tick(16)
  assert.deepEqual(await core.deliver({}, effect), { delivered: 0, failed: 0 })
  assert.equal(sent.length, 0)
  control.paused = false
  assert.equal((await tick(1)).prompted, 1)
  // A stop no tick saw: the new epoch alone drops the back-off.
  control.epoch = 2
  assert.equal((await tick(0.1)).prompted, 1)
  assert.equal((await tick(0.1)).prompted, 0, 'the back-off holds without a stop')
})

test('AI stop: an older Body without aiControl.read gets no repeatable mark', async () => {
  const x = rig({ charts: [{ projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a')] }] })
  await x.go()
  assert.ok(!('repeatable' in x.sent[0]))
})

test('nudge b25: the creator warning about one task is sent once; again only when the task changes; own tasks still repeat', async () => {
  const x = rig({ charts: [{ projectId: 'alpha', createdBy: 'bot-b', cards: [card('t1', 'ready', 'mac-bench'), card('t2', 'ready', 'bot-a')] }], deliveries: { 'bot-b': 'running' } })
  await x.go()
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-a'])
  await x.go(); await x.go()
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-a', 'bot-a', 'bot-a'], 'the creator is not warned again; the lane Bot is nudged every sweep (Owner design)')
  x.charts[0].cards[0] = card('t1', 'in-progress', 'mac-bench')
  await x.go()
  assert.equal(x.sent.at(-2).target, 'bot-b', 'a changed task (state) warns the creator again')
  x.charts[0].cards[0] = card('t1', 'ready', 'bot-c')
  await x.go()
  x.charts[0].cards[0] = card('t1', 'in-progress', 'mac-bench')
  await x.go()
  assert.equal(x.sent.filter(item => item.target === 'bot-b').length, 3, 'a task that left the warning and came back is warned again')
})

test('nudge b25: a warning that was not accepted is sent again at the next sweep', async () => {
  const x = rig({ charts: [{ projectId: 'alpha', createdBy: 'bot-b', cards: [card('t1', 'ready', 'mac-bench')] }], deliveries: { 'bot-b': 'refused' } })
  await x.go(); await x.go()
  assert.equal(x.sent.length, 2)
})

test('nudge a509: a child answers the ticks of its first 3 minutes with the empty result and does nothing; from then on it sweeps', async () => {
  const clock = { now: 1_000_000 }, calls = []
  const cli = new Proxy({}, { get: (_, name) => async () => { calls.push(String(name)); throw Object.assign(new Error('down'), { code: 'LATTICE_UNAVAILABLE' }) } })
  const core = createLatticeCore({ cli, now: () => clock.now, log: () => {} })
  const effect = async method => { calls.push(method); return {} }
  const empty = { charts: 0, prompted: 0, skipped: 0, failed: 0, filed: 0, routed: 0 }
  for (const at of [0, 60_000, 179_999]) {
    clock.now = 1_000_000 + at
    assert.deepEqual(await core.nudge({ projectIds: ['alpha', 'beta'] }, effect), empty)
  }
  assert.deepEqual(calls, [], 'nothing read, nothing sent inside the first 3 minutes')
  assert.doesNotThrow(() => validateLatticeResult('nudge', empty), 'the empty result is a valid nudge result')
  clock.now = 1_000_000 + 180_000
  assert.deepEqual(await core.nudge({ projectIds: [] }, effect), empty)
  assert.deepEqual(calls, ['aiControl.read', 'schedules.read', 'list'], 'a tick with all charts OFF reads the stop switch, the process waits (L30) and the chart list of the late-task notice (L32)')
  await core.nudge({ projectIds: ['alpha', 'beta'] }, effect).catch(() => {})
  assert.ok(calls.length > 0, 'at 3 minutes the sweep starts (it reaches for the CLI)')
})

// Connection news (README L26): first sight silent; a different state or content digest is ONE line in the lane's one message; the record advances only on an accepted send or an Owner lane.
test('news: first sight is recorded silently; a state or content change is one line in the lane\'s one sweep message; the record advances only on an accepted send', async () => {
  const record = { value: {} }, io = { read: async () => record.value, write: async value => { record.value = JSON.parse(JSON.stringify(value)) } }
  const sent = [], accept = { value: 'running' }
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: { 'bot-a': 'idle', 'bot-b': 'idle' } } : (sent.push(params), { delivery: accept.value })
  const item = (extra = {}) => ({ cardId: 'p1/t1', ref: 'other/q/x', kind: 'task', state: 'open', reason: null, content: 'c1', targetTitle: 'X', chartName: 'Other', ...extra })
  const chart = (items, cards = [{ id: 'p1/t1', plan: 'p1', taskId: 't1', title: 'T1', state: 'pending', lane: 'bot-a' }], extra = {}) => ({ projectId: 'alpha', createdBy: 'bot-b', cards, news: items, verified: true, ...extra })
  const go = items => nudgeSweep([chart(items)], { laneOf: laneResolver(members), log() {}, effect, news: io })
  await go([item()])
  assert.deepEqual([sent.length, record.value['alpha/p1/t1/other/q/x']], [0, { state: 'open', content: 'c1' }], 'first sight: recorded, nothing sent')
  await go([item({ content: 'c1' })])
  assert.equal(sent.length, 0, 'same state and digest: nothing')
  accept.value = 'failed'
  await go([item({ state: 'gone', reason: 'target_retired' })])
  assert.equal(sent.length, 1)
  assert.equal(record.value['alpha/p1/t1/other/q/x'].state, 'open', 'not accepted: the record has not advanced')
  accept.value = 'running'
  const out = await go([item({ state: 'gone', reason: 'target_retired' })])
  assert.deepEqual([sent.length, sent[1].target, out.prompted], [2, 'bot-a', 1])
  assert.ok(sent[1].message.startsWith('Lattice: something a task of yours is connected to has changed.\n') && sent[1].message.includes('- p1/t1 「T1」 is connected to other/q/x 「X」 (Other): the target was retired'), sent[1].message)
  assert.ok(!sent[1].message.includes('can start now'), 'a pending card gets no start line')
  assert.deepEqual(record.value['alpha/p1/t1/other/q/x'], { state: 'gone', content: 'c1' })
  await go([item({ state: 'gone', reason: 'target_retired' })])
  assert.equal(sent.length, 2, 'one line per change: the accepted record is not told again')
  await go([item({ state: 'open', content: 'c2' })])
  assert.equal(sent.length, 3)
  assert.ok(sent[2].message.includes('the target was reopened: the task waits again; its content also changed'), sent[2].message)
  await go([item({ state: 'open', content: 'c3' })])
  assert.ok(sent[3].message.includes("the target's content changed (title, done condition, lane or split)") && !sent[3].message.includes('reopened'), sent[3].message)
  await go([item({ state: 'open', content: null })])
  assert.equal(sent.length, 4, 'a null digest (target unread) is no change and keeps the record\'s digest')
  assert.equal(record.value['alpha/p1/t1/other/q/x'].content, 'c3')
  const ready = [{ id: 'p1/t1', plan: 'p1', taskId: 't1', title: 'T1', state: 'ready', lane: 'bot-a' }]
  await nudgeSweep([chart([item({ state: 'settled', reason: 'target_done', content: 'c3' })], ready)], { laneOf: laneResolver(members), log() {}, effect, news: io })
  assert.ok(sent.at(-1).message.includes('the target is done -> it can start now'), sent.at(-1).message)
  assert.ok(!sent.at(-1).message.includes('lattice todo start'), 'no task is told to be started')
  assert.equal(sent.filter(message => message.message.startsWith('Lattice: you are not running')).length, 1, 'a ready card also gets its own sweep line, in the same one message')
})

test('news: an Owner lane advances silently, a lane that is no Bot goes to the creator, a verified read drops rows whose entry is gone', async () => {
  const record = { value: { 'alpha/p1/t1/other/q/x': { state: 'open', content: null }, 'alpha/p1/t2/other/q/x': { state: 'open', content: null }, 'alpha/gone/t/other/q/x': { state: 'open', content: null }, 'beta/p/t/r': { state: 'open', content: null } } }
  const io = { read: async () => record.value, write: async value => { record.value = JSON.parse(JSON.stringify(value)) } }
  const sent = [], effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: { 'bot-b': 'idle' } } : (sent.push(params), { delivery: 'running' })
  const item = cardId => ({ cardId, ref: 'other/q/x', kind: 'task', state: 'settled', reason: 'target_done', content: null, targetTitle: null, chartName: null })
  const cards = [{ id: 'p1/t1', plan: 'p1', taskId: 't1', title: 'T1', state: 'pending', lane: 'owner' }, { id: 'p1/t2', plan: 'p1', taskId: 't2', title: 'T2', state: 'pending', lane: 'stranger' }]
  const out = await nudgeSweep([{ projectId: 'alpha', createdBy: 'bot-b', cards, news: [item('p1/t1'), item('p1/t2')], verified: true }, { projectId: 'beta', createdBy: 'bot-b', cards: [], news: [], verified: false }], { laneOf: laneResolver(members), log() {}, effect, news: io })
  assert.deepEqual([sent.map(message => message.target), out.prompted], [['bot-b'], 1])
  assert.ok(sent[0].message.includes('p1/t2') && !sent[0].message.includes('p1/t1 '), 'the Owner lane is not sent')
  assert.deepEqual(record.value, { 'alpha/p1/t1/other/q/x': { state: 'settled', content: null }, 'alpha/p1/t2/other/q/x': { state: 'settled', content: null }, 'beta/p/t/r': { state: 'open', content: null } },
    'both rows advanced; the row of a gone entry on a verified chart is deleted; an unverified chart keeps its rows')
})

test('nudge: a card done since the tick read is not prompted; a Bot left with nothing gets no message, others keep theirs', async () => {
  const charts = [{ projectId: 'alpha', cards: [card('t1', 'in-progress', 'bot-a'), card('t2', 'ready', 'bot-b')] }]
  const sent = []
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'turns.read' ? { turns: {} } : method === 'messages.send' ? (sent.push(params), { delivery: 'running' }) : Promise.reject(new Error(method))
  const fresh = async entries => entries.filter(entry => entry.card.taskId !== 't1')
  const out = await nudgeSweep(charts, { laneOf: laneResolver(members), log: () => {}, effect, fresh })
  assert.deepEqual(sent.map(item => item.target), ['bot-b'])
  assert.deepEqual(out, { charts: 1, prompted: 1, skipped: 1, failed: 0 })
})

test('audit_pending: projectChart extracts verified audit_pending phases and nudgeSweep prompts the owner with the exact close/review command', async () => {
  const { projectChart } = await import('../src/lattice/projection.mjs')
  const read = {
    state: 'verified',
    store: {
      members: [
        {
          plan: { plan_key: 'p-conv', phases: [{ phase_id: 'ph1', title: 'Conv', gate_policy: 'heavy' }, { phase_id: 'ph2', title: 'Done', gate_policy: 'heavy' }], tasks: [] },
          tasks: [],
          phases: [{ phase_id: 'ph1', status: 'gate_ready' }, { phase_id: 'ph2', status: 'closed_unaudited' }],
          coordination: { mode: 'conversation', declared_by: { agent: 'bot-a' } },
          activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-a' } },
        },
        {
          plan: { plan_key: 'p-enf', phases: [{ phase_id: 'ph1', title: 'Heavy', gate_policy: 'heavy' }, { phase_id: 'ph2', title: 'Rev', gate_policy: 'light' }, { phase_id: 'ph3', title: 'Rej', gate_policy: 'light' }], tasks: [] },
          tasks: [],
          phases: [{ phase_id: 'ph1', status: 'gate_ready' }, { phase_id: 'ph2', status: 'reviewing' }, { phase_id: 'ph3', status: 'rejected' }],
          coordination: { mode: 'enforced', declared_by: { agent: 'bot-b' } },
          activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-b' } },
        },
      ],
    },
  }
  const projected = projectChart({ read, members })
  assert.deepEqual(projected.auditPending, [
    { plan: 'p-conv', phaseId: 'ph1', title: 'Conv', status: 'gate_ready', auditRequired: false, owner: 'bot-a' },
    { plan: 'p-enf', phaseId: 'ph1', title: 'Heavy', status: 'gate_ready', auditRequired: true, owner: 'bot-b' },
    { plan: 'p-enf', phaseId: 'ph2', title: 'Rev', status: 'reviewing', auditRequired: false, owner: 'bot-b' },
    { plan: 'p-enf', phaseId: 'ph3', title: 'Rej', status: 'rejected', auditRequired: false, owner: 'bot-b' },
  ])
  // The phase owner is the plan's creator, not the first event of the current revision (a worker after a revise; 2026-12-06).
  const revised = { state: 'verified', store: { members: [{ plan: { plan_key: 'p-rev', phases: [{ phase_id: 'ph1', title: 'R' }], tasks: [] }, tasks: [], phases: [{ phase_id: 'ph1', status: 'gate_ready' }], created_by: { at: '2026-12-01T00:00:00Z', agent: 'bot-b' }, coordination: { mode: 'conversation' }, activity: { first: { at: '2026-12-05T00:00:00Z', agent: 'bot-a' } } }] } }
  assert.equal(projectChart({ read: revised, members }).auditPending[0].owner, 'bot-b')
  delete revised.store.members[0].created_by
  assert.equal(projectChart({ read: revised, members }).auditPending[0].owner, null)
  // Unverified reads emit no auditPending prompts.
  assert.deepEqual(projectChart({ read: { ...read, state: 'unverified' }, members }).auditPending, [])

  const sent = [], again = new Map()
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : (sent.push(params), { delivery: 'running' })
  const charts = [{ projectId: 'alpha', createdBy: 'bot-a', cards: [], auditPending: projected.auditPending }]
  let t = 0
  const out1 = await nudgeSweep(charts, { laneOf: laneResolver(members), log: () => {}, effect, again, clock: () => t })
  assert.equal(out1.prompted, 2)
  const msgA = sent.find(m => m.target === 'bot-a').message
  const msgB = sent.find(m => m.target === 'bot-b').message
  assert.ok(msgA.startsWith('Lattice: you are not running'), 'audit_pending-only prompt must match SWEEP_PROMPT prefix')
  assert.ok(msgB.startsWith('Lattice: you are not running'), 'audit_pending-only prompt must match SWEEP_PROMPT prefix')
  assert.ok(msgA.includes('lattice todo phase close-unaudited --plan p-conv --phase ph1 --reason <text>'), msgA)
  assert.ok(msgB.includes('lattice todo phase review --plan p-enf --phase ph1 --reason <text>'), msgB)
  assert.ok(!msgB.includes('close-unaudited --plan p-enf --phase ph1'), 'enforced + heavy must not offer close-unaudited')
  assert.ok(msgB.includes('lattice todo phase accept --plan p-enf --phase ph2'), msgB)
  assert.ok(msgB.includes('lattice todo phase reopen --plan p-enf --phase ph3 --reason <text>'), msgB)

  // Unchanged audit_pending respects AGAIN_MIN backoff and fresh() drops closed phases.
  t = 30_000
  const out2 = await nudgeSweep(charts, { laneOf: laneResolver(members), log: () => {}, effect, again, clock: () => t })
  assert.equal(out2.prompted, 0)
  t = 120_000
  const out3 = await nudgeSweep(charts, { laneOf: laneResolver(members), log: () => {}, effect, again, clock: () => t, fresh: async () => [] })
  assert.equal(out3.prompted, 0)
})

test('core.nudge fresh(): keeps an audit_pending phase still open and drops one closed before send', async () => {
  const makeRead = phaseStatus => ({
    state: 'verified',
    next_ready: [],
    store: {
      members: [{
        plan: { plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1', gate_policy: 'heavy' }], tasks: [] },
        tasks: [],
        phases: [{ phase_id: 'ph1', status: phaseStatus }],
        coordination: { mode: 'conversation', declared_by: { agent: 'bot-a' } },
        activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-a' } },
      }],
    },
  })
  const runCase = async closeBeforeFresh => {
    let sourceCalls = 0, readCalls = 0
    const sent = []
    const cli = { coordinator: async () => ({ state: 'absent' }),
      list: async () => [{ id: 'alpha', name: 'Alpha', createdBy: 'bot-a', source: 'tok-1' }],
      sources: async ids => new Map(ids.map(id => [id, closeBeforeFresh && ++sourceCalls > 0 ? 'tok-2' : 'tok-1'])),
      readNewsRecord: async () => ({}),
      writeNewsRecord: async () => {},
      readOwnerRecord: async () => ({}),
      writeOwnerRecord: async () => {},
      readArchiveRecord: async () => ({ alpha: { at: '2026-12-03T00:00:00Z' } }),
      runHost: async () => makeRead(closeBeforeFresh && ++readCalls > 1 ? 'closed_unaudited' : 'gate_ready'),
      displayRead: async () => makeRead(closeBeforeFresh && ++readCalls > 1 ? 'closed_unaudited' : 'gate_ready'),
      run: async () => ({ exitCode: 0, stdout: JSON.stringify(makeRead(closeBeforeFresh && ++readCalls > 1 ? 'closed_unaudited' : 'gate_ready')), stderr: '' }),
    }
    const core = createLatticeCore({ cli, firstNudgeMs: 0, log: () => {} })
    const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'members.list' ? { members: members.map(m => ({ ...m, color: 'c', avatarVersion: 'v' })) }
      : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : method === 'schedules.read' ? { schedules: [] } : (sent.push(params), { delivery: 'running' })
    const out = await core.nudge({ projectIds: ['alpha'] }, effect)
    return { out, sent }
  }
  const kept = await runCase(false)
  assert.equal(kept.out.prompted, 1)
  assert.equal(kept.sent.length, 1)
  assert.ok(kept.sent[0].message.includes('lattice todo phase close-unaudited --plan p1 --phase ph1 --reason <text>'), kept.sent[0].message)

  const dropped = await runCase(true)
  assert.equal(dropped.out.prompted, 0)
  assert.equal(dropped.out.skipped, 1)
  assert.equal(dropped.sent.length, 0)
})

test('nudge tick asks approvals.openCards once for an Owner-lane task and a failed ask is only logged (L28b wiring)', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-orphan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const logs = []
  const core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), firstNudgeMs: 0, log: line => logs.push(line) })
  const asked = []
  let fail = false
  const effect = async (method, params) => { if (method === 'turns.lastEndedAt' || method.startsWith('clones.')) throw new Error('old body');
    if (method === 'approvals.openCards') { asked.push(params); if (fail) throw Object.assign(new Error('x'), { code: 'LATTICE_EFFECT_FAILED' }); return { results: Object.fromEntries(params.tasks.map(item => [`${item.projectId}/${item.plan}/${item.taskId}`, 'open'])) } }
    return method === 'members.list' ? { members: [{ id: 'bot-a', name: 'a', color: 'c', avatarVersion: 'v', deleting: false }] }
      : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : method === 'schedules.read' ? { schedules: [] } : { delivery: 'queued', deliveryId: 'd' }
  }
  const input = { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: 'ask', phase_id: 'a', design_memo: 'm', lane: 'approval-box' }], hard_dependencies: [] }
  assert.equal((await core.run({ from: 'bot-a', projectId: 'alpha', args: ['plan', 'create', '--json'], input }, effect)).exitCode, 0)
  await core.nudge({ projectIds: ['alpha'] }, effect)
  assert.deepEqual(asked, [{ tasks: [{ projectId: 'alpha', plan: 'p1', taskId: 't1' }] }])
  assert.equal(logs.some(line => line.startsWith('lattice-orphan-check')), false)
})

test('nudge: a gemini-web seat gets MCP-tool text without shell, request_decision or schedule; others keep the standard text', async () => {
  const sent = {}, effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? { cap: 5, claude: [], working: [], geminiWeb: ['bot-a'] }
    : method === 'turns.read' ? { turns: {} } : (sent[params.target] = params.message, { delivery: 'running' })
  await nudgeSweep([{ projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'ready', 'bot-b')] }], { laneOf: laneResolver(members), log() {}, effect })
  assert.match(sent['bot-a'], /p1\/t1 「T1」: can start/)
  assert.doesNotMatch(sent['bot-a'], /request_decision|Approval Box|schedule|shell|`lattice todo/)
  assert.match(sent['bot-b'], /request_decision/)
  assert.match(sent['bot-b'], /p1\/t2 「T2」: can start/)
  validateLatticeEffectResult('claude.load', { cap: 5, claude: [], working: [], geminiWeb: ['bot-a'] })
  assert.throws(() => validateLatticeEffectResult('claude.load', { cap: 5, claude: [], working: [], geminiWeb: 'a' }), { code: 'LATTICE_IPC_INVALID' })
})

test('news: a schedule its own Bot removed advances the record silently; another remover, an unlisted id or a failed read is told as before', async () => {
  const record = { value: {} }, io = { read: async () => record.value, write: async value => { record.value = JSON.parse(JSON.stringify(value)) } }
  const sent = [], self = { ids: ['s1'], fail: false }
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: { 'bot-a': 'idle', 'bot-b': 'idle' } }
    : method === 'schedules.selfRemoved' ? (self.fail ? Promise.reject(new Error('x')) : { ids: self.ids }) : (sent.push(params), { delivery: 'running' })
  const item = (ref, state, reason = null) => ({ cardId: 'p1/t1', ref, kind: 'schedule', state, reason, content: null })
  const go = items => nudgeSweep([{ projectId: 'alpha', createdBy: 'bot-b', cards: [{ id: 'p1/t1', plan: 'p1', taskId: 't1', title: 'T1', state: 'pending', lane: 'bot-a' }], news: items, verified: true }], { laneOf: laneResolver(members), log() {}, effect, news: io })
  await go([item('s1', 'open'), item('s2', 'open')])
  await go([item('s1', 'gone', 'schedule_removed'), item('s2', 'open')])
  assert.deepEqual([sent.length, record.value['alpha/p1/t1/s1'].state], [0, 'gone'], 'self-removed: nothing sent, the record advanced')
  await go([item('s1', 'gone', 'schedule_removed'), item('s2', 'gone', 'schedule_removed')])
  assert.equal(sent.length, 1, 'another remover: told')
  assert.ok(sent[0].message.includes('is connected to s2') && sent[0].message.includes('the schedule was removed') && !sent[0].message.includes('s1'), sent[0].message)
  await go([item('s3', 'open')])
  self.fail = true
  await go([item('s3', 'gone', 'schedule_removed')])
  assert.equal(sent.length, 2, 'a failed list read is not self: told')
})

test('nudge oldest goal first (f1): startable tasks of every chart are sorted by (severity_rank, goal_created_at, plan, task) after the in-progress ones, and none is named as the task to start', async () => {
  const f = (rank, goal) => ({ rank, goal })
  const x = rig({
    charts: [
      { projectId: 'alpha', cards: [card('t1', 'ready', 'bot-a'), card('t2', 'ready', 'bot-a'), card('t3', 'in-progress', 'bot-a')],
        focus: new Map([['p1/t1', f(2, '2026-12-10T00:00:00Z')], ['p1/t2', f(2, '2026-12-01T00:00:00Z')]]) },
      { projectId: 'beta', cards: [card('t1', 'ready', 'bot-a'), card('t4', 'ready', 'bot-a'), card('t5', 'ready', 'bot-a')],
        focus: new Map([['p1/t1', f(1, '2026-12-18T00:00:00Z')], ['p1/t4', f(2, null)], ['p1/t5', f(2, '2026-12-01T00:00:00Z')]]) },
    ],
    turns: { 'bot-a': 'idle' },
  })
  await x.go()
  const text = x.sent[0].message
  const order = [...text.matchAll(/^- p1\/(t\d) 「[^」]*」: (in progress|can start)/gm)].map(match => match[1] + ':' + (match[2] === 'can start' ? 'ready' : 'working'))
  // [FATAL]/[HIGH] bugs first (beta/t1), then the oldest goal (t2 and t5 share a date: task id), then newer, undated last; in-progress tasks lead.
  // Lines are grouped under their chart header, so a chart's lines follow in the order above.
  assert.deepEqual(order, ['t3:working', 't1:ready', 't2:ready', 't5:ready', 't1:ready', 't4:ready'])
  assert.doesNotMatch(text, /Start this one|todo start --plan/)
  // A web seat gets plain words and no named task either.
  assert.doesNotMatch(nudgeMessage([{ projectId: 'beta', card: card('t1', 'ready', 'bot-a'), focus: f(1, null) }], true), /Start this one|start it now/)
})

test('core.nudge f1: the order data of Lattice open read next_ready reaches the message; an older Lattice read without it still sends', async () => {
  const plan = (key, tasks) => ({ plan: { plan_key: key, tasks: tasks.map(id => ({ task_id: id, title: id.toUpperCase(), lane: 'bot-a' })), hard_dependencies: [], joins: [] },
    tasks: tasks.map(id => ({ task_id: id, status: 'pending' })), coordination: { mode: 'conversation', declared_by: { agent: 'bot-a' } }, activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-a' }, last_at: null, tasks: [] } })
  const run = async nextReady => {
    const sent = []
    const read = { state: 'verified', next_ready: nextReady, store: { members: [plan('pnew', ['a']), plan('pold', ['b'])] } }
    const cli = { coordinator: async () => ({ state: 'absent' }), list: async () => [{ id: 'alpha', name: 'Alpha', createdBy: 'bot-a', source: 'tok' }], sources: async ids => new Map(ids.map(id => [id, 'tok'])),
      readNewsRecord: async () => ({}), writeNewsRecord: async () => {}, readOwnerRecord: async () => ({}), writeOwnerRecord: async () => {},
      run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }) }
    const core = createLatticeCore({ cli, firstNudgeMs: 0, log: () => {} })
    const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'members.list' ? { members: members.map(m => ({ ...m, color: 'c', avatarVersion: 'v' })) }
      : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : method === 'schedules.read' ? { schedules: [] } : (sent.push(params), { delivery: 'running' })
    await core.nudge({ projectIds: ['alpha'] }, effect)
    return sent[0]?.message
  }
  const dated = await run([{ plan_key: 'pnew', task_id: 'a', severity_rank: 2, goal_created_at: '2026-12-18T00:00:00Z' }, { plan_key: 'pold', task_id: 'b', severity_rank: 2, goal_created_at: '2026-11-01T00:00:00Z' }])
  assert.ok(dated.indexOf('pold/b 「B」: can start') < dated.indexOf('pnew/a 「A」: can start'), dated)
  const bug = await run([{ plan_key: 'pnew', task_id: 'a', severity_rank: 0, goal_created_at: '2026-12-18T00:00:00Z' }, { plan_key: 'pold', task_id: 'b', severity_rank: 2, goal_created_at: '2026-11-01T00:00:00Z' }])
  assert.ok(bug.indexOf('pnew/a 「A」: can start') < bug.indexOf('pold/b 「B」: can start'), bug)
  const older = await run([{ plan_key: 'pnew', task_id: 'a' }, { plan_key: 'pold', task_id: 'b' }])
  assert.ok(older.indexOf('pnew/a 「A」: can start') < older.indexOf('pold/b 「B」: can start'), older)
})

test('nudge tree order (i1): across charts (tree_severity_rank, tree_goal_created_at null last, tree_rank, projectId, plan, task) decides, so a [HIGH] tree of a side chart beats a rank-0 normal tree; no task is named', () => {
  const f = (severity, goal, rank) => ({ rank: 2, goal, tree: { severity, goal, rank } })
  const names = entries => nudgeMessage(entries).match(/^- (\S+) 「[^」]*」: can start/m)?.[1]
  const e = (projectId, id, focus) => ({ projectId, card: card(id, 'ready', 'bot-a'), focus })
  // alpha's orange tree is a new normal one (rank 0); beta's rank-1 tree holds a [HIGH] card and wins; undated trees go last; ties fall to tree_rank then chart.
  assert.equal(names([e('alpha', 't1', f(2, '2026-12-18T00:00:00Z', 0)), e('beta', 't2', f(1, '2026-12-19T00:00:00Z', 1))]), 'p1/t2')
  assert.equal(names([e('alpha', 't1', f(2, null, 0)), e('beta', 't2', f(2, '2026-12-19T00:00:00Z', 3))]), 'p1/t2')
  assert.equal(names([e('beta', 't1', f(2, '2026-12-01T00:00:00Z', 1)), e('alpha', 't2', f(2, '2026-12-01T00:00:00Z', 1))]), 'p1/t2')
  assert.equal(names([e('beta', 't1', f(2, '2026-12-01T00:00:00Z', 1)), e('alpha', 't2', f(2, '2026-12-01T00:00:00Z', 0))]), 'p1/t2')
})

test('core.nudge i1: tree_rank / tree_severity_rank / tree_goal_created_at of the open read next_ready reach the message; an older read falls back', async () => {
  const run = async nextReady => {
    const sent = []
    const plan = (key, id) => ({ plan: { plan_key: key, tasks: [{ task_id: id, title: id.toUpperCase(), lane: 'bot-a' }], hard_dependencies: [], joins: [] },
      tasks: [{ task_id: id, status: 'pending' }], coordination: { mode: 'conversation', declared_by: { agent: 'bot-a' } }, activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-a' }, last_at: null, tasks: [] } })
    const read = { state: 'verified', next_ready: nextReady, store: { members: [plan('pnew', 'a'), plan('pold', 'b')] } }
    const cli = { coordinator: async () => ({ state: 'absent' }), list: async () => [{ id: 'alpha', name: 'Alpha', createdBy: 'bot-a', source: 'tok' }], sources: async ids => new Map(ids.map(id => [id, 'tok'])),
      readNewsRecord: async () => ({}), writeNewsRecord: async () => {}, readOwnerRecord: async () => ({}), writeOwnerRecord: async () => {},
      run: async () => ({ exitCode: 0, stdout: JSON.stringify(read), stderr: '' }) }
    const core = createLatticeCore({ cli, firstNudgeMs: 0, log: () => {} })
    const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'members.list' ? { members: members.map(m => ({ ...m, color: 'c', avatarVersion: 'v' })) }
      : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} } : method === 'schedules.read' ? { schedules: [] } : (sent.push(params), { delivery: 'running' })
    await core.nudge({ projectIds: ['alpha'] }, effect)
    return sent[0]?.message
  }
  // pnew holds a [HIGH] card (tree severity 1) and is newer than pold's normal tree: it is first although pold is the orange (rank 0) task in the old key.
  const tree = await run([{ plan_key: 'pold', task_id: 'b', severity_rank: 2, goal_created_at: '2026-11-01T00:00:00Z', tree_rank: 1, tree_severity_rank: 2, tree_goal_created_at: '2026-11-01T00:00:00Z' },
    { plan_key: 'pnew', task_id: 'a', severity_rank: 2, goal_created_at: '2026-12-18T00:00:00Z', tree_rank: 0, tree_severity_rank: 1, tree_goal_created_at: '2026-12-18T00:00:00Z' }])
  assert.ok(tree.indexOf('pnew/a 「A」: can start') < tree.indexOf('pold/b 「B」: can start'), tree)
  const older = await run([{ plan_key: 'pnew', task_id: 'a', severity_rank: 2 }, { plan_key: 'pold', task_id: 'b', severity_rank: 2 }])
  assert.ok(older.indexOf('pnew/a 「A」: can start') < older.indexOf('pold/b 「B」: can start'), older)
})

// README "L26 entries never told" (#4860: a news line about a finished process wait after its own result notice).
test('news: a settled process wait and a closed card advance the record with no line, also when the card closes before the send; a gone process wait is told once', async () => {
  let record = {}
  const io = { read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } }, sent = []
  const effect = async (method, params) => /^(turns\.lastEndedAt|clones\.|aiControl\.)/.test(method) ? Promise.reject(new Error('old body')) : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: { 'bot-a': 'idle' } } : (sent.push(params.message), { delivery: 'running' })
  const item = (ref, state, kind = 'schedule') => ({ cardId: 'p/t1', ref, kind, state, reason: null, content: null, targetTitle: null, chartName: null })
  const go = (state, items, fresh) => nudgeSweep([{ projectId: 'alpha', createdBy: 'bot-a', cards: [{ id: 'p/t1', plan: 'p', taskId: 't1', title: 'T1', state, lane: 'bot-a' }], news: items, verified: true }], { laneOf: laneResolver(members), log() {}, effect, news: io, ...(fresh && { fresh }) })
  const told = () => sent.filter(message => message.includes('is connected to')).length
  await go('pending', [item('pw-1', 'open')])
  await go('ready', [item('pw-1', 'settled')])
  assert.deepEqual([told(), record['alpha/p/t1/pw-1'].state], [0, 'settled'])
  record = { 'alpha/p/t1/other/q/x': { state: 'open', content: null } }
  await go('done', [item('other/q/x', 'settled', 'task')])
  assert.deepEqual([told(), record['alpha/p/t1/other/q/x'].state], [0, 'settled'], 'no lane to prompt: still written')
  record = { 'alpha/p/t1/other/q/x': { state: 'open', content: null } }
  await go('pending', [item('other/q/x', 'settled', 'task')], async entries => entries.map(entry => ({ ...entry, card: { ...entry.card, state: 'done' } })))
  assert.deepEqual([told(), record['alpha/p/t1/other/q/x'].state], [0, 'settled'])
  await go('pending', [item('pw-2', 'open')])
  await go('ready', [item('pw-2', 'gone')])
  await go('ready', [item('pw-2', 'gone')])
  assert.equal(told(), 1)
})
