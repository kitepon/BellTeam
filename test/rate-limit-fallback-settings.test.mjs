import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { deserialize, serialize } from 'node:v8'
import { RateLimitFallbackSettings, rateLimitFallbackRecordValid } from '../src/feature-settings.mjs'
import { respondHttpError } from '../src/http-errors.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { createUsageAuthority } from '../src/usage/authority.mjs'
import { createUsageChannelDispatcher } from '../src/usage/channel-dispatcher.mjs'
import { createUsageChildChannel, createUsageParentChannel } from '../src/usage/channel.mjs'
import { createUsageFacade } from '../src/usage/facade.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { message } from '../src/usage/messages.mjs'
import { usageResultValid } from '../src/usage/process-results.mjs'

const owner = { kind: 'owner', botId: null }
const system = { kind: 'system', botId: null }
const bot = { kind: 'bot', botId: 'fixture' }
const path = '/api/settings/rateLimitFallback'
const home = { harness: 'claude', model: 'sonnet' }
const target = { harness: 'antigravity', model: 'gemini-4-neon' }
const series = (first = home) => ({ steps: [first, target, { harness: 'codex', model: 'gpt-6' }] })
const initial = { expectedRevision: null, patterns: [series()] }
const empty = { revision: null, patterns: [] }

async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rate-limit-fallback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('fallback storage serializes saves, restores the exact order and does not reset corrupt data', async t => {
  const root = await temporaryRoot(t)
  const service = new RateLimitFallbackSettings({ root })
  await service.initialize()
  assert.deepEqual(service.configuration(), empty)
  await assert.rejects(readFile(service.path), { code: 'ENOENT' })
  const saved = await service.update(initial)
  assert.deepEqual(saved.patterns, initial.patterns)
  assert.deepEqual(await service.update({ ...initial, expectedRevision: saved.revision }), saved)

  const cleared = { expectedRevision: saved.revision, patterns: [] }
  const [first, second] = await Promise.allSettled([service.update(cleared), service.update(cleared)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.reason.code, 'RATE_LIMIT_FALLBACK_REVISION_CONFLICT')
  const restored = new RateLimitFallbackSettings({ root })
  await restored.initialize()
  assert.deepEqual(restored.configuration(), first.value)
  assert.notEqual(first.value.revision, saved.revision)

  await writeFile(service.path, '{broken')
  const corrupt = new RateLimitFallbackSettings({ root })
  await corrupt.initialize()
  assert.throws(() => corrupt.configuration(), { code: 'RATE_LIMIT_FALLBACK_STATE_INVALID' })
  await assert.rejects(corrupt.update(initial), { code: 'RATE_LIMIT_FALLBACK_STATE_INVALID' })
  assert.equal(await readFile(service.path, 'utf8'), '{broken')
})

async function request(api, method, input, contentType = 'application/json') {
  const req = Object.assign(Readable.from(input === undefined ? [] : [Buffer.from(JSON.stringify(input))]),
    { method, headers: { 'content-type': contentType } })
  const res = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  try { await api(req, res, new URL(path, 'http://fixture.local')) }
  catch (error) { await respondHttpError(req, res, error) }
  return res
}

test('opencode saves at the home and at every target position', async t => {
  const root = await temporaryRoot(t)
  const service = new RateLimitFallbackSettings({ root })
  await service.initialize()
  const trial = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }, credit = { harness: 'opencode', model: 'google/gemini-4-neon' }
  const saved = await service.update({ expectedRevision: null, patterns: [{ steps: [trial, home, credit] }, { steps: [target, credit] }] })
  assert.equal(rateLimitFallbackRecordValid(saved), true)
  const restored = new RateLimitFallbackSettings({ root })
  await restored.initialize()
  assert.deepEqual(restored.configuration(), saved)
})

