import assert from 'node:assert/strict'
import test from 'node:test'
import { readSchedules } from '../src/lattice/schedules-read.mjs'
import { validateLatticeEffect, validateLatticeEffectResult } from '../src/lattice-protocol.mjs'
import { ORPHAN_GRACE_MS, brokenWaitMessage, deadScheduleWaits, orphanCandidates, orphanCardMessage, orphanCards, parseWaitAlerts, scheduleWaitMessage, waitAlertMessage, waitAlertSweep } from '../src/lattice/wait-alerts.mjs'

const ID = 'a'.repeat(64)
const edge = (from, to, project) => ({ from, to, kind: 'task_connection', reason: 'needs ' + to, recorded_at: '2026-12-13T00:00:00Z', actor: 'bot-a',
  remove_command: { project_id: project, argv: ['todo', 'connect', 'condition', 'remove', '--task', from], display: 'x' }, resolve_hint: 'remove one' })
const chain = { id: ID, cycle: ['alpha/p/t1', 'beta/p/t2'], charts_involved: ['alpha', 'beta'], affected_downstream: ['alpha/p/t3'], edges: [edge('alpha/p/t1', 'beta/p/t2', 'alpha'), edge('beta/p/t2', 'alpha/p/t1', 'beta')] }
const alerts = { deadlocks: [{ id: ID, charts_involved: ['alpha', 'beta'], cycle: chain.cycle }], brokenWaits: [] }

function rig({ owners = { alpha: 'bot-a', beta: 'bot-b' }, delivery = {}, chainOf = () => chain } = {}) {
  const sent = [], logs = [], record = {}
  let saves = 0
  const effect = async (method, params) => { assert.equal(method, 'messages.send'); sent.push(params); const d = delivery[params.target] ?? 'running'; if (d === 'throw') throw new Error('down'); return { delivery: d } }
  const run = value => waitAlertSweep(value, { ownerOf: id => owners[id] ?? null, fetchChain: async () => chainOf(), effect, record, save: async () => { saves++ }, log: line => logs.push(line) })
  return { sent, logs, record, run, saves: () => saves }
}

test('parse: missing key is no alert; a malformed entry is dropped alone', () => {
  assert.deepEqual(parseWaitAlerts({ charts: [] }), { deadlocks: [], brokenWaits: [] })
  const out = parseWaitAlerts({ wait_alerts: { deadlocks: [{ id: ID, charts_involved: ['alpha', 'alpha', 7], cycle: ['x'] }, { id: 'bad id' }, null], broken_waits: [{ id: 'b'.repeat(64), task_ref: 't', kind: 'k' }, {}] } })
  assert.deepEqual(out.deadlocks, [{ id: ID, charts_involved: ['alpha'], cycle: ['x'] }])
  assert.equal(out.brokenWaits.length, 1)
})

test('message: whole chain with exact remove calls, within 4000 characters, edges that do not fit are counted', () => {
  const text = waitAlertMessage(chain)
  assert.match(text, /alpha\/p\/t1 waits for beta\/p\/t2/u)
  assert.ok(text.includes(JSON.stringify({ project: 'beta', args: ['todo', 'connect', 'condition', 'remove', '--task', 'beta/p/t2'] })))
  assert.match(text, /Starved downstream: alpha\/p\/t3/u)
  const big = waitAlertMessage({ ...chain, edges: Array.from({ length: 200 }, (_, i) => edge('a/p/t' + i, 'b/p/t' + i, 'a')) })
  assert.ok(big.length <= 4000 && /\.\.\. and \d+ more edges/u.test(big))
  assert.doesNotMatch(waitAlertMessage({ ...chain, cycle: ['x\u0000\ny'] }), /\u0000/u)
})

