import assert from 'node:assert/strict'
import test from 'node:test'
import { ConversationRouting, GEMINI_ENDPOINT, TYPESAFE_ENDPOINT } from '../src/conversation/routing.mjs'

const endpoint = TYPESAFE_ENDPOINT
test('construction does no credential work; one call holds the same context and drops its reference at terminal', async () => {
  const context = Object.freeze({ operation: 'parent' }), calls = []
  const routing = new ConversationRouting({ read: async value => {
    assert.equal(value, context); calls.push('read'); return { enabled: true, epoch: 3, apiKey: 'private-provider-key' }
  }, fetcher: async () => { calls.push('fetch'); return 'judgment' } })
  assert.deepEqual(calls, [])
  let escaped
  assert.equal(await routing.withRouting(context, async configuration => {
    escaped = configuration
    assert.equal(configuration.apiKey, 'private-provider-key')
    assert.doesNotMatch(JSON.stringify(configuration), /private-provider-key|apiKey/u)
    return configuration.fetcher(endpoint, {})
  }), 'judgment')
  assert.deepEqual(calls, ['read', 'fetch'])
  assert.deepEqual(routing.snapshot(), { enabled: true, epoch: 3 })
  assert.throws(() => escaped.apiKey, { code: 'CONVERSATION_ROUTING_STALE' })
})

test('a read overtaken by changed never reaches the consumer or sends HTTP', async () => {
  const pending = Promise.withResolvers()
  const routing = new ConversationRouting({ read: () => pending.promise, fetcher: () => assert.fail('HTTP') })
  const run = routing.withRouting({}, () => assert.fail('stale credential consumer'))
  assert.deepEqual(routing.changed({ enabled: false, epoch: 1 }), { applied: true, epoch: 1 })
  pending.resolve({ enabled: true, epoch: 0, apiKey: 'late secret' })
  await assert.rejects(run, { code: 'CONVERSATION_ROUTING_STALE' })
})

test('disable or credential epoch change refuses a new fetch immediately without secret reflection', async () => {
  const routing = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'credential' }),
    fetcher: () => assert.fail('new HTTP after disable') })
  await routing.withRouting({}, async configuration => {
    routing.changed({ enabled: false, epoch: 2 })
    assert.throws(() => configuration.apiKey, { code: 'CONVERSATION_ROUTING_STALE' })
    assert.throws(() => configuration.fetcher(endpoint, {}), { code: 'CONVERSATION_ROUTING_STALE' })
  })
  assert.throws(() => routing.changed({ enabled: true, epoch: 1 }), { code: 'CONVERSATION_ROUTING_STALE' })
})

test('already issued fetch finishes once; changed does not abort or retry it', async () => {
  const response = Promise.withResolvers(), issued = Promise.withResolvers()
  let count = 0
  const routing = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'credential' }),
    fetcher: () => { count++; issued.resolve(); return response.promise } })
  const run = routing.withRouting({}, configuration => configuration.fetcher(endpoint, {}))
  await issued.promise
  routing.changed({ enabled: false, epoch: 2 })
  response.resolve('original result')
  assert.equal(await run, 'original result')
  assert.equal(count, 1)
})

test('unconfigured state is usable without HTTP, while extra settings and arbitrary endpoints are refused', async () => {
  const disabled = new ConversationRouting({ read: async () => ({ enabled: false, epoch: 0, apiKey: null }),
    fetcher: () => assert.fail('HTTP') })
  await disabled.withRouting({}, async configuration => {
    assert.equal(configuration.apiKey, null)
    assert.equal(configuration.enabled, false)
    assert.throws(() => configuration.fetcher(endpoint, {}), { code: 'JEV_API_KEY_MISSING' })
  })
  const invalid = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'secret', extraProvider: 'not allowed' }) })
  await assert.rejects(invalid.withRouting({}, () => {}), { code: 'CONVERSATION_ROUTING_INPUT_INVALID' })
  const disabledKey = new ConversationRouting({ read: async () => ({ enabled: false, epoch: 1, apiKey: 'secret' }) })
  await assert.rejects(disabledKey.withRouting({}, () => assert.fail('disabled credential')), { code: 'CONVERSATION_ROUTING_INPUT_INVALID' })
  const active = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'secret' }) })
  await active.withRouting({}, async configuration => {
    assert.throws(() => configuration.fetcher('https://other.invalid', {}), { code: 'CONVERSATION_ROUTING_ENDPOINT_INVALID' })
  })
})

