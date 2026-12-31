import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { AitermClient } from '../src/aiterm-client.mjs'
import { AitermGenerationClient } from '../src/aiterm-generation-client.mjs'
import { authTool } from './helpers/auth-capability.mjs'
import { HarnessAuth } from '../src/harness-auth.mjs'
import { HarnessCli } from '../src/harness-cli.mjs'
import { Onboarding } from '../src/onboarding.mjs'
import { createUsageParentEffects } from '../src/usage-parent-effects.mjs'
import { CLI_HARNESSES } from '../src/usage-cli-effects.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { createUsageFacade } from '../src/usage/facade.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { usageProjectionRecordValid } from '../src/usage/projection.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'

const harness = 'antigravity'
const owner = { kind: 'owner', botId: null }
const params = { harness }
const context = (method, kind = 'root', mode = null) => ({ generation: 'g', rootId: '1', kind, method, mode, actor: owner, continuation: false })
const absent = { installed: false, version: null, source: null }

async function http(api, method, path, body) {
  const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(request, { method, headers: {} })
  const response = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  await api(request, response, new URL(path, 'http://fixture.local'))
  return response
}

test('Antigravity account notice is available through the existing auth projection', () => {
  const auth = new HarnessAuth({ bots: new Map(), cli: { view: id => id === harness ? { state: 'installed' } : null } })
  for (const antigravityRelogin of [false, true]) {
    const value = auth.list({ antigravityRelogin })
    const row = value.harnesses.find(option => option.id === harness)
    assert.equal(usageProjectionRecordValid({ type: 'auth', revision: 0, value }), true)
    assert.equal(row.reloginSupported, antigravityRelogin)
    assert.equal(row.startWarning, 'BellTeamは公式Antigravity CLI（agy acp）にACPクライアントとして接続します。個人向けのGoogle OAuthで認証する場合は、普段使うGoogleアカウントと分け、Antigravity専用のGoogleアカウントを使うことをおすすめします。')
  }
})

