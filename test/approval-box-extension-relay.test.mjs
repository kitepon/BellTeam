import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBoxExtensionCore } from '../src/approval-box-extension/core.mjs'
import { relayNext, relayRowState } from '../src/approval-box-extension/answer-relay.mjs'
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

test('K-NRHM4F: an event that arrives while a tick is running is read by the next tick; a parent cursor from before a restart is followed back', async () => {
  let push = null, release = null, reached = null, blocking = true
  const scanning = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const client = {
    async call(_token, _method, path) {
      if (path === '/v1/me') return { status: 200, json: { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store', store: 'app_store' } }
      if (path.startsWith('/v1/decisions?')) return { status: 200, json: { items: [], next_cursor: null } }
      return { status: 404, json: null }
    },
    async *events({ signal }) {
      while (!signal.aborted) {
        const item = await new Promise(resolve => { push = resolve; signal.addEventListener('abort', () => resolve(null), { once: true }) })
        if (!item) return
        yield item
      }
    },
  }
  const effect = async method => {
    if (method === 'session.get') return { value: JSON.stringify({ token: 'kss_x', expiresAt: null }) }
    if (method === 'lattice.charts' && blocking) { reached(); await gate }
    return []
  }
  const core = createApprovalBoxExtensionCore({ client, stateDir: '/x', files: { read: async () => null, write: async () => {} } })
  const first = core.refresh({ since: 0 }, effect)
  await scanning
  push({ id: '1', event: 'decision.updated', data: JSON.stringify({ decision_id: 'K-NRHM4F', version: 2 }) })
  await new Promise(resolve => setTimeout(resolve, 5))
  blocking = false
  release()
  const { seq } = await first
  assert.equal(seq, 0)
  const second = await core.refresh({ since: seq }, effect)
  assert.deepEqual([second.seq, second.events.map(event => event.id)], [1, ['K-NRHM4F']])
  assert.equal((await core.refresh({ since: 500 }, effect)).seq, 1)
  core.release()
})

test('relay machine: the state an event leads to is the state read back from the row it writes; settled rows take nothing but age', () => {
  const accepted = { delivery: 'queued', claim: 200 }
  for (const [from, type, row] of [['new', 'CLAIMED', { delivery: 'claimed', claim: 200 }], ['new', 'GONE', { delivery: 'gone' }], ['new', 'YIELDED', { delivery: 'yielded' }],
    ['new', 'SENT', { delivery: 'refused', claim: 403 }], ['claimed', 'TAKEN', { ...accepted, report: 'delivered' }], ['claimed', 'NOT_TAKEN', { delivery: 'failed', claim: 200, report: 'failed' }],
    ['reporting_delivered', 'REPORTED', accepted], ['reporting_failed', 'REPORTED', { delivery: 'failed', claim: 200 }]]) {
    assert.equal(relayNext(from, type), relayRowState(row), `${from} ${type}`)
  }
  for (const state of ['sent', 'failed', 'yielded', 'gone']) {
    assert.equal(relayNext(state, 'CLAIMED'), state)
    assert.equal(relayNext(state, 'AGED'), 'removed')
  }
})
