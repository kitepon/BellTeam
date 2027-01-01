import assert from 'node:assert/strict'
import test from 'node:test'
import { createSecretMirror, secretNext } from '../src/approval-box-extension/secret-mirror.mjs'
import { validateApprovalsEffect, validateApprovalsEffectResult } from '../src/approval-box-extension-protocol.mjs'

const SECRET = 'sk-test-VALUE-1234'
function rig({ pending = [], settled = [], seq = 0, createStatus = 201, takeStatus = 200, submit = async () => ({ ok: true }) } = {}) {
  const store = new Map(), calls = [], diag = [], world = { pending, settled, seq }
  const files = { read: async path => store.get(path) ?? null, write: async (path, text) => { store.set(path, text) } }
  const abx = async (_effect, method, path, options = {}) => {
    calls.push({ method, path, json: options.json, headers: options.headers })
    if (path === '/v1/decisions') return createStatus === 201 ? { status: 201, json: { id: 'K-' + options.headers['idempotency-key'].replace(/-\d+$/u, '').slice(-4).toUpperCase() } } : { status: createStatus, json: null }
    if (path.endsWith('/secret/take')) return takeStatus === 200 ? { status: 200, json: { secret: SECRET } } : { status: takeStatus, json: null }
    return { status: 200, json: {} }
  }
  const effects = []
  const effect = async (method, params) => {
    effects.push([method, params])
    if (method === 'secrets.sync') return { seq: world.seq, pending: world.pending, settled: world.settled.filter(item => item.seq > params.after) }
    if (method === 'secrets.submit') return submit(params)
    return { ok: true }
  }
  const mirror = createSecretMirror({ files, path: 'secret-mirror.json', now: () => Date.parse('2026-12-16T03:00:00Z'), abx, members: async () => [{ id: 'bot-1', name: 'ラピ' }], diagOnce: (key, type, detail) => diag.push({ type, ...detail }) })
  return { mirror, world, calls, effects, effect, store, diag }
}
const item = (id, extra = {}) => ({ id, botId: 'bot-1', label: 'GitHub トークン', message: 'push に使います', status: 'pending', ...extra })

test('S1: a pending request becomes one secret card (no value, idempotency key), once', async () => {
  const r = rig({ pending: [item('sr-1111')] })
  await r.mirror.scan(r.effect); await r.mirror.scan(r.effect)
  const creates = r.calls.filter(call => call.path === '/v1/decisions')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].json, { input_mode: 'secret', title: '秘密の入力：GitHub トークン', context: 'push に使います', source: { requester: 'ラピ', requester_bot_id: 'bot-1', session_label: '秘密の入力' } })
  assert.equal(creates[0].headers['idempotency-key'], 'abx-secret-sr-1111-0')
  assert.deepEqual(await r.mirror.openDecisionIds(), ['K-1111'])
})

test('S2: the Owner entered the secret in Approval Box: take, submit, and the value is in no file, no diag, no call but submit', async () => {
  const r = rig({ pending: [item('sr-2222')] })
  await r.mirror.scan(r.effect)
  await r.mirror.onDecision(r.effect, { id: 'K-2222', status: 'answered', answer: { secret_submitted: true } })
  assert.deepEqual(r.effects.filter(([m]) => m === 'secrets.submit'), [['secrets.submit', { id: 'sr-2222', value: SECRET }]])
  assert.ok(![...r.store.values()].some(text => text.includes(SECRET)) && !JSON.stringify(r.diag).includes(SECRET))
  await r.mirror.onDecision(r.effect, { id: 'K-2222', status: 'answered', answer: { secret_submitted: true } }) // a replayed event does not take again
  assert.equal(r.calls.filter(call => call.path.endsWith('/secret/take')).length, 1)
  r.world.pending = []; r.world.settled = [{ seq: 1, id: 'sr-2222', status: 'submitted' }]; r.world.seq = 1
  await r.mirror.scan(r.effect) // the echo of our own submit: no cancel
  assert.equal(r.calls.filter(call => call.path.endsWith('/cancel')).length, 0)
})