test('Antigravity Settings supports first sign-in and offers account switching only on compatible deployments', async () => {
  let fact = absent, official = 'blocked', version = '0.70.127', legacyUsage = false, reloginSession = 0
  const prompt_digest = 'a'.repeat(64)
  const confirmation = session_id => ({
    schema: 'aiterm.auth-ui.v1', stage: 'select', title: 'Switch account', message: 'Sign out and sign in again?',
    binding: { session_id, launch_id: 'native-launch', metadata_identity: 'auth-file', native_id: 'native-session',
      pane_id: 'auth-pane', server_pid: 1, server_started: '1', pane_pid: 2, pane_started: '2' },
    url: null, user_code: null, input: 'choice', prompt_digest, choices: [{ id: 'option-1', label: 'Switch' }],
  })
  const probes = [], native = []
  const bots = Object.assign(new Map(), { refresh: async () => {} })
  const services = { bots, transport: { client: { async connect() {},
    sdk: { getServerVersion: () => ({ name: 'aiterm', version }) },
    async prepareAuthConnection() { return this.sdk },
    async call(name, request, options) {
    if (request.relogin) assert.deepEqual(options, { expectedAuthConnection: this.sdk })
    native.push([name, request])
    const { action, relogin, session_id } = request
    const switching = action === 'start' && relogin === true
    const firstLogin = action === 'start' && official === 'blocked'
    const session = switching ? `switch-${++reloginSession}` : firstLogin ? 'session' : session_id ?? null
    if (action === 'respond') official = 'waiting'
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', harness: request.harness,
      status: switching || action === 'cancel' ? 'blocked' : firstLogin ? 'waiting' : official,
      session_id: action === 'cancel' ? null : session,
      url: firstLogin ? 'https://fixture.local/sign-in' : null,
      user_code: null, input_required: switching, message: null,
      ...(switching ? { auth_ui: confirmation(session) } : {}) } }
  } } } }
  const effects = createUsageParentEffects({ getServices: () => services, getFeatures: () => ({}), cli: {
    async probe(id) { probes.push(id); return id === harness ? fact : absent },
    async install(id) { assert.equal(id, harness); fact = { installed: true, version: '2.3.4', source: 'user' }; return { version: fact.version } },
  } })
  const cli = new HarnessCli({ probe: id => effects('cli.probe', { harness: id }), install: id => effects('cli.install', { harness: id }) })
  let method, rootParams
  const auth = new HarnessAuth({ bots, cli, client: { call: (_name, request) => {
    assert.equal(usageEffectValid('auth.call', request, context(method), rootParams), true)
    return effects('auth.call', request, context(method))
  } } })
  const agent = {
    prepareAntigravity: () => cli.view(harness) ? null : cli.recheck(harness),
    list: () => auth.list(), install: id => cli.install(id),
  }
  await cli.probeAll()
  assert.deepEqual(probes, ['claude', 'codex', 'grok', 'cursor'])
  const legacy = createUsageApi({ harnessAuth: auth })
  assert.equal((await http(legacy, 'GET', '/api/harness-auth')).body.harnesses.length, 4)
  await assert.rejects(http(legacy, 'GET', '/api/harness-auth/antigravity'), { code: 'CLI_INSTALL_UNSUPPORTED' })
  const facade = createUsageFacade({ projection: { auth: agent.list }, request: async (name, options, captured) => {
    assert.equal(captured.method, name)
    if (legacyUsage && options.antigravityRelogin) throw Object.assign(new Error(), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
    validateUsageRequest(name, options, owner)
    method = name
    rootParams = options
    const { harness: id, input, ...selected } = options
    switch (method) {
      case 'harnessCli.recheck': return cli.recheck(id)
      case 'harnessCli.install': return agent.install(id)
      case 'auth.list': return auth.list(selected)
      case 'auth.status': return auth.status(id)
      case 'auth.start': return auth.start(id, selected)
      case 'auth.input': return auth.input(id, input)
      case 'auth.cancel': return auth.cancel(id)
      default: assert.fail(method)
    }
  } })
  const api = createUsageApi({ harnessAuth: CLI_HARNESSES.includes(harness) ? facade.harnessAuth : agent,
    bots, transport: services.transport, onboarding: new Onboarding({ root: '/unused', bots, cli }), captureUsageContext: (_request, method) => ({ method }) })
  const list = (await http(api, 'GET', '/api/harness-auth')).body.harnesses
  assert.equal(list.find(row => row.id === harness).id, harness)
  assert.equal(list.find(row => row.id === harness).reloginSupported, false)
  assert.equal(list.find(row => row.id === harness).install.state, 'not_installed')
  assert.equal(list.find(row => row.id === harness).install.label, '最新版を入れる')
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
  version = '0.70.128'
  legacyUsage = true
  assert.equal((await http(api, 'GET', '/api/harness-auth')).body.harnesses.find(row => row.id === harness).reloginSupported, false)
  assert.equal((await http(api, 'POST', '/api/harness-auth/antigravity/start')).body.auth.status, 'authenticated')
  assert.equal(native.at(-1)[1].relogin, undefined)

  legacyUsage = false
  assert.equal((await http(api, 'GET', '/api/harness-auth')).body.harnesses.find(row => row.id === harness).reloginSupported, true)
  const firstSwitch = (await http(api, 'POST', '/api/harness-auth/antigravity/start')).body.auth
  assert.equal(firstSwitch.session_id, 'switch-1')
  assert.deepEqual(firstSwitch.auth_ui, confirmation('switch-1'))
  assert.deepEqual(native.at(-1), ['agent_auth', { harness: 'antigravity-cli', action: 'start', relogin: true }])
  assert.equal((await http(api, 'POST', '/api/harness-auth/antigravity/cancel')).body.auth, null)
  assert.deepEqual(native.at(-1)[1], { harness: 'antigravity-cli', action: 'cancel', session_id: 'switch-1' })
  assert.equal((await http(api, 'GET', '/api/harness-auth/antigravity')).body.auth.status, 'authenticated')

  const secondSwitch = (await http(api, 'POST', '/api/harness-auth/antigravity/start')).body.auth
  assert.equal(secondSwitch.session_id, 'switch-2')
  const binding = secondSwitch.auth_ui.binding, response = { kind: 'choice', id: 'option-1' }
  assert.equal((await http(api, 'POST', '/api/harness-auth/antigravity/input', { binding, prompt_digest, response })).body.auth.status, 'waiting')
  assert.deepEqual(native.at(-1)[1], { harness: 'antigravity-cli', action: 'respond', session_id: 'switch-2',
    expected_binding: binding, expected_prompt_digest: prompt_digest, response })
  official = 'authenticated'
  const completed = (await http(api, 'GET', '/api/harness-auth/antigravity')).body.auth
  assert.equal(completed.status, 'authenticated')
  assert.equal(completed.session_id, null)
  assert.deepEqual(native.at(-1)[1], { harness: 'antigravity-cli', action: 'cancel', session_id: 'switch-2' })

  official = 'blocked'
  assert.equal((await http(api, 'POST', '/api/harness-auth/antigravity/start')).body.auth.session_id, 'session')
  assert.deepEqual(native.at(-1)[1], { harness: 'antigravity-cli', action: 'start' })
  version = '0.70.127'
  const callsBeforeDowngrade = native.length
  await assert.rejects(effects('auth.call', { harness: 'antigravity-cli', action: 'start', relogin: true }, context('auth.start')),
    { code: 'HARNESS_AUTH_RELOGIN_UNSUPPORTED' })
  assert.equal(native.length, callsBeforeDowngrade)

  // The setup card follows the host agy facts: offered while agy is probed on this host.
  assert.equal((await http(api, 'GET', '/api/setup')).body.harnesses.some(row => row.id === harness), true)
  // Onboarding is HarnessAuth's second caller: the parent accepts Antigravity from onboarding roots (usage's channel validator decides per root).
  const callsBeforeOnboarding = native.length
  await effects('auth.call', { harness: 'antigravity-cli', action: 'status' }, context('onboarding.status')).catch(error => assert.equal(error.code, 'BOT_NOT_FOUND'))
  assert.ok(native.length <= callsBeforeOnboarding + 1)
})