test('public HTTP and Execution share one settings record over Usage IPC', async t => {
  const root = await temporaryRoot(t)
  const parentEndpoint = new EventEmitter(), childEndpoint = new EventEmitter()
  for (const [from, to] of [[parentEndpoint, childEndpoint], [childEndpoint, parentEndpoint]]) {
    from.connected = true
    from.send = (value, callback) => {
      const frame = deserialize(serialize(value))
      queueMicrotask(() => { if (to.connected) to.emit('message', frame); callback?.() })
    }
    from.disconnect = () => {
      if (!from.connected) return
      from.connected = to.connected = false
      from.emit('disconnect')
      to.emit('disconnect')
    }
  }
  const generation = 'fallback', admission = new MembersAdmission(generation), authority = createUsageAuthority()
  const parent = createUsageParentChannel(parentEndpoint, { generation, admission, authorizeActor: authority.authorizeActor,
    onEffect: async method => method === 'members.read' ? [] : { installed: false, version: null, source: null } })
  let child
  const dispatcher = createUsageChannelDispatcher({ root, effect: (...args) => child.effect(...args), projection: (...args) => child.projection(...args) })
  child = createUsageChildChannel({ endpoint: childEndpoint, versionId: null, ...dispatcher })
  t.after(() => { parent.reaped(); child.close() })
  await parent.control('initialize', { generation, mode: 'settings', restore: false, bootstrap: { environment: {}, seatRuntime: false, subscription: {} } })
  await parent.ready
  await parent.control('initialize', { generation, mode: 'subscriptions' })
  await parent.control('initialize', { generation, mode: 'services' })

  const { settings } = createUsageFacade({ request: (method, params, actor) => admission.withLease(async lease => {
    const token = authority.capture(method, actor)
    try { return await parent.request(method, params, { usageLease: lease, capturedAuthorization: token }) }
    finally { authority.release(token) }
  }) })
  const api = createUsageApi({ settings, captureUsageContext: () => owner })
  assert.deepEqual((await request(api, 'GET')).body, { rateLimitFallback: empty })
  const result = await request(api, 'PATCH', initial)
  assert.equal(result.status, 200)
  const { rateLimitFallback: saved } = result.body
  assert.deepEqual(await settings.rateLimitFallback({ usageContext: system }), saved)
  assert.deepEqual((await request(api, 'GET')).body, result.body)
  assert.equal((await request(api, 'PATCH', initial)).body.error, 'RATE_LIMIT_FALLBACK_REVISION_CONFLICT')
  assert.equal((await request(api, 'PATCH', initial, 'text/plain')).status, 400)
  await assert.rejects(settings.updateRateLimitFallback(initial, { usageContext: bot }), { code: 'USAGE_ACTOR_FORBIDDEN' })
  const internal = createUsageApi({ settings, internal: true, captureUsageContext: () => assert.fail('internal HTTP') })
  assert.equal((await request(internal, 'PATCH', initial)).status, 403)

  const exact = effort => ({ ...home, reasoningEffort: effort })
  const patch = patterns => request(api, 'PATCH', { expectedRevision: saved.revision, patterns })
  for (const patterns of [
    [series(), series(exact('high'))],
    [series(exact('high')), series()],
    [series(exact('high')), series(exact('high'))],
  ]) {
    const result = await patch(patterns)
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'RATE_LIMIT_FALLBACK_DUPLICATE_HOME')
  }
  for (const patterns of [
    [{ steps: [] }],
    [{ steps: Array(6).fill(home) }],
    Array(11).fill(series()),
    [series({ ...home, harness: 'claude-code' })],
    [series({ ...home, reasoningEffort: null })],
    [series({ ...home, model: ' sonnet' })],
    [series({ ...home, route: 'private' })],
  ]) assert.equal((await patch(patterns)).body.error, 'RATE_LIMIT_FALLBACK_INPUT_INVALID')
  assert.deepEqual(await settings.rateLimitFallback({ usageContext: system }), saved)

  const maximum = Array.from({ length: 10 }, (_, index) => ({
    steps: [index < 2 ? exact(index === 0 ? 'high' : 'low') : { ...home, model: 'series-' + index }, target, home, home, target],
  }))
  const updated = await patch(maximum)
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.body.rateLimitFallback.patterns, maximum)
  await parent.control('quiesce')
  await parent.control('exit')
})

