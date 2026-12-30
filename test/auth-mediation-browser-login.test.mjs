import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache, itemNotFound } from '../src/auth-mediation/items.mjs'
import { totpCode } from '../src/auth-mediation/browser-login.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const ITEM = 'browser-login google-quolu', ORIGIN = 'https://accounts.google.com', WHO = 'internal:bellteam-browser'
const GOOD = { username: 'quolu@example.test', password: 'pw-SECRET-123', allowed_origin: ORIGIN, account_scope: 'internal-browser-autologin-only' }
const itemJson = fields => JSON.stringify({ fields: Object.entries(fields).map(([label, value]) => ({ label, value })) })

function setup({ grants = [ITEM], stopped = [], item = GOOD, now = new Date('2026-12-17T00:00:59Z') } = {}) {
  const store = { policy: { ...emptyPolicy(), vault: 'v', units: { [WHO]: { grants: grants.map(command => ({ command })) } }, stopped }, read: async () => structuredClone(store.policy), write: async p => { store.policy = p } }
  let reads = 0
  const items = createItemCache({ runOp: async args => { reads++; if (args[2] !== ITEM) throw itemNotFound(); return itemJson(item) } })
  const lines = []
  const core = createAuthCore({ store, items, audit: l => lines.push(l), roots: () => ({}), now: () => now })
  return { core, lines, reads: () => reads }
}
const acquire = (t, request = { item: ITEM, origin: ORIGIN }) => t.core.browserLogin(request)

test('RFC 6238 SHA-1 vectors (8-digit reference truncated to the last 6 digits)', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // "12345678901234567890"
  assert.equal(totpCode(secret, 59_000), '287082'); assert.equal(totpCode(secret, 1_111_111_109_000), '081804'); assert.equal(totpCode(secret, 20_000_000_000_000), '353130')
  assert.throws(() => totpCode('not base32 !', 0), /BROWSER_TOTP_INVALID/u)
})

test('grant: password-only item answers username and password and null totp; audit has no value', async () => {
  const t = setup()
  assert.deepEqual(await acquire(t), { ok: true, username: GOOD.username, password: GOOD.password, totpCode: null })
  const line = t.lines.at(-1)
  assert.equal(line.caller, WHO); assert.equal(line.item, ITEM); assert.equal(line.origin, ORIGIN); assert.equal(line.outcome, 'granted'); assert.equal(line.hasTotp, false)
  assert.doesNotMatch(JSON.stringify(t.lines), /SECRET|quolu@example/u)
})

test('totp: a native 1Password OTP field (otpauth URI, any label) works; unsupported URI is error', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', uri = `otpauth://totp/Google:q%40example.test?secret=${secret}&issuer=Google`
  const run = async value => { const policy = { ...emptyPolicy(), vault: 'v', units: { [WHO]: { grants: [{ command: ITEM }] } } }, lines = [] // the item is a real 1Password shape: the OTP field has type OTP and a free label
    const json = JSON.stringify({ fields: [...Object.entries(GOOD).map(([label, v]) => ({ label, value: v })), { label: '2FA', type: 'OTP', value }] })
    const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items: createItemCache({ runOp: async () => json }), audit: l => lines.push(l), roots: () => ({}), now: () => new Date(59_000) })
    return { answer: await core.browserLogin({ item: ITEM, origin: ORIGIN }), lines } }
  const ok = await run(uri)
  assert.deepEqual(ok.answer, { ok: true, username: GOOD.username, password: GOOD.password, totpCode: '287082' })
  assert.doesNotMatch(JSON.stringify(ok), new RegExp(secret, 'u')); assert.equal(ok.lines.at(-1).hasTotp, true)
  assert.equal((await run(uri + '&digits=8')).answer.totpCode, '94287082') // RFC 6238 8-digit vector at T=59
  assert.deepEqual((await run('otpauth://hotp/x?secret=' + secret)).answer, { ok: false, outcome: 'error' })
})

test('totp: the code is computed inside; totp_secret never leaves and is not in the audit', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  const t = setup({ item: { ...GOOD, totp_secret: secret }, now: new Date(59_000) })
  const answer = await acquire(t)
  assert.deepEqual(answer, { ok: true, username: GOOD.username, password: GOOD.password, totpCode: '287082' })
  assert.doesNotMatch(JSON.stringify([answer, t.lines]), new RegExp(secret, 'u')); assert.equal(t.lines.at(-1).hasTotp, true)
  const bad = setup({ item: { ...GOOD, totp_secret: '!!!' } }); assert.deepEqual(await acquire(bad), { ok: false, outcome: 'error' }) // never a password-only answer
})