const unifiedConfig = (overrides = {}) => ({
  enabled: true,
  epoch: 1,
  priority: 'typesafe',
  features: { roomRouting: true, cloneOffload: true },
  apiKey: 'ts-key',
  providers: {
    typesafe: { configured: true, apiKey: 'ts-key' },
    gemini: { configured: true, apiKey: 'gm-key' },
  },
  ...overrides,
})

const jsonResponse = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
})

test('pinned TypeSafe and Gemini Decisions wire schemas match live endpoints (input, no criteria on Gemini noul)', async () => {
  const seen = []
  const fetcher = async (url, options) => {
    seen.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) })
    if (String(url) === TYPESAFE_ENDPOINT) {
      return jsonResponse(200, { answers: { clear: { noul: 0.9 }, owner: { choice: 'bot-a' } } })
    }
    return jsonResponse(200, { answers: { clear: { type: 'noul', noul: 0.85, confidence: 0.85 }, owner: { type: 'choice', choice: 'bot-b', confidence: 0.8 } } })
  }
  const questions = {
    clear: { type: 'noul', instructions: 'Clear owner?', criteria: { true: 'one role', false: 'ambiguous' } },
    owner: { type: 'choice', instructions: 'Who owns it?', criteria: { 'bot-a': 'A', 'bot-b': 'B' } },
  }
  const routingTs = new ConversationRouting({ read: async () => unifiedConfig({ priority: 'typesafe' }), fetcher })
  const ts = await routingTs.decide({}, { state: { message: 'hi' }, questions })
  assert.deepEqual(ts.answers, { clear: { noul: 0.9 }, owner: { choice: 'bot-a' } })
  assert.equal(seen[0].url, TYPESAFE_ENDPOINT)
  assert.equal(seen[0].headers.authorization, 'Bearer ts-key')
  assert.equal(seen[0].body.model, 'jev-latest')
  assert.deepEqual(seen[0].body.state, { message: 'hi' })
  assert.ok(seen[0].body.questions.clear.criteria)

  const routingGm = new ConversationRouting({ read: async () => unifiedConfig({ priority: 'gemini' }), fetcher })
  const gm = await routingGm.decide({}, { state: { message: 'hi' }, questions })
  assert.deepEqual(gm.answers, { clear: { noul: 0.85 }, owner: { choice: 'bot-b' } })
  assert.equal(seen[1].url, GEMINI_ENDPOINT)
  assert.equal(seen[1].headers['x-goog-api-key'], 'gm-key')
  assert.equal(seen[1].body.model, 'gemini-decision-2')
  assert.equal(Object.hasOwn(seen[1].body, 'state'), false)
  assert.equal(seen[1].body.input, JSON.stringify({ message: 'hi' }))
  assert.equal(Object.hasOwn(seen[1].body.questions.clear, 'criteria'), false)
  assert.deepEqual(seen[1].body.questions.owner.criteria, { 'bot-a': 'A', 'bot-b': 'B' })
  assert.doesNotMatch(JSON.stringify(routingGm.readRoutingRuntime()), /ts-key|gm-key/u)
})

test('402 quota cooldown falls back, self-exits after timer expiry, and resets immediately on routing.changed', async () => {
  let now = 1_000_000
  const calls = []
  let tsStatus = 402
  const fetcher = async url => {
    calls.push(String(url))
    if (String(url) === TYPESAFE_ENDPOINT) {
      return tsStatus === 200 ? jsonResponse(200, { answers: { ok: { noul: 0.9 } } }) : jsonResponse(tsStatus, { error: { status: 'QUOTA_EXCEEDED' } })
    }
    return jsonResponse(200, { answers: { ok: { type: 'noul', noul: 0.8 } } })
  }
  let epoch = 1
  const routing = new ConversationRouting({ read: async () => unifiedConfig({ epoch }), fetcher, now: () => now })
  const q = { ok: { type: 'noul', instructions: 'ok?' } }
  const first = await routing.decide({}, { state: {}, questions: q })
  assert.equal(first.provider, 'gemini')
  assert.equal(first.fallback, true)
  assert.equal(routing.readRoutingRuntime().state, 'fallback')
  assert.equal(routing.readRoutingRuntime().fallbackReason, 'quota')
  assert.deepEqual(calls, [TYPESAFE_ENDPOINT, GEMINI_ENDPOINT])

  // During 30m cooldown, TypeSafe is skipped.
  calls.length = 0
  tsStatus = 200
  await routing.decide({}, { state: {}, questions: q })
  assert.deepEqual(calls, [GEMINI_ENDPOINT])

  // Self-exit after 30m elapses.
  calls.length = 0
  now += 30 * 60_000
  const recovered = await routing.decide({}, { state: {}, questions: q })
  assert.equal(recovered.provider, 'typesafe')
  assert.equal(routing.readRoutingRuntime().state, 'normal')
  assert.deepEqual(calls, [TYPESAFE_ENDPOINT])

  // Immediate reset via routing.changed { resetCooldown: true }.
  tsStatus = 429
  await routing.decide({}, { state: {}, questions: q })
  assert.equal(routing.readRoutingRuntime().fallbackReason, 'rate_limit')
  tsStatus = 200
  epoch = 2
  routing.changed({ enabled: true, epoch, resetCooldown: true })
  assert.equal(routing.readRoutingRuntime().state, 'normal')
  const afterReset = await routing.decide({}, { state: {}, questions: q })
  assert.equal(afterReset.provider, 'typesafe')
})