test('sweep: first tick tells each owner once; later ticks are silent; clearing forgets, a re-formed deadlock is told again', async () => {
  const x = rig()
  assert.deepEqual(await x.run(alerts), ['bot-a', 'bot-b'])
  assert.deepEqual(x.record, { [ID]: { to: ['bot-a', 'bot-b'] } })
  assert.deepEqual(await x.run(alerts), [])
  assert.equal(x.sent.length, 2)
  await x.run({ deadlocks: [], brokenWaits: [] })
  assert.deepEqual(x.record, {})
  assert.deepEqual(await x.run(alerts), ['bot-a', 'bot-b'])
})

test('sweep: one owner of both charts gets one message; a refused or failed send is retried only for that owner', async () => {
  const same = rig({ owners: { alpha: 'bot-a', beta: 'bot-a' } })
  await same.run(alerts); assert.equal(same.sent.length, 1)
  const x = rig({ delivery: { 'bot-b': 'throw' } })
  assert.deepEqual(await x.run(alerts), ['bot-a'])
  assert.deepEqual(x.record[ID].to, ['bot-a'])
  x.sent.length = 0
  await x.run(alerts)
  assert.deepEqual(x.sent.map(item => item.target), ['bot-b'], 'only the untold owner is retried')
})

test('sweep: no roster owner is logged and skipped; a chain that is gone or fails to read sends nothing and is retried', async () => {
  const none = rig({ owners: {} })
  await none.run(alerts); assert.equal(none.sent.length, 0); assert.match(none.logs[0], /no-owner/u)
  const gone = rig({ chainOf: () => null })
  await gone.run(alerts); assert.equal(gone.sent.length, 0); assert.match(gone.logs[0], /chain-gone/u); assert.deepEqual(gone.record, {})
  const bad = rig({ chainOf: () => { throw Object.assign(new Error('x'), { code: 'LATTICE_UNAVAILABLE' }) } })
  await bad.run(alerts); assert.match(bad.logs[0], /chain LATTICE_UNAVAILABLE/u)
})

const BID = 'c'.repeat(64)
const broken = { id: BID, task_ref: 'task:alpha/p/t1', kind: 'broken_phase', target_ref: 'phase:beta/p/ph1', reason: 'phase is rejected with open waiters', resolve_hint: 'lattice todo phase reopen then accept, or lattice plan revise', remove_command: null }
const onlyBroken = { deadlocks: [], brokenWaits: [{ id: BID, task_ref: broken.task_ref, kind: broken.kind }] }

