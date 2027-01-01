import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createDirectEntry, createProviderClient, serviceOrigin } from '../src/auth-mediation/direct-entry.mjs'
import { authMediationToolHandlers, authMediationTools } from '../src/auth-mediation/mcp.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import definition from '../src/auth-mediation/direct-entry-reservation.machine.json' with { type: 'json' }
import sessionDefinition from '../src/auth-mediation/direct-entry-session.machine.json' with { type: 'json' }
import { createRunner } from '../src/diagrams/runner.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const TUPLE = { device: 'mac-1', account: 'qa-main', field: 'password' }, KEY = 'mac-1 qa-main password', CWD = '/srv/bellteam/bots/bot-a', SECRET = 'synthetic-pw-not-real'
const server = generateKeyPairSync('ed25519'), device = generateKeyPairSync('ed25519')
const pubPem = k => k.publicKey.export({ type: 'spki', format: 'pem' })

function setup({ grants = 1, observe, origin = 'https://example.test' } = {}) {
  const lines = [], reads = []
  const store = { policy: { ...emptyPolicy(), vault: 'v', bots: { 'bot-a': { grants: Array.from({ length: grants }, () => ({ command: 'direct-entry ' + KEY })) } },
    direct_entries: { [KEY]: { origin, user: 'qa@example.test', label: 'QA account', device_key: pubPem(device) } } }, read: async () => structuredClone(store.policy), write: async p => { store.policy = structuredClone(p) } }
  const items = createItemCache({ runOp: async args => { reads.push(args[2]); return JSON.stringify({ fields: [{ label: 'entry_secret', value: SECRET }] }) } })
  const core = createAuthCore({ directEntry: { serverKey: server.privateKey, observe, expirySeconds: 5 }, store, items, audit: l => lines.push(l), roots: () => ({ 'bot-a': CWD }) })
  return { core, store, reads, lines }
}
const ask = (t, extra) => t.core['direct-entry']({ ...TUPLE, botId: 'bot-a', via: 'mcp' }, {}, extra)
// One extension invocation against the module; frames are the only link.
function provider(t, { services = [{ type: 'url', identifier: 'https://example.test/login' }], deviceKey = device.privateKey, id = 'mac-1' } = {}) {
  const frames = [], session = t.core.openProviderSession(f => frames.push(f))
  const client = createProviderClient({ device: id, deviceKey, serverPublicKey: server.publicKey, services })
  const tick = () => new Promise(r => setTimeout(r, 20))
  return { frames, session, client, tick, async connect() { await session.receive(client.hello(frames.shift())); await tick() } }
}

test('authorized selection releases once: one credential inside the session, the seat sees only a status, approval is spent', async () => {
  const t = setup(), seat = ask(t), p = provider(t); await p.tick()
  await p.connect()
  const listed = p.client.open(p.frames.shift()); assert.equal(listed.label, 'QA account'); assert.equal(t.reads.length, 0)
  await p.session.receive(p.client.seal({ t: 'select', challenge: listed.challenge })); await p.tick()
  assert.deepEqual(p.client.open(p.frames.shift()), { t: 'credential', user: 'qa@example.test', password: SECRET })
  assert.deepEqual(await seat, { status: 'indeterminate' }) // completion alone proves nothing
  assert.equal(t.store.policy.bots['bot-a'].grants.length, 0)
  assert.deepEqual(await ask(t), { status: 'denied' }); assert.equal(t.reads.length, 1)
  assert.ok(!JSON.stringify(t.lines).includes(SECRET))
})

test('independent evidence upgrades the answer; human_required is kept', async () => {
  for (const seen of ['entered', 'verified', 'human_required']) {
    const t = setup({ observe: async () => seen }), seat = ask(t), p = provider(t); await p.tick(); await p.connect()
    const { challenge } = p.client.open(p.frames.shift()); await p.session.receive(p.client.seal({ t: 'select', challenge })); await p.tick()
    assert.deepEqual(await seat, { status: seen })
  }
  const t = setup(), seat = ask(t), p = provider(t); await p.tick(); await p.connect(); p.client.open(p.frames.shift())
  await p.session.receive(p.client.seal({ t: 'human' })); assert.deepEqual(await seat, { status: 'human_required' }); assert.equal(t.reads.length, 0); assert.equal(t.store.policy.bots['bot-a'].grants.length, 1)
})