test('S2: 410 gone drops the row so S1 files a fresh card; a failed submit after the take loses the value on purpose and files a fresh card', async () => {
  const gone = rig({ pending: [item('sr-3333')], takeStatus: 410 })
  await gone.mirror.scan(gone.effect)
  await gone.mirror.onDecision(gone.effect, { id: 'K-3333', status: 'answered', answer: { secret_submitted: true } })
  assert.deepEqual(await gone.mirror.openDecisionIds(), [])
  await gone.mirror.scan(gone.effect)
  assert.deepEqual(await gone.mirror.openDecisionIds(), ['K-3333'])
  const keys = gone.calls.filter(call => call.path === '/v1/decisions').map(call => call.headers['idempotency-key'])
  assert.deepEqual(keys, ['abx-secret-sr-3333-0', 'abx-secret-sr-3333-1']) // a re-file never reuses the key of the card it replaces
  const lost = rig({ pending: [item('sr-4444')], submit: async () => { throw Object.assign(new Error('x'), { code: 'APPROVALS_EFFECT_FAILED' }) } })
  await lost.mirror.scan(lost.effect)
  await lost.mirror.onDecision(lost.effect, { id: 'K-4444', status: 'answered', answer: { secret_submitted: true } })
  assert.deepEqual(await lost.mirror.openDecisionIds(), [])
  assert.deepEqual(lost.diag.map(row => row.type), ['secret_lost'])
  assert.ok(![...lost.store.values()].some(text => text.includes(SECRET)))
  const closed = rig({ pending: [item('sr-5555')], submit: async () => { throw Object.assign(new Error('x'), { code: 'APPROVALS_EFFECT_REFUSED' }) } })
  await closed.mirror.scan(closed.effect)
  await closed.mirror.onDecision(closed.effect, { id: 'K-5555', status: 'answered', answer: { secret_submitted: true } })
  assert.deepEqual(await closed.mirror.openDecisionIds(), []) // settled elsewhere: nothing to file again
  assert.equal(JSON.parse(closed.store.get('secret-mirror.json')).rows['sr-5555'].state, 'settled')
})

test('S3: the Owner cancelled the card: the request is cancelled once', async () => {
  const r = rig({ pending: [item('sr-6666')] })
  await r.mirror.scan(r.effect)
  await r.mirror.onDecision(r.effect, { id: 'K-6666', status: 'cancelled' })
  await r.mirror.onDecision(r.effect, { id: 'K-6666', status: 'cancelled' })
  assert.equal(r.effects.filter(([m]) => m === 'secrets.cancel').length, 1)
})

test('S4/S5: settled in chat closes the card with the right reason; a request that vanished is cancelled_externally', async () => {
  const r = rig({ pending: [item('sr-7777'), item('sr-8888')] })
  await r.mirror.scan(r.effect)
  r.world.pending = []; r.world.seq = 1; r.world.settled = [{ seq: 1, id: 'sr-7777', status: 'submitted' }]
  await r.mirror.scan(r.effect)
  const cancels = r.calls.filter(call => call.path.endsWith('/cancel'))
  assert.deepEqual(cancels.map(call => [call.path, call.json.reason]).sort(), [['/v1/decisions/K-7777/cancel', 'submitted_externally'], ['/v1/decisions/K-8888/cancel', 'cancelled_externally']])
  await r.mirror.scan(r.effect)
  assert.equal(r.calls.filter(call => call.path.endsWith('/cancel')).length, 2, 'once each')
  assert.equal(JSON.parse(r.store.get('secret-mirror.json')).after, 1)
})

test('S6: Approval Box cannot create the card: nothing is recorded, one diag fact, and the next scan tries again', async () => {
  const r = rig({ pending: [item('sr-9999')], createStatus: 403 })
  await r.mirror.scan(r.effect); await r.mirror.scan(r.effect)
  assert.equal(r.calls.filter(call => call.path === '/v1/decisions').length, 2)
  assert.deepEqual(await r.mirror.openDecisionIds(), [])
  assert.equal(r.diag[0].type, 'secret_create_failed')
})