test('deny: no grant, a grant for another item, a stopped item, an unregistered item refuse before or without a value', async () => {
  const none = setup({ grants: [] }); assert.deepEqual(await acquire(none), { ok: false, outcome: 'denied' }); assert.equal(none.reads(), 0)
  const other = setup({ grants: ['browser-login other'] }); assert.equal((await acquire(other)).outcome, 'denied'); assert.equal(other.reads(), 0)
  const stopped = setup({ stopped: [ITEM] }); assert.equal((await acquire(stopped)).outcome, 'stopped'); assert.equal(stopped.reads(), 0)
  const missing = setup({ grants: ['browser-login nope'] }); assert.deepEqual(await acquire(missing, { item: 'browser-login nope', origin: ORIGIN }), { ok: false, outcome: 'not-registered' })
  const shape = setup(); assert.equal((await acquire(shape, { item: 'wrapkey x', origin: ORIGIN })).outcome, 'denied'); assert.equal((await acquire(shape, { item: ITEM, origin: 'http://accounts.google.com' })).outcome, 'denied'); assert.equal(shape.reads(), 0)
  assert.doesNotMatch(JSON.stringify([none.lines, other.lines, stopped.lines, missing.lines]), /pw-SECRET/u)
})

test('a seat or script grant on the same command text does not open it (only the internal unit does)', async () => {
  const policy = { ...emptyPolicy(), vault: 'v', units: { '/srv/x/caller.sock': { grants: [{ command: ITEM }] } }, bots: { 'bot-aaaaaaaa': { grants: [{ command: ITEM }] } } }
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items: createItemCache({ runOp: async () => itemJson(GOOD) }), audit: () => {}, roots: () => ({}) })
  assert.equal((await core.browserLogin({ item: ITEM, origin: ORIGIN })).outcome, 'denied')
})

test('origin mismatch and scope mismatch fail closed', async () => {
  const t = setup(); assert.deepEqual(await acquire(t, { item: ITEM, origin: 'https://evil.example' }), { ok: false, outcome: 'origin-mismatch' })
  const wrongOrigin = setup({ item: { ...GOOD, allowed_origin: 'https://login.example' } }); assert.equal((await acquire(wrongOrigin)).outcome, 'origin-mismatch')
  const scope = setup({ item: { ...GOOD, account_scope: 'anything-else' } }); assert.equal((await acquire(scope)).outcome, 'denied')
  const noScope = setup({ item: { username: 'u', password: 'p', allowed_origin: ORIGIN } }); assert.equal((await acquire(noScope)).outcome, 'denied')
  const noPassword = setup({ item: { ...GOOD, password: '' } }); assert.equal((await acquire(noPassword)).outcome, 'error')
  assert.doesNotMatch(JSON.stringify([t.lines, wrongOrigin.lines, scope.lines]), /pw-SECRET|quolu@example/u)
})

test('protocol: only {item, origin} in, only the two answer shapes out', () => {
  const context = { generation: 'g1' }, ok = { item: ITEM, origin: ORIGIN }
  validateAuthMediationRequest('browserLogin.acquire', ok, context)
  for (const bad of [{ ...ok, caller: WHO }, { ...ok, cwd: '/x' }, { item: 'http x', origin: ORIGIN }, { item: ITEM, origin: 'https://a.example/path' }, { item: ITEM }]) assert.throws(() => validateAuthMediationRequest('browserLogin.acquire', bad, context), /AUTH_MEDIATION_INVALID/u)
  validateAuthMediationResult('browserLogin.acquire', { ok: true, username: 'u', password: 'p', totpCode: '123456' })
  validateAuthMediationResult('browserLogin.acquire', { ok: false, outcome: 'origin-mismatch' })
  for (const bad of [{ ok: true, username: 'u', password: 'p', totpCode: '12', totp_secret: 'X' }, { ok: false, outcome: 'granted' }, { ok: true, username: 'u', password: 'p' }]) assert.throws(() => validateAuthMediationResult('browserLogin.acquire', bad))
})