test('provider sessions without a device proof are evicted oldest first and time out; a proven one stays', async () => {
  const t = setup(), seat = ask(t), real = provider(t); await real.tick(); await real.connect()
  const { challenge } = real.client.open(real.frames.shift())
  const closed = [], idle = Array.from({ length: 8 }, (_, i) => t.core.openProviderSession(() => {}, () => closed.push(i)))
  assert.deepEqual(closed, [0, 1, 2]) // one proven + five unproven stay open
  await real.session.receive(real.client.seal({ t: 'select', challenge })); await real.tick()
  assert.equal(real.client.open(real.frames.shift()).password, SECRET); assert.deepEqual(await seat, { status: 'indeterminate' })
  for (const session of idle) session.close()

  const short = createDirectEntry({ store: t.store, items: null, serverKey: server.privateKey, authorize: () => 'denied', helloSeconds: 0.01 })
  let gone = false; short.openSession(() => {}, () => { gone = true }); await real.tick()
  assert.equal(gone, true)
})

test('a refused origin closes its session', async () => {
  const t = setup(), seat = ask(t); let gone = false
  const frames = [], session = t.core.openProviderSession(f => frames.push(f), () => { gone = true })
  const client = createProviderClient({ device: 'mac-1', deviceKey: device.privateKey, serverPublicKey: server.publicKey, services: [{ type: 'url', identifier: 'https://other.test/' }] })
  await new Promise(r => setTimeout(r, 20)); await session.receive(client.hello(frames.shift()))
  assert.deepEqual(await seat, { status: 'target_mismatch' }); assert.equal(gone, true)
})

test('refusals before selection read no custody and spend nothing', async () => {
  const cases = [
    [{ services: [{ type: 'url', identifier: 'https://example.test.evil.test/' }] }, 'target_mismatch'],
    [{ services: [{ type: 'url', identifier: 'https://example.test:8443/' }] }, 'target_mismatch'],
    [{ services: [{ type: 'url', identifier: 'http://example.test/' }] }, 'unavailable'],
    [{ services: [{ type: 'domain', identifier: 'example.test' }] }, 'unavailable'],
    [{ services: [{ type: 'url', identifier: 'https://example.test/' }, { type: 'url', identifier: 'https://other.test/' }] }, 'unavailable'],
  ]
  for (const [opts, status] of cases) {
    const t = setup(), seat = ask(t), p = provider(t, opts); await p.tick(); await p.connect()
    assert.deepEqual(await seat, { status }, JSON.stringify(opts)); assert.equal(t.reads.length, 0); assert.equal(t.store.policy.bots['bot-a'].grants.length, 1)
  }
  assert.equal(serviceOrigin([{ type: 'url', identifier: 'https://example.test:443/a' }]), 'https://example.test')
})

test('wrong device key, wrong device id, no grant, unknown tuple and a second request for the same tuple are denied without a read', async () => {
  const wrong = generateKeyPairSync('ed25519')
  let t = setup(), seat = ask(t), p = provider(t, { deviceKey: wrong.privateKey }); await p.tick(); await p.connect(); p.session.close()
  assert.deepEqual(await seat, { status: 'denied' }) // a bad proof cannot cancel the request; it expires unspent
  t = setup(); seat = ask(t); await new Promise(r => setTimeout(r, 20)); assert.deepEqual(await ask(t), { status: 'denied' }) // concurrent request for the same tuple
  p = provider(t, { id: 'mac-2' }); await p.tick(); await p.connect(); p.session.close(); await seat
  assert.deepEqual(await setup({ grants: 0 }).core['direct-entry']({ ...TUPLE, botId: 'bot-a', via: 'mcp' }, {}), { status: 'denied' })
  assert.deepEqual(await setup().core['direct-entry']({ ...TUPLE, account: 'other', botId: 'bot-a', via: 'mcp' }, {}), { status: 'denied' })
  assert.equal(t.reads.length, 0)
})

test('a replayed select, a stale challenge, a competing session and an expired grant never release twice', async () => {
  const t = setup({ grants: 1 }), seat = ask(t), p = provider(t); await p.tick(); await p.connect()
  const { challenge } = p.client.open(p.frames.shift())
  const rival = provider(t); await rival.tick(); await rival.session.receive(rival.client.hello(rival.frames.shift())); await rival.tick(); assert.equal(rival.frames.length, 0) // the device is already bound: no label for a second session
  await p.session.receive(p.client.seal({ t: 'select', challenge })); await p.tick()
  assert.equal((await seat).status, 'indeterminate'); await p.session.receive(p.client.seal({ t: 'select', challenge })); assert.equal(t.reads.length, 1)
  const stale = setup(), s2 = ask(stale), q = provider(stale); await q.tick(); await q.connect(); q.client.open(q.frames.shift())
  await q.session.receive(q.client.seal({ t: 'select', challenge: 'AAAA' })); assert.deepEqual(await s2, { status: 'target_mismatch' }); assert.equal(stale.reads.length, 0)
  const gone = setup(), s3 = ask(gone), r = provider(gone); await r.tick(); await r.connect(); const c3 = r.client.open(r.frames.shift())
  gone.store.policy.bots['bot-a'].grants = [] // revoked while pending
  await r.session.receive(r.client.seal({ t: 'select', challenge: c3.challenge })); assert.deepEqual(await s3, { status: 'denied' }); assert.equal(gone.reads.length, 0)
})