test('parent effects: sync lists pending + settled events, submit / cancel use an Owner context, a closed request is REFUSED and no message leaks', async () => {
  const { createApprovalBoxExtensionEffects } = await import('../src/approval-box-parent-effects.mjs')
  let listener = null
  const calls = []
  const requests = { watchLifecycle: fn => { listener = fn; return () => {} }, pending: () => [{ id: 'sr-1', botId: 'bot-1', label: 'L', message: 'M', path: '/x', at: 1 }],
    submit: async (id, value, context) => { calls.push(['submit', id, value, context]); if (id === 'sr-closed') throw new Error('SECRET_REQUEST_CLOSED'); if (id === 'sr-bad') throw new Error('boom ' + value) },
    cancel: async (id, context) => { calls.push(['cancel', id, context]) } }
  const effects = createApprovalBoxExtensionEffects({ lattice: {}, bots: {}, secrets: { requests, capture: operation => ({ operation }) } })
  listener({ event: 'created', item: { id: 'sr-1' } }); listener({ event: 'submitted', item: { id: 'sr-9' } })
  assert.deepEqual(await effects('secrets.sync', { after: 0 }), { seq: 1, pending: [{ id: 'sr-1', botId: 'bot-1', label: 'L', message: 'M', terminalId: null }], settled: [{ seq: 1, id: 'sr-9', status: 'submitted' }] })
  assert.deepEqual((await effects('secrets.sync', { after: 1 })).settled, [])
  assert.deepEqual(await effects('secrets.submit', { id: 'sr-1', value: 'V' }), { ok: true })
  assert.deepEqual(calls[0], ['submit', 'sr-1', 'V', { operation: 'secrets.submit' }])
  await assert.rejects(effects('secrets.submit', { id: 'sr-closed', value: 'V' }), { code: 'APPROVALS_EFFECT_REFUSED' })
  await assert.rejects(effects('secrets.submit', { id: 'sr-bad', value: 'TOPSECRET' }), error => error.code === 'APPROVALS_EFFECT_FAILED' && !String(error.message).includes('TOPSECRET'))
  assert.deepEqual(await effects('secrets.cancel', { id: 'sr-1' }), { ok: true })
  const bare = createApprovalBoxExtensionEffects({ lattice: {}, bots: {} })
  await assert.rejects(bare('secrets.sync', { after: 0 }), { code: 'APPROVAL_BOX_EXTENSION_SESSION_UNAVAILABLE' })
})

test('protocol: the secret effects are validated and carry no extra keys', () => {
  validateApprovalsEffect('secrets.sync', { after: 0 }); validateApprovalsEffect('secrets.submit', { id: 'sr-1', value: 'x' }); validateApprovalsEffect('secrets.cancel', { id: 'sr-1' })
  assert.throws(() => validateApprovalsEffect('secrets.submit', { id: 'sr-1', value: '' })); assert.throws(() => validateApprovalsEffect('secrets.cancel', { id: 'sr-1', value: 'x' }))
  validateApprovalsEffectResult('secrets.sync', { seq: 1, pending: [{ id: 'sr-1' }], settled: [{ seq: 1, id: 'sr-2', status: 'cancelled' }] })
  assert.throws(() => validateApprovalsEffectResult('secrets.sync', { seq: 1, pending: [], settled: [{ seq: 1, id: 'x', status: 'open' }] }))
  validateApprovalsEffectResult('secrets.submit', { ok: true })
})

test('secret row machine: only a filed card opens, only an open row is closed or spent, and an open row never ages', () => {
  for (const [from, type, to] of [[undefined, 'FILED', 'open'], ['refile', 'FILED', 'open'], ['open', 'CLOSED', 'settled'], ['open', 'LOST', 'refile'], ['settled', 'AGED', 'removed'], ['refile', 'AGED', 'removed']]) assert.equal(secretNext(from, type), to)
  assert.equal(secretNext('open', 'AGED'), 'open')
  for (const type of ['FILED', 'CLOSED', 'LOST']) assert.equal(secretNext('settled', type), 'settled')
})