// F29: a Bot's own granted login.
const SEAT_ITEM = 'browser-login moneyforward', MF = 'https://id.moneyforward.com', BOT = 'bot-96c3bae4'
const SEAT = { username: 'seat@example.test', password: 'pw-SECRET-seat', allowed_origin: MF, account_scope: 'seat-browser-login', OTP_UPPER: 'UPPER-SECRET' }
function seatSetup({ bot = BOT, item = SEAT, stopped = [] } = {}) {
  const policy = { ...emptyPolicy(), vault: 'v', bots: { [bot]: { grants: [{ command: SEAT_ITEM }, { command: ITEM }] } }, units: { [WHO]: { grants: [{ command: ITEM }] } }, stopped }
  let reads = 0
  const lines = [], items = createItemCache({ runOp: async args => { reads++; return itemJson(args[2] === ITEM ? GOOD : item) } })
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items, audit: l => lines.push(l), roots: () => ({ [BOT]: '/srv/bellteam/bots/' + BOT }), now: () => new Date('2026-12-30T00:00:00Z'), realpath: async p => p })
  return { core, lines, reads: () => reads }
}
const seatAsk = (t, extra = {}) => t.core.browserLoginForBot({ botId: BOT, item: SEAT_ITEM, origin: MF, ...extra })

test('seat login: the granted Bot gets the values; the audit names the Bot and holds no value', async () => {
  const t = seatSetup()
  assert.deepEqual(await seatAsk(t), { ok: true, username: SEAT.username, password: SEAT.password, totpCode: null })
  const line = t.lines.at(-1)
  assert.deepEqual([line.caller, line.item, line.origin, line.via, line.outcome], ['bot:' + BOT, SEAT_ITEM, MF, 'seat-browser', 'granted'])
  assert.doesNotMatch(JSON.stringify(t.lines), /SECRET|seat@example/u)
})

test("seat login: no grant or another Bot's grant reads nothing; a Google item and a wrong origin are refused", async () => {
  const other = seatSetup({ bot: 'bot-bbbbbbbb' })
  assert.deepEqual(await seatAsk(other), { ok: false, outcome: 'denied' }); assert.equal(other.reads(), 0)
  const stopped = seatSetup({ stopped: [SEAT_ITEM] }); assert.equal((await seatAsk(stopped)).outcome, 'stopped'); assert.equal(stopped.reads(), 0)
  const google = seatSetup(); assert.deepEqual(await seatAsk(google, { item: ITEM, origin: ORIGIN }), { ok: false, outcome: 'denied' }) // even with a mistaken Bot grant
  const wrong = seatSetup(); assert.deepEqual(await seatAsk(wrong, { origin: 'https://evil.example' }), { ok: false, outcome: 'origin-mismatch' })
  const internal = seatSetup({ item: SEAT }); assert.equal((await internal.core.browserLogin({ item: SEAT_ITEM, origin: MF })).outcome, 'denied') // the internal identity has no grant for it
})

test('a browser-login grant opens nothing through exec', async () => {
  const t = seatSetup()
  for (const command of [['browser-login', 'moneyforward'], [SEAT_ITEM]]) {
    const out = await t.core.resolve({ command, cwd: '/srv/bellteam/bots/' + BOT, via: 'container-socket' })
    assert.equal(out.outcome, 'denied'); assert.equal(out.env, undefined)
  }
  assert.equal(t.reads(), 0)
})

test('protocol: the seat method needs botId, item and origin; the internal method takes no botId', () => {
  const context = { generation: 'g1' }, ok = { botId: BOT, item: SEAT_ITEM, origin: MF }
  validateAuthMediationRequest('browserLogin.acquireForBot', ok, context)
  for (const bad of [{ item: SEAT_ITEM, origin: MF }, { ...ok, botId: '' }, { ...ok, cwd: '/x' }, { ...ok, origin: 'http://a.example' }]) assert.throws(() => validateAuthMediationRequest('browserLogin.acquireForBot', bad, context), /AUTH_MEDIATION_INVALID/u)
  assert.throws(() => validateAuthMediationRequest('browserLogin.acquire', ok, context), /AUTH_MEDIATION_INVALID/u)
  validateAuthMediationResult('browserLogin.acquireForBot', { ok: false, outcome: 'denied' })
})
