import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { FeatureSettings, ROUTING_SETTINGS_SCHEMA } from '../src/feature-settings.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'
import { usageResultValid } from '../src/usage/process-results.mjs'

async function tempSettings(t, environment = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-routing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const settings = new FeatureSettings({ root, environment })
  await settings.initialize()
  return { root, settings }
}

function invokeApi(api, method, pathname, { body, headers = {} } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(raw ? [Buffer.from(raw)] : [])
  req.method = method
  req.url = pathname
  req.headers = { 'content-type': 'application/json', ...headers }
  req.socket = { encrypted: false }
  let status = 0
  let out = ''
  const res = {
    writeHead(code) { status = code },
    end(chunk = '') { out += String(chunk) },
  }
  return api(req, res, new URL(`http://localhost${pathname}`)).then(handled => ({
    handled,
    status,
    json: out ? JSON.parse(out) : null,
    raw: out,
  }))
}

test('migrates legacy routing state and memoizes initial revision (C6)', async t => {
  const { settings } = await tempSettings(t, { TYPESAFE_API_KEY: 'ts-legacy-key' })
  const first = settings.routingPublic()
  const second = settings.routingPublic()
  assert.equal(first.schema, ROUTING_SETTINGS_SCHEMA)
  assert.ok(first.revision)
  assert.equal(first.revision, second.revision)
  assert.deepEqual(first.providers, { typesafe: { configured: true }, gemini: { configured: false } })
  assert.equal(first.priority, 'typesafe')
  assert.deepEqual(first.features, { roomRouting: true, cloneOffload: false, connectionCheck: true })
  const summary = settings.list().find(item => item.id === 'routing')
  assert.equal(summary.title, '振り分け専用 AI')
  assert.equal(summary.enabled, true)
  assert.equal(summary.fields.length, 1)
  assert.equal(summary.fields[0].key, 'apiKey')
  assert.equal(summary.fields[0].required, false)
  assert.equal(summary.fields[0].value, '')
})

test('stores dual keys separately (0600), clamps disk rollback enabled, and leaks zero secrets', async t => {
  const { root, settings } = await tempSettings(t)
  const initial = settings.routingPublic()
  const updated = await settings.updateRouting({
    revision: initial.revision,
    geminiApiKey: '  gm-paid-key-123  ',
    priority: 'gemini',
    features: { roomRouting: true, cloneOffload: true },
  })
  assert.equal(updated.routing.providers.gemini.configured, true)
  assert.equal(updated.routing.providers.typesafe.configured, false)
  assert.equal(updated.routing.priority, 'gemini')
  assert.equal(updated.setting.enabled, true)
  assert.equal(updated.setting.status, 'enabled')
  assert.ok(!JSON.stringify(updated).includes('gm-paid-key-123'))
  const geminiFile = join(root, 'shared/tools/bellteam-settings/routing-gemini-key.json')
  const configFile = join(root, 'shared/tools/bellteam-settings/routing-config.json')
  const settingsFile = join(root, 'shared/tools/bellteam-settings/settings.json')
  assert.equal((await stat(geminiFile)).mode & 0o777, 0o600)
  assert.equal((await stat(configFile)).mode & 0o777, 0o600)
  // On disk, settings.json keeps {enabled: false, apiKey: ''} so an older server never throws FEATURE_SETTINGS_UNCONFIGURED.
  const diskSettings = JSON.parse(await readFile(settingsFile, 'utf8'))
  assert.deepEqual(diskSettings.routing, { enabled: false, apiKey: '' })
  // Runtime config carries the secret only for system consumers.
  const runtimeCfg = settings.routingRuntimeConfig()
  assert.equal(runtimeCfg.providers.gemini.apiKey, 'gm-paid-key-123')
  assert.equal(runtimeCfg.providers.typesafe.apiKey, null)
  assert.equal(usageResultValid('settings.routingRuntimeConfig', runtimeCfg), true)
  assert.equal(usageResultValid('settings.routing', updated.routing), true)
  assert.equal(usageResultValid('settings.updateRouting', updated), true)
})