test('cancellation and loss: before selection nothing is spent; after the approval is spent the answer stays indeterminate', async () => {
  const t = setup(), controller = new AbortController(), seat = ask(t, { signal: controller.signal }); await new Promise(r => setTimeout(r, 20)); controller.abort()
  assert.deepEqual(await seat, { status: 'unavailable' }); assert.equal(t.store.policy.bots['bot-a'].grants.length, 1)
  const u = setup(), s2 = ask(u), p = provider(u); await p.tick(); await p.connect(); p.client.open(p.frames.shift()); p.session.close()
  assert.deepEqual(await s2, { status: 'unavailable' }); assert.equal(u.reads.length, 0)
})

test('enrollment: the pin is public and admin only; register and remove need the entry program with a decision once it is set, and refuse any bad shape', async () => {
  const dev = generateKeyPairSync('ed25519'), good = { device: 'mac-1', account: 'qa-main', field: 'password', origin: 'https://example.test', user: 'qa@example.test', label: 'QA account', device_key: pubPem(dev) }
  const t = setup(); t.store.policy.admins = ['bot-admin']
  assert.equal((await t.core.admin('bot-a', 'entry.pubkey')).outcome, 'denied')
  const pin = await t.core.admin('bot-admin', 'entry.pubkey'); assert.equal(pin.outcome, 'ok')
  assert.equal(Buffer.from(pin.lines[1].slice(4), 'base64').compare(server.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)), 0)
  for (const bad of [{ origin: 'http://example.test' }, { origin: 'https://example.test/path' }, { origin: 'https://EXAMPLE.test' }, { device: 'A B' }, { label: '' }, { user: 'a\nb' }, { device_key: pubPem(generateKeyPairSync('ec', { namedCurve: 'prime256v1' })) }, { device_key: 'nope' }])
    assert.equal((await t.core.admin('bot-admin', 'entry.register', { ...good, ...bad })).outcome, 'error', JSON.stringify(bad))
  assert.equal((await t.core.admin('bot-a', 'entry.register', good)).outcome, 'denied')
  assert.equal((await t.core.admin('bot-admin', 'entry.register', good)).outcome, 'ok')
  assert.equal(t.store.policy.direct_entries[KEY].origin, 'https://example.test'); assert.ok(!JSON.stringify(t.lines).includes('BEGIN PUBLIC'))
  assert.equal((await t.core.admin('bot-admin', 'entry.remove', good)).outcome, 'ok'); assert.equal(t.store.policy.direct_entries[KEY], undefined)
  t.store.policy.entry = { path: '/x', sha256: 'a'.repeat(64) }
  assert.equal((await t.core.admin('bot-admin', 'entry.register', good)).outcome, 'denied') // after the entry program is set, registration only comes from it with a decision record
})

test('the wire carries only three IDs and a status', () => {
  const ctx = { generation: 'g1' }, ok = { ...TUPLE, botId: 'bot-a', via: 'mcp' }
  validateAuthMediationRequest('direct-entry', ok, ctx)
  for (const extra of [{ url: 'https://x.test' }, { text: 'x' }, { submit: true }, { via: 'host-socket' }, { device: 'A B' }])
    assert.throws(() => validateAuthMediationRequest('direct-entry', { ...ok, ...extra }, ctx))
  validateAuthMediationResult('direct-entry', { status: 'entered' })
  for (const bad of [{ status: 'ok' }, { status: 'entered', detail: 'x' }]) assert.throws(() => validateAuthMediationResult('direct-entry', bad))
})

