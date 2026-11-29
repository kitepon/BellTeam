import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HarnessAuth } from '../src/harness-auth.mjs'
import { HarnessCli } from '../src/harness-cli.mjs'
import { Onboarding } from '../src/onboarding.mjs'
import { createUsageParentEffects } from '../src/usage-parent-effects.mjs'
import { CLI_HARNESSES } from '../src/usage-cli-effects.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { createUsageFacade } from '../src/usage/facade.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'

const harness = 'antigravity'
const owner = { kind: 'owner', botId: null }
const params = { harness }
const context = (method, kind = 'root', mode = null) => ({ generation: 'g', rootId: '1', kind, method, mode, actor: owner, continuation: false })
const absent = { installed: false, version: null, source: null }

async function http(api, method, path) {
  const request = Readable.from([])
  Object.assign(request, { method, headers: {} })
  const response = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  await api(request, response, new URL(path, 'http://fixture.local'))
  return response
}

test('Settings probes, installs and officially signs in to Antigravity without offering forced relogin', async () => {
  let fact = absent, official = 'blocked'
  const probes = [], native = []
  const bots = Object.assign(new Map(), { refresh: async () => {} })
  const services = { bots, transport: { client: { async call(name, request) {
    native.push([name, request])
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', harness: request.harness,
      status: request.action === 'start' && official === 'blocked' ? 'waiting' : official,
      session_id: request.action === 'start' && official === 'blocked' ? 'session' : null,
      url: request.action === 'start' && official === 'blocked' ? 'https://fixture.local/sign-in' : null,
      user_code: null, input_required: false, message: null } }
  } } } }
  const effects = createUsageParentEffects({ getServices: () => services, getFeatures: () => ({}), cli: {
    async probe(id) { probes.push(id); return id === harness ? fact : absent },
    async install(id) { assert.equal(id, harness); fact = { installed: true, version: '2.3.4', source: 'user' }; return { version: fact.version } },
  } })
  const cli = new HarnessCli({ probe: id => effects('cli.probe', { harness: id }), install: id => effects('cli.install', { harness: id }) })
  let method
  const auth = new HarnessAuth({ bots, cli, client: { call: (_name, request) => effects('auth.call', request, context(method)) } })
  const agent = {
    prepareAntigravity: () => cli.view(harness) ? null : cli.recheck(harness),
    list: () => auth.list(), install: id => cli.install(id),
    status: id => { method = 'auth.status'; return auth.status(id) },
    start: id => { method = 'auth.start'; return auth.start(id) },
  }
  await cli.probeAll()
  assert.deepEqual(probes, ['claude', 'codex', 'grok', 'cursor'])
  const legacy = createUsageApi({ harnessAuth: auth })
  assert.equal((await http(legacy, 'GET', '/api/harness-auth')).body.harnesses.length, 4)
  await assert.rejects(http(legacy, 'GET', '/api/harness-auth/antigravity'), { code: 'CLI_INSTALL_UNSUPPORTED' })
  const facade = createUsageFacade({ projection: { auth: agent.list }, request: (method, { harness: id }, captured) => {
    assert.equal(captured.method, method)
    switch (method) {
      case 'harnessCli.recheck': return cli.recheck(id)
      case 'harnessCli.install': return agent.install(id)
      case 'auth.status': return agent.status(id)
      case 'auth.start': return agent.start(id)
      default: assert.fail(method)
    }
  } })
  const api = createUsageApi({ harnessAuth: CLI_HARNESSES.includes(harness) ? facade.harnessAuth : agent,
    onboarding: new Onboarding({ root: '/unused', bots, cli }), captureUsageContext: (_request, method) => ({ method }) })
  const list = (await http(api, 'GET', '/api/harness-auth')).body.harnesses
  assert.equal(list.at(-1).id, harness)
  assert.equal(list.at(-1).reloginSupported, false)
  assert.equal(list.at(-1).install.state, 'not_installed')
  assert.equal(list.at(-1).install.label, '最新版を入れる')
  await assert.rejects(http(api, 'GET', '/api/harness-auth/antigravity'), { code: 'HARNESS_NOT_INSTALLED' })
  const pressed = await http(api, 'POST', '/api/harness-auth/antigravity/install')
  assert.equal(pressed.status, 200)
  assert.equal((await http(api, 'GET', '/api/harness-auth/antigravity/install')).body.install.version, '2.3.4')
  assert.equal((await http(api, 'GET', '/api/harness-auth/antigravity')).body.auth.status, 'blocked')
  const started = await http(api, 'POST', '/api/harness-auth/antigravity/start')
  assert.equal(started.body.auth.session_id, 'session')
  assert.deepEqual(native.at(-1), ['agent_auth', { harness: 'antigravity-cli', action: 'start' }])
  official = 'authenticated'
  assert.equal((await http(api, 'GET', '/api/harness-auth/antigravity')).body.auth.status, 'authenticated')
  assert.equal((await http(api, 'POST', '/api/harness-auth/antigravity/start')).body.auth.status, 'authenticated')
  assert.deepEqual(native.at(-1), ['agent_auth', { harness: 'antigravity-cli', action: 'start' }])
  assert.equal((await http(api, 'GET', '/api/setup')).body.harnesses.some(row => row.id === harness), false)
  const retired = await effects('auth.call', { harness: 'antigravity-cli', action: 'status' }, context('onboarding.status'))
  assert.equal(retired.structuredContent.status, 'failed')
  assert.equal(native.at(-1)[1].action, 'start')
})

test('Antigravity effects are limited to the Settings operation and retain the legacy first-run contract', () => {
  assert.doesNotThrow(() => validateUsageRequest('harnessCli.install', params, owner))
  assert.throws(() => validateUsageRequest('onboarding.select', params, owner), { code: 'USAGE_INPUT_INVALID' })
  assert.equal(usageEffectValid('cli.probe', params, context('initialize', 'control', 'services')), false)
  assert.equal(usageEffectValid('cli.install', params, context('onboarding.install')), false)
  assert.equal(usageEffectValid('cli.probe', params, context('harnessCli.recheck'), params), true)
  const auth = { harness: 'antigravity-cli', action: 'start' }
  assert.equal(usageEffectValid('auth.call', auth, context('auth.start'), params), true)
  assert.equal(usageEffectValid('auth.call', { ...auth, relogin: true }, context('auth.start'), params), false)
  assert.equal(usageEffectValid('auth.call', auth, context('auth.start'), { harness: 'cursor' }), false)
})

test('a supporting body can query Antigravity without breaking the list on a legacy Usage child', async () => {
  const list = new HarnessAuth({ bots: new Map(), client: {} }).list()
  const received = []
  const facade = createUsageFacade({ projection: { auth: () => list }, request: async (method, params, captured) => {
    received.push([method, params, captured.method])
    throw Object.assign(new Error(), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
  } })
  const api = createUsageApi({ harnessAuth: facade.harnessAuth, captureUsageContext: (_request, method) => ({ method }) })
  assert.deepEqual((await http(api, 'GET', '/api/harness-auth')).body, list)
  assert.deepEqual(received, CLI_HARNESSES.includes(harness)
    ? [['harnessCli.recheck', params, 'harnessCli.recheck']] : [])
  await assert.rejects(http(api, 'GET', '/api/harness-auth/antigravity/install'), { code: 'CLI_INSTALL_UNSUPPORTED' })
})
