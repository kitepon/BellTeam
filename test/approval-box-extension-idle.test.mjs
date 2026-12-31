import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { l20Fake } from './helpers/l20-fake.mjs'
import test from 'node:test'
import { createApprovalBoxExtensionCore } from '../src/approval-box-extension/core.mjs'
import { createApprovalsChildChannel, createApprovalsParentChannel } from '../src/approval-box-extension-ipc.mjs'
import { createApprovalsDispatcher } from '../src/approval-box-extension-dispatcher.mjs'

const ME = { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' }
const raw = (id, label, extra = {}) => ({ id, title: '決めてください', context: '', options: [{ id: 'o1', label: 'はい' }], recommendation: 'o1', urgency: 'normal', status: 'pending', version: 1,
  created_at: '2026-11-15T01:00:00Z', updated_at: '2026-11-15T01:00:00Z', resume_phrase: 'x', history: [],
  source: { client: 'claude-code', session_label: label, requester: 'ブレッディ', requester_bot_id: 'bot-823b56e9', via: 'connector' }, ...extra })

// Stand-ins only: a fake Approval Box and a fake parent. lattice: how the fake Lattice answers a plan draft.
function rig({ decisions, draftExit = 0, listStatus = () => 200, hang = () => false, now = Date.now, chartRow = () => ({}) }) {
  const calls = [], files = new Map()
  const client = {
    async call(_token, method, path) {
      if (path === '/v1/me') return { status: 200, json: ME }
      if (path.startsWith('/v1/decisions?')) { const status = listStatus(); return status === 200 ? { status, json: { items: decisions.filter(d => d.status === 'pending'), next_cursor: null } } : { status, json: null } }
      const d = decisions.find(item => path === `/v1/decisions/${item.id}`)
      return d ? { status: 200, json: d } : { status: 404, json: null }
    },
    async *events() { await new Promise(() => {}) },
  }
  const l20 = l20Fake({ fail: params => draftExit !== 0 && params.args[1] === 'backchain' })
  const effect = async (method, params) => {
    calls.push([method, params])
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'members.list') return [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
    if (method === 'lattice.charts') return [{ projectId: 'lattice', name: 'Lattice', createdBy: 'bot-823b56e9', coordinator: true, ...chartRow() }]
    if (hang(method, params)) return new Promise(() => {}) // a parent effect that never answers
    if (method === 'lattice.chart') return { cards: [{ id: 'p/t1', plan: 'p', taskId: 't1', state: 'ready', lane: 'approval-box', title: 'x' }], edges: [] }
    if (method === 'lattice.link') return { schema: 'bellteam.lattice-link.v1', ...params, linked: true }
    { const l20result = await l20(method, params); if (l20result !== undefined) return l20result }
    if (method === 'seat.message') return { delivery: 'delivered', deliveryId: 'd' }
    throw new Error(`unexpected effect ${method}`)
  }
  const core = createApprovalBoxExtensionCore({ client, effectTimeoutMs: 50, now, files: { read: async () => null, write: async (path, text) => { files.set(path.split('/').pop(), text) } }, streamBackoffMs: 5, stateDir: '/x' })
  return { core, effect, calls, files }
}
const linkedRows = h => JSON.parse(h.files.get('links.json') ?? '{"rows":[]}').rows ?? []
const ticks = async (h, n) => { for (let i = 0; i < n; i++) await h.core.refresh({ since: 0 }, h.effect).catch(() => {}) }

test('idle: a labelled request links on the engine tick even when many unlabelled requests fail every tick', async () => {
  const decisions = [...Array.from({ length: 12 }, (_, i) => raw(`K-U${String(i).padStart(3, '0')}A`, 'ブレッディ / billing')), raw('K-LABEL1', 'Lattice lattice p/t1')]
  const h = rig({ decisions, draftExit: 1 })
  await ticks(h, 6)
  assert.ok(h.calls.some(([m, p]) => m === 'lattice.link' && p.taskId === 't1'), 'the labelled request was never linked')
})

test('idle: a failing catch-up read does not stop the engine for ever', async () => {
  let fail = true
  const h = rig({ decisions: [raw('K-LABEL1', 'Lattice lattice p/t1')], listStatus: () => (fail ? 429 : 200) })
  await ticks(h, 5); fail = false; await ticks(h, 2)
  assert.ok(h.calls.some(([m, p]) => m === 'lattice.link' && p.taskId === 't1'))
})

test('idle: an effect that never answers must not hold the engine; the next ticks link the other requests', async () => {
  const decisions = [raw('K-HANG01', 'Lattice lattice p/t1'), raw('K-OTHER1', 'Lattice lattice p/t2')]
  let first = true
  const h = rig({ decisions, hang: (method, params) => method === 'lattice.link' && params.taskId === 't1' && first })
  const settled = await Promise.race([h.core.refresh({ since: 0 }, h.effect).then(() => 'settled', () => 'settled'), new Promise(resolve => setTimeout(resolve, 1500, 'held'))])
  assert.equal(settled, 'settled', 'refresh never settled: one silent effect holds the whole engine (and every later refresh queues behind it)')
  first = false
  await ticks(h, 3)
  assert.ok(h.calls.some(([m, p]) => m === 'lattice.link' && p.taskId === 't1'), 'the request whose effect hung is retried')
})

test('F1: a chart whose epoch+version did not move is not read again by the next scan; a moved one is', async () => {
  let clock = 1_000_000, version = 1
  const h = rig({ decisions: [], now: () => clock, chartRow: () => ({ epoch: 'e1', version }) })
  const reads = () => h.calls.filter(([m]) => m === 'lattice.chart').length
  await ticks(h, 1); assert.equal(reads(), 1)
  clock += 61_000; await ticks(h, 1); assert.equal(reads(), 1, 'a quiet chart spawned a second read')
  version = 2; clock += 61_000; await ticks(h, 1); assert.equal(reads(), 2, 'a moved chart was not read')
})

test('IPC headroom: 8 concurrent UI read calls do not reject a refresh write tick with APPROVALS_NOT_ACCEPTED', async () => {
  const parentTransport = new EventEmitter(), childTransport = new EventEmitter()
  for (const [local, peer] of [[parentTransport, childTransport], [childTransport, parentTransport]]) {
    local.connected = true
    local.send = (frame, callback) => queueMicrotask(() => { peer.emit('message', frame); callback?.() })
    local.disconnect = () => { local.connected = false; local.emit('disconnect') }
  }
  let releaseReads = null, entered = 0, allEntered = null
  const holdReads = new Promise(resolve => { releaseReads = resolve })
  const eightInFlight = new Promise(resolve => { allEntered = resolve })
  const core = {
    release() {},
    byDecision: async () => { if (++entered === 8) allEntered(); await holdReads; return null },
    refresh: async () => ({ seq: 0, events: [], summary: null }),
  }
  const dispatcher = createApprovalsDispatcher({ core })
  const child = createApprovalsChildChannel({ dispatcher, event: childTransport, versionId: null })
  const parent = createApprovalsParentChannel(parentTransport, { generation: 'g1', onEffect: async () => null })
  await parent.control('initialize', { generation: 'g1', mode: 'bootstrap' })
  await parent.ready
  await parent.control('resume', {})

  const reads = Array.from({ length: 8 }, (_, i) => parent.request('byDecision', { id: `K-READ0${i}` }))
  await eightInFlight
  await assert.rejects(() => parent.request('byDecision', { id: 'K-READ99' }), { code: 'APPROVALS_NOT_ACCEPTED' })
  const refreshOut = await parent.request('refresh', { since: 0 })
  assert.deepEqual(refreshOut, { seq: 0, events: [], summary: null })
  releaseReads()
  await Promise.all(reads)
  parent.reaped()
  child.close()
})