test('a new body reports an older Usage child as unsupported', async () => {
  const { settings } = createUsageFacade({ request: async () => {
    throw Object.assign(new Error(), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
  } })
  const api = createUsageApi({ settings, captureUsageContext: () => owner })
  assert.equal((await request(api, 'GET')).status, 503)
  assert.equal((await request(api, 'PATCH', initial)).body.error, 'RATE_LIMIT_FALLBACK_UNAVAILABLE')
})

test('gemini-web is a home only, saved by the developer distribution only', async () => {
  const saved = []
  const settings = { rateLimitFallback: async () => empty, updateRateLimitFallback: async input => (saved.push(input), { revision: null, patterns: input.patterns }) }
  const patch = (developerAccessAllowed, patterns) => request(createUsageApi({ settings, captureUsageContext: () => owner, developerAccessAllowed }),
    'PATCH', { expectedRevision: null, patterns })
  const gemini = { harness: 'gemini-web', model: 'carbon' }
  assert.equal((await patch(true, [series(gemini)])).status, 200)
  assert.equal((await patch(false, [series(gemini)])).body.error, 'RATE_LIMIT_FALLBACK_INPUT_INVALID')
  assert.equal((await patch(true, [{ steps: [home, gemini] }])).body.error, 'RATE_LIMIT_FALLBACK_INPUT_INVALID')
  assert.equal((await patch(false, [series()])).status, 200)
  assert.equal(saved.length, 2)
  assert.equal(rateLimitFallbackRecordValid({ revision: '00000000-0000-4000-8000-000000000000', patterns: [series(gemini)] }), true)
})

test('old Antigravity names are read and saved as family and effort; a file with both spellings loads', async t => {
  const root = await temporaryRoot(t)
  const service = new RateLimitFallbackSettings({ root })
  await service.initialize()
  const old = { harness: 'antigravity', model: 'gemini-4-neon-high' }
  const family = { harness: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }
  const saved = await service.update({ expectedRevision: null, patterns: [series(old)] })
  assert.deepEqual(saved.patterns[0].steps[0], family)
  assert.equal(usageResultValid('settings.updateRateLimitFallback', saved, { expectedRevision: null, patterns: [series(old)] }), true)
  await assert.rejects(service.update({ expectedRevision: saved.revision, patterns: [series(old), series(family)] }), { code: 'RATE_LIMIT_FALLBACK_DUPLICATE_HOME' })
  await writeFile(service.path, JSON.stringify({ schema: 'bellteam.rate-limit-fallback.v1', revision: saved.revision, patterns: [series(old), { steps: [family] }] }))
  const restored = new RateLimitFallbackSettings({ root })
  await restored.initialize()
  assert.deepEqual(restored.configuration().patterns, saved.patterns)
})

test('settings errors carried over the Usage IPC answer with a sentence in the caller language, never the code', async t => {
  const root = await temporaryRoot(t)
  const parentEndpoint = new EventEmitter(), childEndpoint = new EventEmitter()
  for (const [from, to] of [[parentEndpoint, childEndpoint], [childEndpoint, parentEndpoint]]) {
    from.connected = true
    from.send = (value, callback) => { const frame = deserialize(serialize(value)); queueMicrotask(() => { if (to.connected) to.emit('message', frame); callback?.() }) }
    from.disconnect = () => {}
  }
  const generation = 'errors', admission = new MembersAdmission(generation), authority = createUsageAuthority()
  const parent = createUsageParentChannel(parentEndpoint, { generation, admission, authorizeActor: authority.authorizeActor,
    onEffect: async method => method === 'members.read' ? [] : { installed: false, version: null, source: null } })
  let child
  const dispatcher = createUsageChannelDispatcher({ root, effect: (...args) => child.effect(...args), projection: (...args) => child.projection(...args) })
  child = createUsageChildChannel({ endpoint: childEndpoint, versionId: null, ...dispatcher })
  t.after(() => { parent.reaped(); child.close() })
  await parent.control('initialize', { generation, mode: 'settings', restore: false, bootstrap: { environment: {}, seatRuntime: false, subscription: {} } })
  await parent.ready
  await parent.control('initialize', { generation, mode: 'subscriptions' })
  await parent.control('initialize', { generation, mode: 'services' })
  const { settings } = createUsageFacade({ request: (method, params, actor) => admission.withLease(async lease => {
    const token = authority.capture(method, actor)
    try { return await parent.request(method, params, { usageLease: lease, capturedAuthorization: token }) }
    finally { authority.release(token) }
  }) })
  const api = createUsageApi({ settings, captureUsageContext: () => owner })
  const patch = async (id, body, language) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'PATCH', headers: { 'content-type': 'application/json', ...(language ? { 'accept-language': language } : {}) } })
    const res = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
    try { await api(req, res, new URL('/api/settings/' + id, 'http://fixture.local')) } catch (error) { await respondHttpError(req, res, error) }
    return res.body
  }
  for (const [id, body, code, key] of [
    ['openCodeCredit', { enabled: true }, 'FEATURE_UNCONFIGURED', 'feature.unconfigured'],
    ['openCodeCredit', { values: { apiKey: 'a b' } }, 'FEATURE_VALUE_INVALID', 'feature.valuesFormat'],
    ['openCodeCredit', { bogus: 1 }, 'FEATURE_INPUT_INVALID', 'feature.changeFormat'],
  ]) for (const language of [undefined, 'ja', 'en', 'fr'])
    assert.deepEqual(await patch(id, body, language), { error: code, message: message(key, {}, language) }, code + ' ' + language)
  await parent.control('quiesce')
  await parent.control('exit')
})