test('broken wait: message names the wait, the reason and the hint (no remove command today) or the exact call when there is one', () => {
  const text = brokenWaitMessage(broken)
  assert.match(text, /task:alpha\/p\/t1 waits for phase:beta\/p\/ph1 \(broken_phase: phase is rejected/u)
  assert.match(text, /cannot be removed by one command: lattice todo phase reopen/u)
  const call = { project_id: 'alpha', argv: ['todo', 'connect', 'condition', 'remove', '--task', 't1'] }
  assert.ok(brokenWaitMessage({ ...broken, remove_command: call }).includes(JSON.stringify({ project: 'alpha', args: call.argv })))
})

test('broken wait: sent once to the owner of the task chart only; retry on failure; cleared id is forgotten', async () => {
  const x = rig({ chainOf: () => broken })
  assert.deepEqual(await x.run(onlyBroken), ['bot-a'])
  assert.deepEqual(x.record, { [BID]: { to: ['bot-a'] } })
  assert.deepEqual(await x.run(onlyBroken), [])
  await x.run({ deadlocks: [], brokenWaits: [] })
  assert.deepEqual(x.record, {})
  const down = rig({ chainOf: () => broken, delivery: { 'bot-a': 'throw' } })
  assert.deepEqual(await down.run(onlyBroken), [])
  assert.deepEqual(down.record, {})
  assert.equal((await rig({ owners: {}, chainOf: () => broken }).run(onlyBroken)).length, 0)
})

const waiting = [{ task_ref: 'task:alpha/p/t1', direct_waits: [{ ref: 'schedule:s-gone', kind: 'schedule' }, { ref: 'schedule:s-off', kind: 'schedule' }, { ref: 'schedule:s-live', kind: 'schedule' }, { ref: 'schedule:s-once', kind: 'schedule' }, { ref: 'task:beta/p/t2', kind: 'cross_chart' }] }]
const schedules = [{ id: 's-off', name: 'old poll', enabled: false, nextRunAt: null }, { id: 's-live', name: 'poll', enabled: true, nextRunAt: '2026-12-14T00:00:00Z' }, { id: 's-once', name: 'once', enabled: false, nextRunAt: '2026-12-14T00:00:00Z' }]

test('dead schedule: missing, or disabled with no next run; a live, a disabled-but-due and a task wait are not dead', () => {
  const dead = deadScheduleWaits(waiting, schedules)
  assert.deepEqual(dead.map(item => [item.schedule_id, item.state]), [['s-gone', 'missing (deleted)'], ['s-off', 'disabled, with no next run']])
  assert.ok(dead.every(item => item.project === 'alpha' && item.plan === 'p' && item.task === 't1' && /^sched:[0-9a-f]{32}$/u.test(item.id)))
  assert.equal(deadScheduleWaits(waiting, schedules)[0].id, dead[0].id, 'the id is stable')
  assert.deepEqual(deadScheduleWaits([{ task_ref: 'junk', direct_waits: [{ ref: 'schedule:x' }] }, null], []), [])
  const text = scheduleWaitMessage(dead[1])
  assert.match(text, /alpha\/p\/t1 waits for schedule s-off 「old poll」/u)
  assert.ok(text.includes(JSON.stringify({ project: 'alpha', args: ['todo', 'connect', 'condition', 'remove', '--plan', 'p', '--task', 't1', '--to', 'schedule:s-off', '--reason', 'schedule can never fire again'] })))
})

test('dead schedule sweep: told once to the chart owner; kept while the check does not run; forgotten when it clears', async () => {
  const dead = deadScheduleWaits(waiting, schedules)
  const x = rig({ chainOf: () => { throw new Error('a schedule alert needs no chain read') } })
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], deadSchedules: dead }), ['bot-a', 'bot-a'])
  assert.deepEqual(Object.keys(x.record).sort(), dead.map(item => item.id).sort())
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], deadSchedules: dead }), [], 'not told twice')
  await x.run({ deadlocks: [], brokenWaits: [], deadSchedules: null })
  assert.equal(Object.keys(x.record).length, 2, 'a tick without the check forgets nothing')
  await x.run({ deadlocks: [], brokenWaits: [], deadSchedules: [dead[0]] })
  assert.deepEqual(Object.keys(x.record), [dead[0].id], 'the cleared one is forgotten')
})

test('schedules.read: every Bot schedule without its command; the effect validators accept it; a failed read throws', async () => {
  const bots = { listForClient: async () => [{ id: 'bot-a' }, { id: 'bot-b' }], listSchedules: async id => id === 'bot-a' ? [{ id: 's1', name: 'n', enabled: false, nextRunAt: null, command: 'secret' }] : [{ id: 's2', name: 'm', nextRunAt: 'x' }] }
  const value = await readSchedules(bots)
  const none = { kind: null, at: null, until: null, templateKind: null }
  assert.deepEqual(value, { schedules: [{ id: 's1', name: 'n', enabled: false, nextRunAt: null, ...none }, { id: 's2', name: 'm', enabled: true, nextRunAt: 'x', ...none }] })
  validateLatticeEffect('schedules.read', {}); validateLatticeEffectResult('schedules.read', value)
  assert.throws(() => validateLatticeEffect('schedules.read', { a: 1 }), { code: 'LATTICE_INVALID' })
  assert.throws(() => validateLatticeEffectResult('schedules.read', { schedules: [{ id: 's', name: 'n', enabled: 'no', nextRunAt: null }] }), { code: 'LATTICE_IPC_INVALID' })
  await assert.rejects(readSchedules({ ...bots, listSchedules: async () => { throw new Error('BOT_NOT_FOUND') } }))
  await assert.rejects(readSchedules({}), { code: 'LATTICE_UNAVAILABLE' })
})