test('HTTP /api/settings/routing enforces route precedence, Owner-only, validation, conflict, and legacy compat', async t => {
  const { settings } = await tempSettings(t)
  const events = []
  const ownerApi = createUsageApi({
    settings,
    internal: false,
    notify: event => events.push(event),
    readRoutingRuntime: () => ({ state: 'fallback', activeProvider: 'gemini', fallbackFrom: 'typesafe', fallbackReason: 'rate_limit', cooldownUntil: '2027-01-02T07:00:00.000Z' }),
  })
  const seatApi = createUsageApi({ settings, internal: true, notify: () => {} })

  assert.equal((await invokeApi(seatApi, 'GET', '/api/settings/routing')).status, 403)
  assert.equal((await invokeApi(seatApi, 'PATCH', '/api/settings/routing', { body: { enabled: false } })).status, 403)

  const get1 = await invokeApi(ownerApi, 'GET', '/api/settings/routing')
  assert.equal(get1.status, 200)
  assert.equal(get1.json.routing.runtime.fallbackReason, 'rate_limit')
  assert.ok(get1.json.routing.runtime.message)

  // Symmetric key validation rejects whitespace/non-ASCII for both keys.
  const badGemini = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, geminiApiKey: 'bad key', priority: 'gemini', features: { roomRouting: true, cloneOffload: false } },
  })
  assert.equal(badGemini.status, 400)
  assert.equal(badGemini.json.error, 'ROUTING_INPUT_INVALID')
  const badTs = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, typesafeApiKey: '日本語', priority: 'typesafe', features: { roomRouting: true, cloneOffload: false } },
  })
  assert.equal(badTs.status, 400)
  assert.equal(badTs.json.error, 'ROUTING_INPUT_INVALID')

  // Mixed legacy + structured rejected.
  const mixed = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, enabled: true, priority: 'typesafe', features: { roomRouting: true, cloneOffload: false } },
  })
  assert.equal(mixed.status, 400)
  assert.equal(mixed.json.error, 'ROUTING_INPUT_INVALID')

  // Enabling with zero keys returns 400 ROUTING_KEY_REQUIRED.
  const noKey = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, priority: 'typesafe', features: { roomRouting: true, cloneOffload: false } },
  })
  assert.equal(noKey.status, 400)
  assert.equal(noKey.json.error, 'ROUTING_KEY_REQUIRED')

  // Structured save succeeds on first PATCH with initial memoized revision.
  const ok = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, geminiApiKey: 'gm-1', priority: 'gemini', features: { roomRouting: false, cloneOffload: true } },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.routing.features.cloneOffload, true)
  assert.ok(!ok.raw.includes('gm-1'))
  assert.ok(events.some(event => event.type === 'settings' && event.featureId === 'routing'))

  // Stale revision returns 409 with current routing payload.
  const stale = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { revision: get1.json.routing.revision, priority: 'typesafe', features: { roomRouting: false, cloneOffload: true } },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.error, 'ROUTING_REVISION_CONFLICT')
  assert.equal(stale.json.routing.revision, ok.json.routing.revision)

  // Legacy 1.0.27 PATCH updates TypeSafe key and roomRouting while preserving Gemini key, priority, and cloneOffload.
  const legacy = await invokeApi(ownerApi, 'PATCH', '/api/settings/routing', {
    body: { enabled: true, values: { apiKey: 'ts-1' } },
  })
  assert.equal(legacy.status, 200)
  assert.equal(legacy.json.routing.providers.typesafe.configured, true)
  assert.equal(legacy.json.routing.providers.gemini.configured, true)
  assert.equal(legacy.json.routing.priority, 'gemini')
  assert.equal(legacy.json.routing.features.roomRouting, true)
  assert.equal(legacy.json.routing.features.cloneOffload, true)
})

test('IPC schema and channel-protocol authorize C1 methods cleanly', () => {
  assert.doesNotThrow(() => validateUsageRequest('settings.routing', {}, { kind: 'owner', botId: null }))
  assert.doesNotThrow(() => validateUsageRequest('settings.routing', {}, { kind: 'system', botId: null }))
  assert.throws(() => validateUsageRequest('settings.routing', {}, { kind: 'bot', botId: 'b1' }))
  assert.doesNotThrow(() => validateUsageRequest('settings.routingRuntimeConfig', {}, { kind: 'system', botId: null }))
  assert.throws(() => validateUsageRequest('settings.routingRuntimeConfig', {}, { kind: 'owner', botId: null }))
  const ctx = { generation: 'g1', rootId: '1', kind: 'root', method: 'settings.updateRouting', mode: null, actor: { kind: 'owner', botId: null }, continuation: false }
  assert.equal(usageEffectValid('settings.changed', { id: 'routing', configuration: {}, epoch: 1 }, ctx, {}), true)
  assert.equal(usageEffectValid('settings.changed', { id: 'cloudflare', configuration: {}, epoch: 1 }, ctx, {}), false)
})

test('connectionCheck follows the visible switches unless given, and stays out of the older disk shapes', async t => {
  const { root, settings } = await tempSettings(t)
  const dir = join(root, 'shared/tools/bellteam-settings')
  const disk = async name => JSON.parse(await readFile(join(dir, name), 'utf8'))
  const save = async (input, features) => (await settings.updateRouting({
    revision: settings.routingPublic().revision, priority: 'typesafe', ...input, features,
  })).routing.features.connectionCheck
  const off = { roomRouting: false, cloneOffload: false }
  const room = { roomRouting: true, cloneOffload: false }

  assert.equal(settings.routingPublic().features.connectionCheck, false)
  assert.equal(await save({ typesafeApiKey: 'ts-key' }, room), true, 'first key with room routing')
  assert.equal(await save({}, { ...room, connectionCheck: false }), false)
  assert.equal(await save({}, room), false, 'omitted keeps the saved value')
  assert.equal(await save({}, { ...off, connectionCheck: true }), true, 'works on its own')
  assert.equal(settings.routingState().enabled, true)
  assert.equal(settings.configuration('routing').enabled, true)
  assert.equal((await disk('settings.json')).routing.enabled, false)
  const saved = await disk('routing-config.json')
  assert.deepEqual(saved.features, off)
  assert.equal(saved.connectionCheck, true)

  const reloaded = new FeatureSettings({ root, environment: {} })
  await reloaded.initialize()
  assert.equal(reloaded.routingState().enabled, true)
  assert.equal(reloaded.routingRuntimeConfig().providers.typesafe.apiKey, 'ts-key')

  assert.equal(await save({}, off), false, 'omitted with both visible switches off')
  await settings.updateRouting({ enabled: true })
  assert.equal(settings.routingPublic().features.connectionCheck, true, 'old on/off restores it')
  await settings.updateRouting({ enabled: false })
  assert.equal(settings.routingPublic().features.connectionCheck, false)
  assert.equal(await save({ typesafeApiKey: '' }, { ...off, connectionCheck: true }), true, 'the last key can still be removed')

  const { connectionCheck, ...older } = await disk('routing-config.json')
  for (const features of [off, room]) {
    await writeFile(join(dir, 'routing-config.json'), JSON.stringify({ ...older, features }))
    const upgraded = new FeatureSettings({ root, environment: {} })
    await upgraded.initialize()
    assert.equal(upgraded.routingPublic().features.connectionCheck, features.roomRouting)
    assert.equal(upgraded.routingPublic().error, null)
  }
})