test('Antigravity is a setup choice; relogin and the control-time probe stay Settings-only', () => {
  assert.doesNotThrow(() => validateUsageRequest('harnessCli.install', params, owner))
  assert.doesNotThrow(() => validateUsageRequest('onboarding.select', params, owner))
  assert.equal(usageEffectValid('cli.probe', params, context('initialize', 'control', 'services')), false)
  assert.equal(usageEffectValid('cli.install', params, context('onboarding.install')), true)
  // Setup roots start, poll and type into the same login as Settings, but never ask for a relogin.
  for (const root of ['onboarding.select', 'onboarding.status', 'onboarding.input']) {
    assert.equal(usageEffectValid('auth.call', { harness: 'antigravity-cli', action: 'status' }, context(root), root === 'onboarding.status' ? {} : { harness: 'antigravity' }), root === 'onboarding.status', root)
  }
  assert.equal(usageEffectValid('auth.call', { harness: 'antigravity-cli', action: 'start' }, context('onboarding.select'), { harness: 'antigravity' }), true)
  assert.equal(usageEffectValid('auth.call', { harness: 'antigravity-cli', action: 'start', relogin: true }, context('onboarding.select'), { harness: 'antigravity' }), false)
  assert.equal(usageEffectValid('auth.call', { harness: 'antigravity-cli', action: 'input', session_id: 's', key: 'Enter' }, context('onboarding.input'), {}), true)
  assert.equal(usageEffectValid('cli.probe', params, context('harnessCli.recheck'), params), true)
  const auth = { harness: 'antigravity-cli', action: 'start' }
  assert.equal(usageEffectValid('auth.call', auth, context('auth.start'), params), true)
  const enabled = { ...params, antigravityRelogin: true }
  const relogin = { ...auth, relogin: true }
  assert.equal(usageEffectValid('auth.call', relogin, context('auth.start'), enabled), true)
  assert.equal(usageEffectValid('auth.call', { ...auth, action: 'status' }, context('auth.start'), enabled), true)
  assert.equal(usageEffectValid('auth.call', relogin, context('auth.start'), params), false)
  assert.equal(usageEffectValid('auth.call', relogin, context('onboarding.select'), enabled), false)
  assert.equal(usageEffectValid('auth.call', { ...relogin, action: 'cancel' }, context('auth.start'), enabled), false)
  assert.throws(() => validateUsageRequest('auth.start', enabled, { kind: 'bot', botId: 'seat' }), { code: 'USAGE_ACTOR_FORBIDDEN' })
  assert.throws(() => validateUsageRequest('auth.start', { ...enabled, harness: 'cursor' }, owner), { code: 'USAGE_INPUT_INVALID' })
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
  // The list read also asks usage for the gemini-web row (pull); a legacy child refuses it and the list stays as is.
  assert.deepEqual(received, [...(CLI_HARNESSES.includes(harness) ? [['harnessCli.recheck', params, 'harnessCli.recheck']] : []),
    ...(CLI_HARNESSES.includes('opencode') ? [['harnessCli.recheck', { harness: 'opencode' }, 'harnessCli.recheck']] : []),
    ['auth.geminiWebRow', {}, 'auth.geminiWebRow']])
  await assert.rejects(http(api, 'GET', '/api/harness-auth/antigravity/install'), { code: 'CLI_INSTALL_UNSUPPORTED' })
})