// Missing Approval Box card (README L28b).
const lane = value => (value === 'approval-box' || value === '決裁箱' || value === 'owner' ? 'owner' : value)
const card = (taskId, over = {}) => ({ plan: 'p', taskId, state: 'ready', lane: 'approval-box', addedBy: 'bot-x', ...over })
test('orphan candidates: only ready/in-progress cards of the new Owner lane on verified charts', () => {
  const charts = [{ projectId: 'alpha', verified: true, cards: [card('a'), card('b', { state: 'in-progress', lane: '決裁箱' }), card('c', { state: 'pending' }), card('d', { state: 'done' }),
    card('e', { lane: 'owner' }), card('f', { lane: 'bot-a' })] }, { projectId: 'beta', verified: false, cards: [card('g')] }]
  assert.deepEqual(orphanCandidates(charts, lane).map(item => item.key), ['alpha/p/a', 'alpha/p/b'])
})

test('orphan: only none for the whole 15 min grace; open and deferred reset; unknown or a missing answer keeps the clock', () => {
  const candidates = ['a', 'b', 'c', 'd'].map(taskId => ({ projectId: 'alpha', plan: 'p', taskId, key: 'alpha/p/' + taskId, addedBy: null })), seen = new Map()
  assert.equal(ORPHAN_GRACE_MS, 15 * 60_000)
  assert.deepEqual(orphanCards(candidates, { 'alpha/p/a': 'none', 'alpha/p/b': 'none', 'alpha/p/c': 'none', 'alpha/p/d': 'unknown' }, seen, 0), [])
  const later = ORPHAN_GRACE_MS - 1
  assert.deepEqual(orphanCards(candidates, { 'alpha/p/a': 'none' }, seen, later), [], 'not yet 15 min')
  const out = orphanCards(candidates, { 'alpha/p/a': 'none', 'alpha/p/b': 'deferred', 'alpha/p/c': 'open', 'alpha/p/d': 'none' }, seen, ORPHAN_GRACE_MS)
  assert.deepEqual(out.map(item => item.task), ['a'], 'a: none since 0; b deferred and c open reset; d unknown first so its clock starts now')
  assert.match(out[0].id, /^abx:[0-9a-f]{32}$/u)
  assert.deepEqual([...seen.keys()].sort(), ['alpha/p/a', 'alpha/p/d'])
  assert.deepEqual(orphanCards(candidates.slice(1), { 'alpha/p/d': 'none' }, seen, ORPHAN_GRACE_MS * 2).map(item => item.task), ['d'], 'a card that left the candidates loses its clock')
  assert.deepEqual([...seen.keys()], ['alpha/p/d'])
})

test('orphan message names the task and both ways out; sweep tells the chart owner once, keeps the record while the check does not run, clears it when the card exists', async () => {
  const entry = { id: 'abx:' + 'e'.repeat(32), kind: 'orphan', task_ref: 'task:alpha/p/a', charts_involved: ['alpha'], project: 'alpha', plan: 'p', task: 'a', added_by: 'bot-x' }
  const text = orphanCardMessage(entry)
  assert.match(text, /alpha\/p\/a \(added by bot-x\)/u)
  assert.ok(text.includes('session_label "Lattice alpha p/a"') && text.includes(JSON.stringify({ project: 'alpha', args: ['todo', 'retire', '--plan', 'p', '--task', 'a', '--reason', 'the decision is no longer needed'] })))
  const x = rig({ owners: { alpha: 'bot-a' } })
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], orphanCards: [entry] }), ['bot-a'])
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], orphanCards: [entry] }), [], 'told once')
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], orphanCards: null }), [])
  assert.deepEqual(Object.keys(x.record), [entry.id], 'check did not run: record kept')
  await x.run({ deadlocks: [], brokenWaits: [], orphanCards: [] })
  assert.deepEqual(x.record, {}, 'card exists again: record cleared, an orphan later is told again')
  assert.deepEqual(await x.run({ deadlocks: [], brokenWaits: [], orphanCards: [entry] }), ['bot-a'])
})
