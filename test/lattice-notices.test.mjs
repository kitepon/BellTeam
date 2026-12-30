import assert from 'node:assert/strict'
import test from 'node:test'
import { createNoticeDelivery, noticeMessage, NOTICE_SLICE } from '../src/lattice/notices.mjs'
import { createLatticeEffects, createLatticeFacade } from '../src/lattice-facade.mjs'
import { validateLatticeEffect, validateLatticeEffectResult, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'

const roster = ids => ids.map(id => ({ id, name: id, color: 'sky', avatarVersion: 'v1', deleting: false }))
const notice = (id, lane, extra = {}) => ({ notice_id: id, plan_key: 'p1', plan_version: 'v1', task_id: `t-${id}`, title: `Task ${id}`, lane,
  done_condition: 'shipped', coordination_mode: 'conversation', next_action: `lattice todo start --plan p1 --task t-${id}`,
  triggers: [{ plan_key: 'p1', task_id: 't0', kind: 'done', actor: { agent: 'bot-a' } }], ...extra })
// The Bots in `agents` ran `todo connect priority` on it (plain lane notices are abolished; only waiters are sent).
const waits = (...agents) => ({ waiting: agents.map(agent => ({ agent, since: '2026-11-12T09:00:00.000Z', reason: null })), waiting_digest: 'w', acked_recipients: [] })

function rig({ listed = [], ackFails = false } = {}) {
  const calls = [], sent = [], logs = [], reads = []
  const world = { listed, deliveries: {}, switches: { default: true, charts: {} } }
  const run = async (id, args) => {
    calls.push([id, ...args].join(' '))
    if (args[2] === 'list') return { notices: world.listed }
    if (args[2] === 'ack') { if (ackFails) throw Object.assign(new Error('x'), { code: 'LATTICE_CLI_EXIT_1' }); return { acked: [] } }
    throw new Error(`unexpected ${args}`)
  }
  const effect = async (method, params) => {
    if (method.startsWith('clones.')) throw new Error('old body')
    if (method === 'claude.load') return {}
    if (method === 'reminders.read') { reads.push(method); if (!world.switches) throw new Error('down'); return world.switches }
    assert.equal(method, 'messages.send')
    sent.push(params)
    const delivery = world.deliveries[params.target] ?? 'running'
    if (delivery === 'throw') throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID' })
    return { delivery, deliveryId: delivery === 'refused' ? null : 'd1' }
  }
  const real = createNoticeDelivery({ run, log: line => logs.push(line) })
  // Acks run behind the call (README L11a); these tests read them once the queue is empty.
  const settled = name => async (...args) => { const value = await real[name](...args); await real.idle(); return value }
  const delivery = { ...real, afterRun: settled('afterRun'), deliverAll: settled('deliverAll'), deliverUnvisited: settled('deliverUnvisited') }
  return { delivery, calls, sent, logs, world, effect, reads }
}

test('AI stop: a send answered stopped is not a failure; the chart is listed again at the next tick, unacked', async () => {
  const x = rig()
  x.world.deliveries['bot-b'] = 'stopped'
  const out = await x.delivery.deliverAll(['alpha'], { roster: roster(['bot-a', 'bot-b']), effect: x.effect })
  assert.deepEqual(out, { delivered: 0, failed: 0 })
  x.world.listed = [notice('n1', 'bot-b', waits('bot-b'))]
  await x.delivery.deliverAll(['alpha'], { roster: roster(['bot-a', 'bot-b']), effect: x.effect })
  assert.ok(x.delivery.hasUnvisited())
  assert.ok(!x.calls.some(call => call.includes('ack')))
  x.world.deliveries['bot-b'] = 'running'
  assert.deepEqual(await x.delivery.deliverUnvisited({ roster: roster(['bot-a', 'bot-b']), effect: x.effect }), { delivered: 1, failed: 0 })
})

test('notices: a plain notice (no waiter) is acked with no message; a waiting lane is sent from the releasing Bot', async () => {
  const x = rig()
  const notices = [notice('n1', 'bot-b', waits('bot-b')), notice('n2', 'bot-b'), notice('n3', 'owner'), notice('n4', 'bot-a', waits('bot-a')), notice('n5', 'bot-gone')]
  await x.delivery.afterRun('alpha', { notices }, { from: 'bot-a', roster: roster(['bot-a', 'bot-b']), effect: x.effect })
  assert.deepEqual(x.sent.map(item => [item.from, item.target]), [['bot-a', 'bot-b']], 'the 1-minute sweep prompts the idle lane; only waiters get a notice')
  assert.match(x.sent[0].message, /information, not a request[\s\S]*p1\/t-n1 「Task n1」 on chart alpha \(lane bot-b\), which you are waiting for [^\n]*can start now \(prerequisite done of p1\/t0 by bot-a\)\.\nWhether and when to start is your call[\s\S]*For reference, if you start it: lattice todo start/)
  assert.doesNotMatch(x.sent[0].message, /^Next:/m, 'next_action is never phrased as an instruction')
  // the releasing Bot's own notice is acked without a message (it sees it in its tool result); plain notices of any lane are acked unsent
  assert.deepEqual(x.calls, ['alpha todo notice ack --lane bot-b --notice n1,n2', 'alpha todo notice ack --lane owner --notice n3',
    'alpha todo notice ack --lane bot-a --notice n4', 'alpha todo notice ack --lane bot-gone --notice n5'])
})

test('notices: R3 - a lane is told at once only when the reminder of the chart of its task is OFF; ON acks unsent; priority waiters and audit findings are unchanged', async () => {
  const x = rig()
  const connection = (id, chart, lane, kind = 'connection_settled') => ({ notice_id: id, kind, project_id: chart, plan_key: 'p1', task_id: `t-${id}`, title: `Task ${id}`, lane,
    reason: 'target_done', waiting: [], waiting_digest: 'nw', acked_recipients: [], summary: `p1/t-${id} 「Task ${id}」: the target is done.` })
  x.world.switches = { default: true, charts: { off: false } }
  const notices = [connection('c1', 'off', 'bot-b'), connection('c2', 'on', 'bot-b'), connection('c3', 'off', 'bot-b', 'connection_removed'), notice('n1', 'bot-c'), notice('n2', 'bot-b', waits('bot-c'))]
  await x.delivery.afterRun('off', { notices }, { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c']), effect: x.effect })
  assert.match(x.sent[0].message, /on chart off: p1\/t-c1 「Task c1」: the target is done\.$/u, 'the connection notice carries the waiting chart and the contract summary')
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-b', 'bot-c', 'bot-c', 'bot-b'], 'c1 and c3, n1 (chart off), n2 (its priority waiter bot-c, then its lane bot-b); c2 (chart on) is unsent')
  assert.deepEqual(x.calls.filter(call => call.includes('ack')).sort(), ['off todo notice ack --lane bot-b --notice c1,c3,n2', 'off todo notice ack --lane bot-c --notice n1', 'on todo notice ack --lane bot-b --notice c2'])
  assert.equal(x.reads.length, 1, 'one switch read per call')
  const y = rig()
  y.world.switches = null
  await y.delivery.afterRun('alpha', { notices: [connection('c4', 'alpha', 'bot-b')] }, { from: 'bot-a', roster: roster(['bot-a', 'bot-b']), effect: y.effect })
  assert.deepEqual(y.sent.map(item => item.target), ['bot-b'], 'an unreadable setting counts as OFF')
})

test('notices: an audit finding goes to its lane Bot only (no waiter needed), falls to the chart creator for a non-Bot lane, never to the Owner lane', async () => {
  const x = rig()
  const finding = (id, lane, extra = {}) => ({ notice_id: id, kind: 'audit_finding', plan_key: 'p1', task_id: `t-${id}`, title: `Task ${id}`, lane, finding: 'unused_output',
    why: 'its result reaches no goal', proposed_change: 'link it', related_task_ids: [], chart_owner: 'bot-c', waiting: [], waiting_digest: 'nw', acked_recipients: [],
    summary: `p1/t-${id} 「Task ${id}」: its result reaches no goal. Proposed: link it. Report this to the chart owner bot-c.`, ...extra })
  const notices = [finding('f1', 'bot-b'), finding('f2', 'bot-gone'), finding('f3', 'owner'), finding('f4', 'bot-a'), notice('n1', 'bot-b', waits('bot-b'))]
  await x.delivery.afterRun('alpha', { notices }, { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c']), effect: x.effect })
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-c', 'bot-b'], 'f1 to its lane, f2 to the creator, f3 (Owner) and f4 (the writer) unsent, the waiter path unchanged')
  assert.match(x.sent[0].message, /^Lattice audit finding \(advice, not an order\) on chart alpha: p1\/t-f1 「Task f1」: its result reaches no goal\. Proposed: link it\. Report this to the chart owner bot-c\.$/u)
  assert.match(x.sent[2].message, /can start now/u)
  assert.deepEqual(x.calls.filter(call => call.includes('ack')), ['alpha todo notice ack --lane bot-b --notice f1,n1', 'alpha todo notice ack --lane bot-gone --notice f2', 'alpha todo notice ack --lane owner --notice f3', 'alpha todo notice ack --lane bot-a --notice f4'])
})

test('notices: a failed or refused send stays unacked and is re-listed at the next run; notices:null re-lists at once', async () => {
  const x = rig()
  const context = { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c']), effect: x.effect }
  x.world.deliveries = { 'bot-b': 'failed', 'bot-c': 'refused' }
  await x.delivery.afterRun('alpha', { notices: [notice('n1', 'bot-b', waits('bot-b')), notice('n2', 'bot-c', waits('bot-c'))] }, context)
  assert.deepEqual(x.calls, [], 'failed and refused are not acked, not retried in the same run')
  x.world.deliveries = { 'bot-c': 'refused' }; x.world.listed = [notice('n1', 'bot-b', waits('bot-b'))]; x.calls.length = 0; x.sent.length = 0
  await x.delivery.afterRun('alpha', { exitCode: 0 }, context)
  assert.deepEqual([x.calls, x.sent.map(item => item.from)], [['alpha todo notice list --json', 'alpha todo notice ack --lane bot-b --notice n1'], ['bot-a']],
    'recovery sends from the trigger actor when it is a roster Bot')
  x.calls.length = 0
  await x.delivery.afterRun('alpha', { exitCode: 0 }, context)
  assert.deepEqual(x.calls, [], 'nothing pending: no list')
  x.world.listed = [notice('n9', 'bot-b', { ...waits('bot-b'), triggers: [{ plan_key: 'p1', task_id: 't0', kind: 'done', actor: { agent: 'kite' } }] })]; x.sent.length = 0
  await x.delivery.afterRun('alpha', { notices: null, notices_unavailable: 'x' }, context)
  assert.deepEqual([x.calls.at(-2), x.sent.map(item => item.from)], ['alpha todo notice list --json', ['scheduler']])
})

test('notices: old body (effect refused) keeps everything unacked; empty roster waits; ack failure keeps the chart pending', async () => {
  const x = rig()
  x.world.deliveries = { 'bot-b': 'throw' }
  await x.delivery.afterRun('alpha', { notices: [notice('n1', 'bot-b', waits('bot-b'))] }, { from: 'bot-a', roster: roster(['bot-b']), effect: x.effect })
  assert.deepEqual(x.calls, [])
  const y = rig()
  await y.delivery.afterRun('alpha', { notices: [notice('n1', 'bot-b', waits('bot-b'))] }, { from: 'bot-a', roster: [], effect: y.effect })
  assert.deepEqual([y.sent, y.calls], [[], []])
  y.world.listed = [notice('n1', 'bot-b', waits('bot-b'))]
  await y.delivery.afterRun('alpha', {}, { from: 'bot-a', roster: roster(['bot-b']), effect: y.effect })
  assert.equal(y.sent.length, 1, 'the next run with a roster recovers it')
  const z = rig({ ackFails: true })
  await z.delivery.afterRun('alpha', { notices: [notice('n1', 'bot-b', waits('bot-b'))] }, { from: 'bot-a', roster: roster(['bot-b']), effect: z.effect })
  assert.deepEqual(z.logs, ['lattice-notice-ack alpha LATTICE_CLI_EXIT_1'])
  z.world.listed = []
  await z.delivery.afterRun('alpha', {}, { from: 'bot-a', roster: roster(['bot-b']), effect: z.effect })
  assert.equal(z.calls.at(-1), 'alpha todo notice list --json')
})

test('notices: a waiting notice wakes every roster waiter, tells a non-lane waiter who starts it, and acks once under the lane', async () => {
  const x = rig()
  const waiting = [{ agent: 'bot-b', since: '2026-11-12T09:00:00.000Z', reason: null }, { agent: 'bot-c', since: '2026-11-12T09:01:00.000Z', reason: 'needs the API' },
    { agent: 'owner', since: '2026-11-12T09:02:00.000Z', reason: null }]
  const notices = [notice('n1', 'bot-b', { waiting, waiting_digest: 'w1', acked_recipients: [] }),
    notice('n2', 'owner', { waiting: [waiting[1]], waiting_digest: 'w2', acked_recipients: [] }),
    notice('n3', 'bot-b', { waiting: [waiting[1]], waiting_digest: 'w3', acked_recipients: ['bot-b'] })]
  await x.delivery.afterRun('alpha', { notices }, { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c']), effect: x.effect })
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b', 'bot-c', 'bot-c', 'bot-c'], 'owner is never sent; n3 skips bot-b (already informed)')
  assert.match(x.sent[0].message, /\(lane bot-b\), which you are waiting for \(優先接続 since 2026-11-12T09:00:00.000Z\), can start now[\s\S]*Whether and when to start is your call[\s\S]*For reference, if you start it/)
  assert.match(x.sent[1].message, /which you are waiting for \(優先接続 since 2026-11-12T09:01:00.000Z: needs the API\)[\s\S]*\nThe lane bot-b starts it; your 優先接続 ends when it is started or retired/)
  assert.doesNotMatch(x.sent[1].message, /For reference/, 'start command only for the lane')
  assert.deepEqual(x.calls, ['alpha todo notice ack --lane bot-b --notice n1,n3', 'alpha todo notice ack --lane owner --notice n2'])
})

test('notices: a failed waiter keeps the notice unacked; the retry wakes only that waiter, then acks', async () => {
  const x = rig()
  const context = { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c']), effect: x.effect }
  const n1 = notice('n1', 'bot-b', { waiting: [{ agent: 'bot-c', since: '2026-11-12T09:01:00.000Z', reason: null }], waiting_digest: 'w1', acked_recipients: [] })
  x.world.deliveries = { 'bot-c': 'failed' }
  await x.delivery.afterRun('alpha', { notices: [n1] }, context)
  assert.deepEqual([x.sent.map(item => item.target), x.calls], [['bot-c'], []], 'the lane did not wait: not sent')
  x.world.deliveries = {}; x.world.listed = [n1]; x.sent.length = 0
  await x.delivery.afterRun('alpha', { exitCode: 0 }, context)
  assert.deepEqual([x.sent.map(item => item.target), x.calls], [['bot-c'], ['alpha todo notice list --json', 'alpha todo notice ack --lane bot-b --notice n1']])
})

test('notices: only a confirmed acceptance covers a recipient; refused / unknown / unrecognized retry until accepted, accepted ones are not woken twice', async () => {
  const x = rig()
  const context = { from: 'bot-a', roster: roster(['bot-a', 'bot-b', 'bot-c', 'bot-d', 'bot-e']), effect: x.effect }
  const waiting = ['bot-c', 'bot-d', 'bot-e'].map(agent => ({ agent, since: '2026-11-12T09:01:00.000Z', reason: null }))
  const n1 = notice('n1', 'bot-b', { waiting, waiting_digest: 'w1', acked_recipients: [] })
  x.world.deliveries = { 'bot-c': 'refused', 'bot-d': 'unknown', 'bot-e': 'mystery' }
  await x.delivery.afterRun('alpha', { notices: [n1] }, context)
  assert.deepEqual([x.sent.map(item => item.target), x.calls], [['bot-c', 'bot-d', 'bot-e'], []], 'nothing acked')
  x.world.listed = [n1]; x.sent.length = 0
  x.world.deliveries = { 'bot-c': 'queued', 'bot-d': 'unknown', 'bot-e': 'steered' }
  await x.delivery.afterRun('alpha', { exitCode: 0 }, context)
  assert.deepEqual([x.sent.map(item => item.target), x.calls], [['bot-c', 'bot-d', 'bot-e'], ['alpha todo notice list --json']], 'every waiter retried; unknown still unacked')
  x.sent.length = 0; x.calls.length = 0; x.world.deliveries = { 'bot-d': 'delivered' }
  const out = await x.delivery.deliverAll(['alpha'], { roster: context.roster, effect: x.effect })
  assert.deepEqual([out, x.sent.map(item => item.target), x.calls], [{ delivered: 1, failed: 0 }, ['bot-d'], ['alpha todo notice list --json', 'alpha todo notice ack --lane bot-b --notice n1']],
    'the next generation retries only bot-d, then acks once')
})

test('notices: deliverAll lists every chart under its lock and sends at most NOTICE_SLICE', async () => {
  const x = rig({ listed: Array.from({ length: NOTICE_SLICE + 5 }, (_, i) => notice(`n${i}`, 'bot-b', waits('bot-b'))) })
  const locked = []
  const out = await x.delivery.deliverAll(['alpha', 'beta'], { roster: roster(['bot-b']), effect: x.effect, lock: (id, fn) => { locked.push(id); return fn() } })
  assert.deepEqual([out, x.sent.length, locked], [{ delivered: NOTICE_SLICE, failed: 0 }, NOTICE_SLICE, ['alpha']])
  assert.ok(noticeMessage('alpha', notice('n', 'bot-b', { title: 'x'.repeat(5000) })).length <= 4000)
})

test('notices: deliverAll stops listing after its time limit; the next tick(s) list the rest, each bounded the same way, then nothing is left', async () => {
  const x = rig({ listed: [] })
  let clock = 0
  const ctx = { roster: roster(['bot-b']), effect: x.effect, now: () => clock, limitMs: 15 }
  const seen = []
  const run = x.delivery.deliverAll.bind(x.delivery)
  const ids = ['a', 'b', 'c', 'd', 'e']
  const list = (id, fn) => { seen.push(id); clock += 10; return fn() }
  await run(ids, { ...ctx, lock: list })
  assert.deepEqual(seen, ['a', 'b'], 'the second chart used up the limit')
  clock = 0; await x.delivery.deliverUnvisited({ ...ctx, lock: list })
  assert.deepEqual(seen, ['a', 'b', 'c', 'd'])
  clock = 0; await x.delivery.deliverUnvisited({ ...ctx, lock: list })
  clock = 0; await x.delivery.deliverUnvisited({ ...ctx, lock: list })
  assert.deepEqual(seen, ['a', 'b', 'c', 'd', 'e'], 'every chart is listed once, none twice')
})

test('protocol: deliver root and messages.send effect', () => {
  const bad = fn => assert.throws(fn)
  validateLatticeRequest('deliver', {}, { generation: 'g' })
  bad(() => validateLatticeRequest('deliver', { x: 1 }, { generation: 'g' }))
  validateLatticeResult('deliver', { delivered: 1, failed: 0 })
  bad(() => validateLatticeResult('deliver', { delivered: -1, failed: 0 }))
  validateLatticeEffect('messages.send', { from: 'bot-a', target: 'bot-b', message: 'm' })
  bad(() => validateLatticeEffect('messages.send', { from: 'bot-a', target: 'bot-b', message: '' }))
  bad(() => validateLatticeEffect('messages.send', { from: 'bot-a', target: 'bot-b', message: 'x'.repeat(4001) }))
  bad(() => validateLatticeEffect('messages.send', { from: 'bot-a', target: 'bot-b' }))
  validateLatticeEffectResult('messages.send', { delivery: 'running', deliveryId: 'd' })
  validateLatticeEffectResult('messages.send', { delivery: 'refused', deliveryId: null, code: 'BOT_NOT_FOUND' })
  bad(() => validateLatticeEffectResult('messages.send', { delivery: '', deliveryId: 'd' }))
})

test('effects: messages.send goes through messenger.sendmessage; permanent refusals become refused, others throw', async () => {
  const seen = []
  let fail = null
  const messenger = { sendmessage: async value => { seen.push(value); if (fail) throw new Error(fail); return { delivery: 'running', delivery_id: 'd1', from: value.from, target: value.target } } }
  const effect = createLatticeEffects({ bots: { listForClient: async () => [] }, messenger })
  assert.deepEqual(await effect('messages.send', { from: 'bot-a', target: 'bot-b', message: 'm' }), { delivery: 'running', deliveryId: 'd1' })
  assert.deepEqual(seen, [{ from: 'bot-a', target: 'bot-b', message: 'm' }])
  fail = 'BOT_NOT_FOUND: bot-b'
  assert.deepEqual(await effect('messages.send', { from: 'bot-a', target: 'bot-b', message: 'm' }), { delivery: 'refused', deliveryId: null, code: 'BOT_NOT_FOUND' })
  const before = seen.length
  for (const params of [{ from: 'user', target: 'bot-b', message: 'm' }, { from: 'bot-a', target: 'user', message: 'm' }])
    assert.deepEqual(await effect('messages.send', params), { delivery: 'refused', deliveryId: null, code: 'LATTICE_SEND_USER_NOT_ALLOWED' })
  assert.equal(seen.length, before, "'user' never reaches the messenger")
  fail = 'AI_PAUSED'
  await assert.rejects(effect('messages.send', { from: 'bot-a', target: 'bot-b', message: 'm' }), /AI_PAUSED/)
})

test('facade: deliver is one root call; a refusing (old) child is swallowed', async () => {
  const calls = []
  let refuse = false
  const facade = createLatticeFacade({ controller: { request: async (method, params) => { calls.push([method, params]); if (refuse) throw Object.assign(new Error('x'), { code: 'LATTICE_INVALID' }); return { delivered: 2, failed: 0 } } } })
  assert.deepEqual(await facade.deliver(), { delivered: 2, failed: 0 })
  refuse = true
  assert.equal(await facade.deliver(), null)
  assert.deepEqual(calls, [['deliver', {}], ['deliver', {}]])
})

test('notices: an ack runs behind the call, one per chart at a time; queued ids are not queued twice and an acked notice is not sent again (L11a)', async () => {
  const calls = [], sent = [], held = []
  const run = (id, args) => { calls.push(args.slice(3).join(' ')); return new Promise(resolve => held.push(resolve)) }
  const effect = async (method, params) => {
    if (method === 'reminders.read') return { default: true, charts: {} }
    if (method === 'messages.send') { sent.push(params.target); return { delivery: 'running', deliveryId: 'd' } }
    throw new Error('old body')
  }
  const delivery = createNoticeDelivery({ run, log: () => {} })
  const context = { from: 'bot-a', roster: roster(['bot-a', 'bot-b']), effect }
  const first = notice('n1', 'bot-b', waits('bot-b'))
  await delivery.afterRun('alpha', { notices: [first] }, context) // returns while the ack is still running
  await delivery.afterRun('alpha', { notices: [first, notice('n2', 'bot-b')] }, context)
  await delivery.afterRun('alpha', { notices: [notice('n2', 'bot-b'), notice('n3', 'bot-b')] }, context)
  assert.deepEqual(calls, ['--lane bot-b --notice n1'])
  assert.equal(delivery.busy(), true)
  held.shift()()
  while (!held.length) await new Promise(resolve => setImmediate(resolve))
  held.shift()()
  await delivery.idle()
  assert.deepEqual(calls, ['--lane bot-b --notice n1', '--lane bot-b --notice n2,n3'])
  // A list read before the ack landed still shows the notice: it is acked again, never sent again.
  const again = delivery.afterRun('alpha', { notices: [first] }, context)
  await again
  held.shift()()
  await delivery.idle()
  assert.deepEqual(sent, ['bot-b'])
  assert.equal(delivery.busy(), false)
})
