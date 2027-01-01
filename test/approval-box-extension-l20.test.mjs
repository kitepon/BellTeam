import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBoxExtensionCore } from '../src/approval-box-extension/core.mjs'
import { keysOf, judgeReceipt, describeAction, stepNext, stepState, UNKNOWN_REISSUE_MS } from '../src/approval-box-extension/operations.mjs'
import { l20Fake, receiptReference } from './helpers/l20-fake.mjs'
import { validateApprovalsEffect, validateApprovalsEffectResult } from '../src/approval-box-extension-protocol.mjs'

const OP = '11111111-2222-4333-8444-555555555555'
const ME = { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' }
const decision = { id: 'K-L20AAA', title: '決めてください', context: '', options: [{ id: 'o1', label: 'はい' }], recommendation: 'o1', urgency: 'normal', status: 'pending', version: 1, created_at: '2026-11-15T01:00:00Z', updated_at: '2026-11-15T01:00:00Z',
  resume_phrase: 'x', history: [], source: { client: 'claude-code', session_label: 'ブレッディ / billing', requester: 'ブレッディ', requester_bot_id: 'bot-823b56e9', via: 'connector' } }

// A fake Approval Box and a fake parent whose Lattice side is the L20 stand-in. send(params, mem) may throw after or instead of the write.
function rig({ send = null, now = Date.now, charts = null, chartRead = null, scanBudgetMs } = {}) {
  const calls = [], reads = [], files = new Map(), mem = { ops: new Map(), writes: [], fail: () => false }, fake = l20Fake(mem)
  const client = { async call(_t, _m, path) { return path === '/v1/me' ? { status: 200, json: ME } : path.startsWith('/v1/decisions?') ? { status: 200, json: { items: [decision], next_cursor: null } } : { status: 200, json: decision } }, async *events() { await new Promise(() => {}) } }
  const effect = async (method, params) => {
    calls.push([method, params])
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'members.list') return [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
    if (method === 'lattice.charts') return charts ?? [{ projectId: 'lattice', name: 'Lattice', createdBy: 'bot-823b56e9', coordinator: true }]
    if (method === 'lattice.chart') { await chartRead?.(); reads.push(params.projectId); return { cards: [], edges: [] } }
    if (method === 'lattice.link') return { schema: 'bellteam.lattice-link.v1', ...params, linked: true }
    if (method === 'seat.message') return { delivery: 'delivered', deliveryId: 'd' }
    if (method === 'lattice.ownerTask' && send) { const out = await send(params, mem, fake); if (out) return out }
    return fake(method, params)
  }
  const core = createApprovalBoxExtensionCore({ client, effectTimeoutMs: 500, scanBudgetMs, now, files: { read: async path => files.get(path.split('/').pop()) ?? null, write: async (path, text) => { files.set(path.split('/').pop(), text) } }, streamBackoffMs: 5, stateDir: '/x' })
  const tick = () => core.refresh({ since: 0 }, effect).catch(() => {})
  return { tick, calls, reads, files, mem, rows: () => JSON.parse(files.get('links.json') ?? '{"rows":[]}').rows, batch: () => JSON.parse(files.get('ops.json') ?? '{"batches":{}}').batches[decision.id] }
}

test('L20 identity: one operationId per action, a fresh invocationId per attempt, the receipt proves each step, then the row is published and the batch removed', async () => {
  const h = rig()
  await h.tick()
  assert.deepEqual(h.mem.writes.map(w => w.args.slice(0, 2).join(' ')), ['plan backchain'])
  const [write] = h.mem.writes
  assert.match(write.operationId, /^[0-9a-f-]{36}$/u); assert.ok(write.invocationId && write.invocationId !== write.operationId)
  assert.equal(h.rows()[0].state, 'linked'); assert.equal(h.batch(), undefined)
  assert.ok(!h.files.get('ops.json').includes('決めて'), 'no decision text in the recovery file')
})

test('L20 recovery: a write whose reply was lost is observed on the next tick, never written again', async () => {
  const h = rig({ send: async (params, mem, fake) => { await fake('lattice.ownerTask', params); throw new Error('reply lost') } })
  await h.tick()
  assert.equal(h.mem.writes.length, 1); assert.equal(h.rows().length, 0, 'the row waits for the proof')
  assert.equal(h.batch().steps[0].invocations.length, 1)
  await h.tick()
  assert.equal(h.mem.writes.length, 1, 'no second write'); assert.equal(h.rows()[0].state, 'linked'); assert.equal(h.batch(), undefined)
})

test('L20 unknown: no proof is observed until UNKNOWN_REISSUE_MS, then the same operationId goes again with a new invocationId', async () => {
  let t = Date.parse('2026-12-12T00:00:00Z'), lost = true
  const h = rig({ now: () => t, send: async (params, mem, fake) => { if (lost) throw new Error('never reached the chart'); return null } })
  await h.tick(); await h.tick()
  const step = h.batch().steps[0]
  assert.equal(step.invocations.length, 1, 'observed, not replayed')
  t += UNKNOWN_REISSUE_MS; lost = false
  await h.tick()
  assert.equal(h.mem.writes.length, 1); assert.equal(h.mem.writes[0].operationId, step.operationId); assert.notEqual(h.mem.writes[0].invocationId, step.invocations[0])
  assert.equal(h.rows()[0].state, 'linked')
})

test('L20 not dispatched: a parent that proves zero sends lets the same operation go again at once', async () => {
  let first = true
  const h = rig({ send: async () => { if (first) { first = false; throw Object.assign(new Error('x'), { code: 'APPROVALS_NOT_DISPATCHED' }) } return null } })
  await h.tick()
  const ids = h.calls.filter(([m]) => m === 'lattice.ownerTask').map(([, p]) => [p.operationId, p.invocationId])
  assert.equal(h.batch().steps[0].invocations.length, 0)
  await h.tick()
  assert.equal(h.mem.writes.length, 1); assert.equal(h.mem.writes[0].operationId, ids[0][0]); assert.notEqual(h.mem.writes[0].invocationId, ids[0][1])
})

test('L20 not dispatched on a reissue: the earlier send keeps its clock, so the step is issued again later instead of staying unproven for ever', async () => {
  let t = Date.parse('2027-01-01T00:00:00Z'), mode = 'lost'
  const h = rig({ now: () => t, send: async () => {
    if (mode === 'lost') throw new Error('never reached the chart')
    if (mode === 'refused') { mode = 'ok'; throw Object.assign(new Error('x'), { code: 'APPROVALS_NOT_DISPATCHED' }) }
    return null
  } })
  await h.tick()
  t += UNKNOWN_REISSUE_MS; mode = 'refused'
  await h.tick() // the reissue is proven not dispatched
  assert.equal(h.batch().steps[0].invocations.length, 1)
  await h.tick()
  assert.equal(h.mem.writes.length, 1, 'issued again'); assert.equal(h.rows()[0].state, 'linked'); assert.equal(h.batch(), undefined)
})

test('F9 scan: a cold chart cache is read over several ticks, so the decisions in the queue are not held for minutes (2026-12-12, 14 min after a child start)', async () => {
  const charts = Array.from({ length: 12 }, (_, i) => ({ projectId: `c${i}`, name: `C${i}`, createdBy: null, coordinator: i === 0, epoch: 'e', version: 1 }))
  // The budget is a time requirement, so it is measured on the test's own clock: every chart read takes 30 ms of it, and reads in flight together overlap.
  let t = Date.parse('2026-12-12T00:00:00Z')
  const chartRead = async () => { const end = t + 30; await new Promise(resolve => setImmediate(resolve)); t = Math.max(t, end) }
  const h = rig({ charts, chartRead, now: () => t, scanBudgetMs: 50 })
  const began = t
  await h.tick()
  const first = t - began
  assert.ok(h.rows().some(row => row.decisionId === decision.id), 'the decision of this tick is linked before the scan')
  assert.ok(first < 12 * 30, `the first tick read only part of the charts (${first} ms)`)
  const afterFirst = new Set(h.reads.filter(id => id.startsWith('c'))).size
  assert.ok(afterFirst > 0 && afterFirst < 12, `read ${afterFirst} of 12 charts`)
  for (let i = 0; i < 8; i++) await h.tick()
  assert.equal(new Set(h.reads.filter(id => id.startsWith('c'))).size, 12, 'every chart is read within a few ticks')
  const rows = JSON.parse(h.files.get('diag.json')).rows
  assert.ok(rows.some(row => row.type === 'owner_scan' && row.deferred > 0), 'the deferral is recorded in diag.json (ids, counts, times only)')
})

test('L20 keys: identical tuples are told apart by occurrence; the receipt must match the action, targets, project, operation and an issued invocation', () => {
  const note = { op: 'ownerTask', projectId: 'p', args: ['todo', 'note', '--plan', 'a', '--task', 'decide', '--message', 'm'] }
  const edge = { op: 'ownerTask', projectId: 'p', args: ['todo', 'predecessor', 'add', '--plan', 'b', '--task', 'decide', '--after', 'a/decide', '--reason', 'r'] }
  const [k1, k2] = keysOf('K-1', 3, [note, note])
  assert.notEqual(k1, k2); assert.ok(k2.endsWith('|1') && !k1.includes('m|'))
  const reference = receiptReference(edge), good = { outcome: 'committed', invocationId: 'i1', receipt: { schema: 'lattice.operation_receipt.v1', projectId: 'p', operationId: OP, invocationId: 'i1', status: 'committed', reference, requiredEffects: [{ id: 'primary' }], completedEffects: [{ id: 'primary', reference }] } }
  const judge = (answer, extra = {}) => judgeReceipt({ at: describeAction(edge), projectId: 'p', operationId: OP, invocations: ['i1'], ...extra }, answer)
  assert.equal(judge(good), 'done')
  assert.equal(judge({ ...good, receipt: { ...good.receipt, reference: { ...reference, action: 'todo predecessor remove' } } }), 'unknown')
  assert.equal(judge({ ...good, receipt: { ...good.receipt, reference: { ...reference, targets: [...reference.targets].reverse() } } }), 'unknown', 'successor first, predecessor second')
  assert.equal(judge({ ...good, receipt: { ...good.receipt, completedEffects: [] } }), 'unknown')
  assert.equal(judge(good, { invocations: ['other'] }), 'unknown')
  assert.equal(judge({ ...good, outcome: 'unknown', receipt: null }), 'unknown')
  assert.equal(judge({ ...good, outcome: 'refused' }), 'refused')
})

test('L20 protocol: operationId and invocationId are a pair; the two read effects are strict', () => {
  const base = { projectId: 'lattice', args: ['todo', 'note'], input: null }
  validateApprovalsEffect('lattice.ownerTask', { ...base, operationId: OP, invocationId: 'inv-1' })
  validateApprovalsEffect('lattice.ownerTask', base)
  assert.throws(() => validateApprovalsEffect('lattice.ownerTask', { ...base, operationId: OP }))
  assert.throws(() => validateApprovalsEffect('lattice.ownerTask', { ...base, operationId: 'not-a-uuid', invocationId: 'i' }))
  validateApprovalsEffect('lattice.ownerTaskReceipt', { projectId: 'lattice', operationId: OP })
  assert.throws(() => validateApprovalsEffect('lattice.ownerTaskReceipt', { projectId: 'lattice', operationId: OP, invocationId: 'i' }))
  validateApprovalsEffect('lattice.ownerLinkState', { projectId: 'lattice', plan: 'p', taskId: 't' })
  validateApprovalsEffectResult('lattice.ownerTaskReceipt', { projectId: 'lattice', operationId: OP, invocationId: null, outcome: 'unknown', receipt: null })
  assert.throws(() => validateApprovalsEffectResult('lattice.ownerTaskReceipt', { projectId: 'lattice', operationId: OP, invocationId: null, outcome: 'applied', receipt: null }))
  validateApprovalsEffectResult('lattice.ownerLinkState', { projectId: 'lattice', plan: 'p', taskId: 't', state: 'absent' })
})

test('L12 phase close: an answered own approval-k plan has its phase main closed once; no answer from Lattice is retried next tick', async () => {
  const isClose = ([m, p]) => m === 'lattice.ownerTask' && p.args[1] === 'phase'
  let outage = true, t = Date.parse('2026-12-16T00:00:00Z')
  const h = rig({ now: () => t, send: async (params) => { if (params.args[1] === 'phase' && outage) throw new Error('child unavailable'); return null } })
  await h.tick()
  assert.equal(h.calls.filter(isClose).length, 0, 'a pending decision keeps its phase open')
  Object.assign(decision, { status: 'answered', version: 2, answer: { option_id: 'o1', answered_at: '2026-11-15T02:00:00Z', attachments: [] } })
  try {
    t += 10 * 60_000; await h.tick() // the periodic catch-up reads the answered decision
    const [[, first]] = h.calls.filter(isClose)
    assert.deepEqual(first.args, ['todo', 'phase', 'close-unaudited', '--plan', 'approval-k-l20aaa', '--phase', 'main', '--reason', '決裁が解決したため'])
    assert.equal(first.operationId, undefined, 'the CLI refuses an operation context for a phase command')
    assert.equal(h.rows()[0].state, 'answered'); assert.ok(!h.rows()[0].phaseClosed, 'unavailable: retried next tick')
    outage = false; t += 10 * 60_000
    await h.tick()
    assert.equal(h.calls.filter(isClose).length, 2); assert.equal(h.rows()[0].phaseClosed, true)
    t += 10 * 60_000; await h.tick()
    assert.equal(h.calls.filter(isClose).length, 2, 'closed once')
  } finally { Object.assign(decision, { status: 'pending', version: 1 }); delete decision.answer }
})

test('L20 step machine: sent once planned, sent again only when due with the action present, and NOT_DISPATCHED agrees with the saved fields', () => {
  const due = { type: 'TICK', action: true, issuedAt: 0, now: UNKNOWN_REISSUE_MS }
  assert.deepEqual(stepNext('planned', { type: 'ISSUE' }), { state: 'issued', send: true })
  assert.deepEqual(stepNext('issued', due), { state: 'issued', send: true })
  for (const held of [{ ...due, now: due.now - 1 }, { ...due, action: false }, { ...due, issuedAt: undefined }]) assert.equal(stepNext('issued', held).send, false)
  for (const invocations of [['a'], ['a', 'b']]) assert.equal(stepNext('issued', { type: 'NOT_DISPATCHED', sends: invocations.length }).state, stepState({ invocations: invocations.slice(0, -1) }))
  for (const state of ['done', 'removed']) assert.deepEqual(stepNext(state, due), { state, send: false })
})