test('seat tool: listed with three registered IDs only; the Bot ID comes from the transport, nothing else reaches the facade, no facade means unavailable and never exec', async () => {
  const tool = authMediationTools((properties, required = []) => ({ type: 'object', properties, required })).find(t => t.name === 'auth_direct_entry')
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['device', 'account', 'field']); assert.deepEqual(tool.inputSchema.required, ['device', 'account', 'field'])
  let seen = null, execCalled = false
  const out = await authMediationToolHandlers.auth_direct_entry({ args: { ...TUPLE, botId: 'bot-evil', url: 'https://x.test', text: 'x' }, from: 'bot-a', authDirectEntry: input => { seen = input; return { status: 'denied' } }, authExec: () => { execCalled = true } })
  assert.deepEqual(seen, { botId: 'bot-a', ...TUPLE }); assert.deepEqual(out, { status: 'denied' }); assert.equal(execCalled, false)
  assert.deepEqual(await authMediationToolHandlers.auth_direct_entry({ args: TUPLE, from: 'bot-a', authExec: () => { execCalled = true } }), { status: 'unavailable' }); assert.equal(execCalled, false)
})

test('direct-entry-reservation: every row of the machine, and the first end wins', () => {
  const into = { waiting: [], bound: ['BIND'], spent: ['BIND', 'SPENT'], ended: ['ABORT'] }
  const rows = {
    waiting: { BIND: 'bound', ORIGIN_MISSING: 'unavailable', ORIGIN_MISMATCH: 'target_mismatch', TIMEOUT: 'denied', ABORT: 'unavailable' },
    bound: { HUMAN: 'human_required', MISMATCH: 'target_mismatch', SPEND_DENIED: 'denied', SPENT: 'spent', SESSION_CLOSED: 'unavailable', ABORT: 'unavailable', TIMEOUT: 'denied' },
    spent: { CUSTODY_FAILED: 'unavailable', SENT: 'indeterminate', SEND_FAILED: 'indeterminate', SESSION_CLOSED: 'indeterminate', ABORT: 'indeterminate', TIMEOUT: 'indeterminate', MISMATCH: 'target_mismatch' },
    ended: {},
  }
  assert.deepEqual(Object.keys(definition.states), Object.keys(rows))
  for (const [state, events] of Object.entries(rows)) {
    assert.deepEqual(Object.keys(definition.states[state].on ?? {}).sort(), Object.keys(events).sort(), state)
    for (const [event, next] of Object.entries(events)) {
      const answers = [], run = createRunner(definition, { actions: { answer: (_event, { status }) => answers.push(status) } })
      for (const type of [...into[state], event]) run.send({ type })
      const target = rows[next] ? next : 'ended'
      assert.deepEqual([run.value, answers], [target, rows[next] ? [] : [next]], state + ' ' + event)
    }
  }
  const answers = [], run = createRunner(definition, { actions: { answer: (_event, { status }) => answers.push(status) } })
  for (const type of ['BIND', 'TIMEOUT', 'SPENT', 'SENT', 'SESSION_CLOSED']) run.send({ type })
  assert.deepEqual([run.value, answers], ['ended', ['denied']])
})

test('direct-entry-session: every row of the machine', () => {
  const into = { hello: [], listed: ['PROOF_OK'], claimed: ['PROOF_OK', 'SELECT'], closed: ['CLOSE'] }
  const ends = ['RESERVATION_ENDED', 'BAD_FRAME', 'IDLE_TIMEOUT', 'CLOSE']
  const closing = events => Object.fromEntries(events.map(event => [event, ['closed', 'teardown']]))
  const rows = {
    hello: { PROOF_OK: ['listed'], ...closing(['PROOF_REFUSED', 'BAD_FRAME', 'EVICTED', 'IDLE_TIMEOUT', 'CLOSE']) },
    listed: { HUMAN: ['listed', 'HUMAN'], SELECT: ['claimed'], OTHER_MESSAGE: ['listed', 'MISMATCH'], ...closing(ends) },
    claimed: { HUMAN: ['claimed', 'MISMATCH'], SELECT: ['claimed', 'MISMATCH'], OTHER_MESSAGE: ['claimed', 'MISMATCH'], ...closing(ends) },
    closed: {},
  }
  assert.deepEqual(Object.keys(sessionDefinition.states), Object.keys(rows))
  for (const [state, events] of Object.entries(rows)) {
    assert.deepEqual(Object.keys(sessionDefinition.states[state].on ?? {}).sort(), Object.keys(events).sort(), state)
    for (const [event, [next, ...effects]] of Object.entries(events)) {
      const done = [], run = createRunner(sessionDefinition, { actions: { tell: (_event, params) => done.push(params.event), teardown: () => done.push('teardown') } })
      for (const type of into[state]) run.send({ type })
      done.length = 0; run.send({ type: event })
      assert.deepEqual([run.value, done], [next, effects], state + ' ' + event)
    }
  }
})
