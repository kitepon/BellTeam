import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBoxExtensionCore } from '../src/approval-box-extension/core.mjs'
import { l20Fake } from './helpers/l20-fake.mjs'

// F8 (README section 13): claim, one send, report. Stand-ins for Approval Box and the parent; `files` survives a child restart.
const NOW = Date.parse('2026-12-31T12:00:00Z')
const answered = { id: 'K-RELAY1', title: 'どちら', context: '', options: [{ id: 'o1', label: 'はい' }], recommendation: 'o1', urgency: 'normal', status: 'answered', version: 2,
  answer: { option_id: 'o1', answered_at: '2026-12-31T11:59:00Z' }, delivery: 'waiting', created_at: '2026-12-31T11:00:00Z', updated_at: '2026-12-31T11:59:00Z', resume_phrase: 'x', history: [],
  source: { client: 'claude-code', session_label: 'x', requester: 'ブレッディ', requester_bot_id: 'bot-823b56e9', via: 'connector' } }
const reply = (status, reason) => ({ status, json: reason ? { error: { code: 'conflict', reason } } : {} })

function rig({ claim = () => reply(200), report = () => reply(200), send = async () => ({ delivery: 'queued', deliveryId: 'd' }) } = {}) {
  const carried = [], messages = [], files = new Map([['answers.json', JSON.stringify({ version: 2, since: '2026-12-31T00:00:00Z', rows: [] })]])
  const client = {
    async call(_token, method, path, options) {
      if (path === '/v1/me') return { status: 200, json: { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' } }
      if (path.startsWith('/v1/decisions?')) return { status: 200, json: { items: path.includes('status=answered') ? [answered] : [], next_cursor: null } }
      if (path.endsWith('/carry')) { const { state } = options.json; carried.push(state); return state === 'claim' ? claim() : report() }
      return { status: 200, json: answered }
    },
    async *events() { await new Promise(() => {}) },
  }
  const l20 = l20Fake()
  const effect = async (method, params) => {
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'members.list') return [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
    if (method === 'lattice.charts') return []
    if (method === 'seat.message') { messages.push(params.message); return send() }
    return l20(method, params)
  }
  const start = () => createApprovalBoxExtensionCore({ client, now: () => NOW, sendTimeoutMs: 30, stateDir: '/x', streamBackoffMs: 5,
    files: { read: async path => files.get(path.split('/').pop()) ?? null, write: async (path, text) => { files.set(path.split('/').pop(), text) } } })
  let core = start()
  return {
    carried, messages,
    restart: () => { core = start() },
    tick: () => core.refresh({ since: 0 }, effect).catch(() => {}),
    row: () => JSON.parse(files.get('answers.json')).rows[0],
    seed: row => files.set('answers.json', JSON.stringify({ version: 2, since: '2026-12-31T00:00:00Z', rows: [row] })),
  }
}

test('claim, one message without the duplicate note, delivered report', async () => {
  const h = rig()
  await h.tick(); await h.tick()
  assert.deepEqual(h.carried, ['claim', 'delivered'])
  assert.equal(h.messages.length, 1)
  assert.doesNotMatch(h.messages[0], /ignore this copy/)
  assert.deepEqual([h.row().delivery, h.row().claim, h.row().report], ['queued', 200, undefined])
})

test('claim refused: not_available and 404 send nothing', async () => {
  for (const [status, reason, word] of [[409, 'not_available', 'yielded'], [404, null, 'gone']]) {
    const h = rig({ claim: () => reply(status, reason) })
    await h.tick(); h.restart(); await h.tick()
    assert.equal(h.messages.length, 0)
    assert.equal(h.row().delivery, word)
  }
})

test('a live claim (the reply to our own was lost) is asked again and ends in one message', async () => {
  let n = 0
  const h = rig({ claim: () => (n++ ? reply(200) : reply(409, 'claimed')) })
  await h.tick(); assert.equal(h.messages.length, 0)
  await h.tick(); await h.tick()
  assert.equal(h.messages.length, 1)
})

test('send refused, errored or over the limit: reported failed, never sent again', async () => {
  for (const send of [async () => ({ delivery: 'refused', deliveryId: null }), async () => { throw new Error('unknown') }, () => new Promise(() => {})]) {
    const h = rig({ send })
    await h.tick(); h.restart(); await h.tick()
    assert.equal(h.messages.length, 1)
    assert.deepEqual(h.carried, ['claim', 'failed'])
    assert.equal(h.row().delivery, 'failed')
  }
})

test('an unreported result is reported again after a restart, without a second message', async () => {
  let down = true
  const h = rig({ report: () => reply(down ? 503 : 200) })
  await h.tick(); assert.equal(h.row().report, 'delivered')
  down = false; h.restart(); await h.tick()
  assert.equal(h.row().report, undefined)
  assert.equal(h.messages.length, 1)
})

test('a claimed row found after a restart claims again and sends', async () => {
  const h = rig()
  h.seed({ decisionId: 'K-RELAY1', delivery: 'claimed', claim: 200, at: '2026-12-31T11:59:30Z' })
  await h.tick()
  assert.equal(h.messages.length, 1)
})

test('port missing (403): relayed as before, with the duplicate note and no report', async () => {
  const h = rig({ claim: () => reply(403) })
  await h.tick(); await h.tick()
  assert.deepEqual(h.carried, ['claim'])
  assert.equal(h.messages.length, 1)
  assert.match(h.messages[0], /ignore this copy/)
  assert.deepEqual([h.row().delivery, h.row().claim], ['queued', 403])
})

test('K-NRHM4F regression: an SSE answer arriving mid-refresh is relayed in-flight and not swallowed by the returned seq watermark', async () => {
  const carried = [], messages = [], files = new Map([['answers.json', JSON.stringify({ version: 2, since: '2026-12-31T00:00:00Z', rows: [] })]])
  let pushEvent = null, releaseScan = null, scanEntered = null
  const scanGate = new Promise(resolve => { scanEntered = resolve })
  const scanHold = new Promise(resolve => { releaseScan = resolve })
  const liveDecision = { ...answered, id: 'K-NRHM4F', status: 'pending', version: 1, answer: undefined }
  const client = {
    async call(_token, _method, path, options) {
      if (path === '/v1/me') return { status: 200, json: { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' } }
      if (path.startsWith('/v1/decisions?')) return { status: 200, json: { items: [], next_cursor: null } }
      if (path.endsWith('/carry')) { carried.push(options.json.state); return reply(200) }
      if (path === '/v1/decisions/K-NRHM4F') return { status: 200, json: { ...liveDecision } }
      return { status: 404, json: null }
    },
    async *events({ signal }) {
      while (!signal.aborted) {
        const next = await new Promise(resolve => { pushEvent = resolve; signal.addEventListener('abort', () => resolve(null), { once: true }) })
        if (!next) return
        yield next
      }
    },
  }
  const l20 = l20Fake()
  let holdCharts = true
  const effect = async (method, params) => {
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'members.list') return [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
    if (method === 'lattice.charts') {
      if (holdCharts) { scanEntered(); await scanHold }
      return []
    }
    if (method === 'seat.message') { messages.push(params.message); return { delivery: 'queued', deliveryId: 'd-live' } }
    return l20(method, params)
  }
  const core = createApprovalBoxExtensionCore({
    client, now: () => NOW, sendTimeoutMs: 100, stateDir: '/x', streamBackoffMs: 5,
    files: { read: async path => files.get(path.split('/').pop()) ?? null, write: async (path, text) => { files.set(path.split('/').pop(), text) } },
  })
  const firstTick = core.refresh({ since: 0 }, effect)
  await scanGate
  while (!pushEvent) await new Promise(resolve => setTimeout(resolve, 1))
  Object.assign(liveDecision, { status: 'answered', version: 2, answer: { option_id: 'o1', answered_at: '2026-12-31T11:59:50Z' } })
  pushEvent({ id: '22571', event: 'decision.updated', data: JSON.stringify({ decision_id: 'K-NRHM4F', version: 2 }) })

  // Even while ownerScan is still blocked on lattice.charts, F8 claims and relays the answer in-flight.
  for (let i = 0; i < 50 && messages.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(messages.length, 1, 'answer must relay in-flight without waiting for ownerScan to finish')
  assert.deepEqual(carried, ['claim', 'delivered'])

  holdCharts = false
  releaseScan()
  const firstResult = await firstTick
  assert.equal(firstResult.seq, 0, 'first tick must not advance seq past an SSE event that arrived after fresh was snapshotted')
  const secondResult = await core.refresh({ since: firstResult.seq }, effect)
  assert.equal(secondResult.seq, 1)
  assert.deepEqual(secondResult.events, [{ type: 'decision.updated', id: 'K-NRHM4F', version: 2 }])
  assert.equal(messages.length, 1, 'no duplicate relay on the following tick')
  core.release()
})

test('F8 priority: an answered decision relays ahead of 12 slow Lattice items and survives a hung warm members.list', async () => {
  const carried = [], messages = [], files = new Map([['answers.json', JSON.stringify({ version: 2, since: '2026-12-31T00:00:00Z', rows: [] })]])
  const pendingItems = Array.from({ length: 12 }, (_, i) => ({
    ...answered, id: `K-PEND${String(i).padStart(2, '0')}`, status: 'pending', version: 1, answer: undefined,
  }))
  const fastAnswer = { ...answered, id: 'K-FAST99' }
  let includeAnswer = false, hangMembers = false
  const client = {
    async call(_token, _method, path, options) {
      if (path === '/v1/me') return { status: 200, json: { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' } }
      if (path.startsWith('/v1/decisions?')) {
        if (path.includes('status=answered')) return { status: 200, json: { items: includeAnswer ? [fastAnswer] : [], next_cursor: null } }
        return { status: 200, json: { items: pendingItems, next_cursor: null } }
      }
      if (path.endsWith('/carry')) { carried.push(options.json.state); return reply(200) }
      const id = path.split('/').pop()
      return { status: 200, json: id === 'K-FAST99' ? fastAnswer : pendingItems.find(d => d.id === id) }
    },
    async *events() { await new Promise(() => {}) },
  }
  let clock = NOW
  const l20 = l20Fake()
  const effect = async (method, params) => {
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'members.list') {
      if (hangMembers) return new Promise(() => {})
      return [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
    }
    if (method === 'lattice.charts') return [{ projectId: 'bellteam', name: 'BellTeam', createdBy: 'bot-823b56e9', coordinator: true }]
    if (method === 'lattice.chart') { clock += 8_000; return { cards: [], edges: [] } }
    if (method === 'lattice.link') return { schema: 'bellteam.lattice-link.v1', ...params, linked: true }
    if (method === 'seat.message') { messages.push(params.message); return { delivery: 'queued', deliveryId: 'd-fast' } }
    return l20(method, params)
  }
  const core = createApprovalBoxExtensionCore({
    client, now: () => clock, sendTimeoutMs: 100, rosterTimeoutMs: 25, tickBudgetMs: 15_000, stateDir: '/x', streamBackoffMs: 5,
    files: { read: async path => files.get(path.split('/').pop()) ?? null, write: async (path, text) => { files.set(path.split('/').pop(), text) } },
  })
  await core.refresh({ since: 0 }, effect)
  clock += 6 * 60_000
  includeAnswer = true
  hangMembers = true
  await core.refresh({ since: 0 }, effect)
  assert.equal(messages.length, 1, 'answered decision relayed on the very first catch-up tick despite 12 slow Lattice items and a hung warm members.list')
  assert.deepEqual(carried, ['claim', 'delivered'])
  core.release()
})