test('Gemini 400 API_KEY_INVALID maps to auth (5m cooldown); other 4xx maps to request_invalid without cooldown', async () => {
  let now = 2_000_000
  const calls = []
  let gmReply = () => jsonResponse(400, { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } })
  const fetcher = async url => {
    calls.push(String(url))
    if (String(url) === GEMINI_ENDPOINT) return gmReply()
    return jsonResponse(200, { answers: { ok: { noul: 0.7 } } })
  }
  const q = { ok: { type: 'noul', instructions: 'ok?' } }
  let epoch = 1
  const routing = new ConversationRouting({ read: async () => unifiedConfig({ priority: 'gemini', epoch }), fetcher, now: () => now })

  await routing.decide({}, { state: {}, questions: q })
  assert.equal(routing.readRoutingRuntime().fallbackReason, 'auth')
  assert.equal(routing.readRoutingRuntime().lastErrorCode, 'API_KEY_INVALID')
  calls.length = 0
  await routing.decide({}, { state: {}, questions: q })
  assert.deepEqual(calls, [TYPESAFE_ENDPOINT]) // cooling down for 5m

  // Reset and test non-auth 400 -> request_invalid, NO cooldown.
  epoch = 2
  routing.changed({ enabled: true, epoch, resetCooldown: true })
  gmReply = () => jsonResponse(400, { error: { status: 'INVALID_ARGUMENT' } })
  calls.length = 0
  await routing.decide({}, { state: {}, questions: q })
  assert.equal(routing.readRoutingRuntime().fallbackReason, 'request_invalid')
  assert.equal(routing.readRoutingRuntime().lastErrorCode, 'INVALID_ARGUMENT')
  assert.equal(routing.readRoutingRuntime().cooldownUntil, null)

  calls.length = 0
  await routing.decide({}, { state: {}, questions: q })
  assert.deepEqual(calls, [GEMINI_ENDPOINT, TYPESAFE_ENDPOINT]) // still tried Gemini because no cooldown
})

const noulQuestion = { state: {}, questions: { q: { type: 'noul', instructions: 'x' } } }
const noulOk = { ok: true, json: async () => ({ answers: { q: { noul: 0.5 } } }) }

test('connectionCheck: omitted means on, false is off without touching the status, non-boolean is invalid', async () => {
  let features = { roomRouting: true, cloneOffload: true }
  const routing = new ConversationRouting({ read: async () => unifiedConfig({ features }), fetcher: async () => noulOk })
  const ask = () => routing.decide(null, { ...noulQuestion, feature: 'connectionCheck' })
  assert.deepEqual((await ask()).answers, { q: { noul: 0.5 } })
  const status = routing.readRoutingRuntime()
  features = { ...features, connectionCheck: false }
  assert.equal((await ask()).unavailable, true)
  assert.deepEqual(routing.readRoutingRuntime(), status)
  features = { ...features, connectionCheck: 'yes' }
  await assert.rejects(ask(), { code: 'CONVERSATION_ROUTING_INPUT_INVALID' })
  const legacy = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'k' }), fetcher: async () => noulOk })
  assert.equal((await legacy.decide(null, { ...noulQuestion, feature: 'connectionCheck' })).provider, 'typesafe')
})

test('cooldown is shared across features and a late success does not end it', async () => {
  let answerSlow
  let calls = 0
  const routing = new ConversationRouting({ read: async () => ({ enabled: true, epoch: 1, apiKey: 'k' }), fetcher: () => {
    calls += 1
    if (calls === 1) return new Promise(resolve => { answerSlow = resolve })
    return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) }
  } })
  const slow = routing.decide(null, { ...noulQuestion, feature: 'roomRouting' })
  await new Promise(resolve => setImmediate(resolve))
  await routing.decide(null, { ...noulQuestion, feature: 'connectionCheck' })
  answerSlow(noulOk)
  await slow
  assert.equal((await routing.decide(null, { ...noulQuestion, feature: 'roomRouting' })).unavailable, true)
  assert.equal(calls, 2)
})