test('an Antigravity relogin uses the checked Aiterm connection and sends nothing after replacement', async () => {
  const client = new AitermClient({ command: 'must-not-spawn', env: {} })
  const expected = { harness: 'antigravity-cli', action: 'start', relogin: true }
  const receipt = { schema: 'aiterm.agent-auth-result.v1', status: 'waiting', session_id: 'fresh-session' }
  const connection = (version, pid) => {
    const transport = { pid }, requests = []
    const sdk = { transport, getServerVersion: () => ({ name: 'aiterm', version }),
      request: async () => ({ tools: [authTool()] }),
      async callTool(request) { requests.push(request); return { content: [], structuredContent: receipt } } }
    return { sdk, transport, requests }
  }
  const supported = connection('0.70.128', 111)
  const replacement = connection('0.70.127', 222)
  const attach = ({ sdk, transport }) => { client.client = sdk; client.transport = transport }
  let connects = 0
  client.connect = async () => { connects++ }
  client.authOptions = () => ({})
  attach(supported)
  const generation = new AitermGenerationClient({ client, runtimeCapture: null })
  const bots = Object.assign(new Map(), { refresh: async () => {} })
  const effect = createUsageParentEffects({ getServices: () => ({ bots, transport: { client: generation } }) })
  const start = () => effect('auth.call', expected, context('auth.start'))

  assert.deepEqual(await start(), { structuredContent: receipt })
  assert.deepEqual(supported.requests, [{ name: 'agent_auth', arguments: expected }])

  const call = client.call.bind(client)
  client.call = (...args) => { attach(replacement); return call(...args) }
  const connectsBeforeReplacement = connects
  await assert.rejects(start(), { code: 'HARNESS_AUTH_RELOGIN_CONNECTION_CHANGED', status: 409 })
  assert.equal(connects, connectsBeforeReplacement + 1)
  assert.equal(supported.requests.length, 1)
  assert.deepEqual(replacement.requests, [])
  assert.equal(generation.references()[0].references, 0)
})

test('the list read appends the gemini-web row only when usage returns one', async () => {
  const list = new HarnessAuth({ bots: new Map(), client: {} }).list()
  const row = { id: 'gemini-web', name: 'Gemini Web', members: 0, startWarning: null, reloginSupported: false, login: { state: 'ready', notice: null } }
  for (const answer of [row, null]) {
    const facade = createUsageFacade({ projection: { auth: () => list }, request: async method => {
      if (method === 'auth.geminiWebRow') return answer
      throw Object.assign(new Error(), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
    } })
    const api = createUsageApi({ harnessAuth: facade.harnessAuth, captureUsageContext: (_request, method) => ({ method }) })
    const body = (await http(api, 'GET', '/api/harness-auth')).body
    assert.deepEqual(body, answer ? { harnesses: [...list.harnesses, row] } : list)
  }
})
