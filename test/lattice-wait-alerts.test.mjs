import assert from 'node:assert/strict'
import test from 'node:test'
import { brokenWaitMessage, parseWaitAlerts, waitAlertMessage, waitAlertSweep } from '../src/lattice/wait-alerts.mjs'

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
