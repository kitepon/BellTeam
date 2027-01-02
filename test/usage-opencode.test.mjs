import { message } from '../src/usage/messages.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { BotRegistry } from '../src/bot-registry.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { HarnessAuth, harnessAuthStateKeyValid } from '../src/harness-auth.mjs'
import { Onboarding, settingReady } from '../src/onboarding.mjs'
import { aitermAtLeast, setGuideModel } from '../src/usage-parent-effects.mjs'
import { BackgroundAgentSettings, backgroundHarnesses } from '../src/usage/background-agent-settings.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'
import { usageResultValid } from '../src/usage/process-results.mjs'
import { usageConfigurationValid, usageSettingValid } from '../src/usage/projection.mjs'

// docs/architecture/opencode-seat.md, usage's side: the setting and its key, the install and sign-in row, in every distribution.
const owner = { kind: 'owner', botId: null }

async function http(api, method, path, body) {
  const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(request, { method, headers: { 'content-type': 'application/json' } })
  const response = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
  await api(request, response, new URL(path, 'http://fixture.local'))
  return response
}

const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-opencode-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, stored: async name => JSON.parse(await readFile(join(root, 'shared/tools/bellteam-settings', name), 'utf8')) }
}

test('the key has its own file with a new revision at every save; settings.json holds the switch only while on', async t => {
  const { root, stored } = await dir(t)
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.deepEqual(settings.configuration('openCodeCredit'), { enabled: false, apiKey: '', revision: '' })
  await assert.rejects(settings.update('openCodeCredit', { enabled: true }), { code: 'FEATURE_UNCONFIGURED' })
  const save = input => settings.update('openCodeCredit', input, { allowSecretValues: true })
  for (const apiKey of ['has space', 'キー', 'x'.repeat(513)]) await assert.rejects(save({ values: { apiKey } }), { code: 'FEATURE_VALUE_INVALID' })
  const saved = await save({ enabled: true, values: { apiKey: ' AIzaFixtureKey\n' } })
  assert.equal(saved.status, 'enabled')
  assert.equal(saved.guide.steps.length, 4)
  assert.equal(JSON.stringify(saved).includes('AIzaFixtureKey'), false)
  assert.deepEqual((await stored('settings.json')).openCodeCredit, { enabled: true })
  const first = await stored('opencode-key.json')
  assert.equal(first.apiKey, 'AIzaFixtureKey')
  assert.equal((await stat(join(root, 'shared/tools/bellteam-settings/opencode-key.json'))).mode & 0o777, 0o600)
  await save({ values: { apiKey: 'AIzaFixtureKey' } })
  assert.notEqual((await stored('opencode-key.json')).revision, first.revision)
  // A failed settings.json write puts the old key file back.
  const before = await stored('opencode-key.json')
  const write = settings.save
  settings.save = async () => { throw new Error('DISK') }
  await assert.rejects(save({ values: { apiKey: 'AIzaOther' } }), /DISK/u)
  settings.save = write
  assert.deepEqual(await stored('opencode-key.json'), before)
  await save({ enabled: false })
  assert.equal(Object.hasOwn(await stored('settings.json'), 'openCodeCredit'), false)
  assert.equal(settings.configuration('openCodeCredit').apiKey, 'AIzaFixtureKey')
  await save({ enabled: true })
  await assert.rejects(save({ values: { apiKey: '' } }), { code: 'FEATURE_UNCONFIGURED' })
  await save({ enabled: false, values: { apiKey: '' } })
  await assert.rejects(stored('opencode-key.json'), { code: 'ENOENT' })
})

test('on without a key reads as off; an unreadable key file is no key plus the setting error', async t => {
  const { root } = await dir(t)
  const first = new FeatureSettings({ root, environment: {} })
  await first.initialize()
  await first.update('openCodeCredit', { enabled: true, values: { apiKey: 'AIzaFixtureKey' } }, { allowSecretValues: true })
  const path = join(root, 'shared/tools/bellteam-settings/opencode-key.json')
  for (const [text, error] of [[null, false], ['{', true]]) {
    if (text === null) await rm(path); else await writeFile(path, text)
    const reread = new FeatureSettings({ root, environment: {} })
    const row = (await reread.initialize()).find(item => item.id === 'openCodeCredit')
    assert.deepEqual([row.enabled, row.status, Boolean(row.error)], [false, 'unconfigured', error])
  }
})

test('every list the parent accepts: openCodeCredit without a field (older child) and with apiKey', async t => {
  const { root } = await dir(t)
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const row = settings.list().find(item => item.id === 'openCodeCredit')
  assert.equal(usageSettingValid(row), true)
  const { guide, ...older } = row
  assert.equal(usageSettingValid({ ...older, fields: [] }), true)
  assert.equal(usageConfigurationValid('openCodeCredit', { enabled: false }), true)
  assert.equal(usageConfigurationValid('openCodeCredit', settings.configuration('openCodeCredit')), true)
})

test('every distribution sees the setting and only the Owner changes it', async () => {
  const updates = []
  const settings = { list: () => [{ id: 'openCodeCredit' }], update: async id => { updates.push(id); return { id } } }
  const api = internal => createUsageApi({ settings, internal, developerAccessAllowed: false })
  assert.deepEqual((await http(api(false), 'GET', '/api/settings')).body.settings.map(item => item.id), ['openCodeCredit'])
  const patch = async internal => (await http(api(internal), 'PATCH', '/api/settings/openCodeCredit', { enabled: true })).status
  assert.equal(await patch(true), 403)
  assert.deepEqual(updates, [])
  assert.equal(await patch(false), 200)
})

test('the OpenCode row signs in through opencode-machine with the trial provider only, on this server only', async () => {
  const calls = []
  const client = { async call(name, args) {
    calls.push(args)
    const running = args.action === 'start'
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: running ? 'waiting' : 'blocked',
      session_id: running ? 'auth-1' : null, url: running ? 'https://accounts.google.com/o' : null, user_code: null, input_required: running, message: 'aiterm text' } }
  } }
  const bots = new Map([['bot-o', { id: 'bot-o', harness: 'opencode', project: '/p' }]])
  assert.equal(new HarnessAuth({ bots, client }).list().harnesses.some(row => row.id === 'opencode'), false)
  const cli = { view: id => id === 'opencode' ? { state: 'installed' } : null, absent: () => false }
  const auth = new HarnessAuth({ bots, client, cli })
  const row = auth.list().harnesses.find(item => item.id === 'opencode')
  assert.deepEqual([row.name, row.members], ['OpenCode', 1])
  const started = await auth.start('opencode')
  assert.equal(calls.at(-1).harness, 'opencode-machine')
  assert.deepEqual(calls.at(-1).allowed_providers, ['google-ai-plan'])
  assert.match(started.auth.message, /127\.0\.0\.1/u)

  validateUsageRequest('auth.start', { harness: 'opencode' }, owner)
  const context = { generation: 'g', rootId: '1', kind: 'root', method: 'auth.start', mode: null, actor: owner, continuation: false }
  const effect = { harness: 'opencode-machine', action: 'start', allowed_providers: ['google-ai-plan'] }
  assert.equal(usageEffectValid('auth.call', effect, context, { harness: 'opencode' }), true)
  assert.equal(usageEffectValid('auth.call', { ...effect, allowed_providers: ['google'] }, context, { harness: 'opencode' }), false)
  assert.equal(usageEffectValid('auth.call', { ...effect, harness: 'codex-cli' }, context, { harness: 'codex' }), false)

  assert.match(started.startTerms, /Google AI Ultra/u)
  assert.deepEqual([row.removable, Boolean(row.startTerms)], [false, true])
  await assert.rejects(auth.remove('opencode'), { code: 'HARNESS_AUTH_LOGOUT_UNSUPPORTED' })

  // A terminal signs in by itself, with the extra sentence in its terms.
  const remote = await auth.start('opencode', { terminalId: 't1' })
  assert.equal(calls.at(-1).terminalId, 't1')
  assert.match(remote.startTerms, /サーバー側の「AIの認証」でもログインが必要です。$/u)
  assert.equal(usageResultValid('auth.start', remote, { harness: 'opencode', terminalId: 't1' }), true)
  assert.equal(usageEffectValid('auth.call', { ...effect, terminalId: 't1' }, context, { harness: 'opencode', terminalId: 't1' }), true)
  assert.equal(harnessAuthStateKeyValid('opencode@t1'), true)

  const api = createUsageApi({ harnessAuth: auth, bots, developerAccessAllowed: false })
  assert.equal((await http(api, 'GET', '/api/harness-auth')).body.harnesses.find(item => item.id === 'opencode').members, 1)
  const terminal = (await http(api, 'GET', '/api/harness-auth?terminalId=t1')).body.harnesses.find(item => item.id === 'opencode')
  assert.deepEqual([terminal.members, terminal.removable], [1, false])
  assert.match(terminal.startTerms, /サーバー側/u)
  // No terms_shown, no start.
  const before = calls.length
  for (const path of ['/api/harness-auth/opencode/start', '/api/harness-auth/opencode/start?terminalId=t1']) for (const body of [undefined, { terms_shown: 'true' }])
    await assert.rejects(http(api, 'POST', path, body), { code: 'HARNESS_AUTH_TERMS_REQUIRED', status: 409 })
  assert.equal(calls.length, before)
  assert.equal((await http(api, 'POST', '/api/harness-auth/opencode/start', { terms_shown: true })).status, 200)
})

test('the OpenCode row is corrected on the Antigravity relogin list too', async () => {
  const bots = new Map([['bot-o', { id: 'bot-o', harness: 'opencode' }]])
  const list = () => ({ harnesses: [{ id: 'antigravity' }, { id: 'opencode', members: 0 }] })
  const harnessAuth = { list, listWithAntigravityRelogin: async () => list() }
  const transport = { client: { connect: async () => {}, sdk: { getServerVersion: () => ({ name: 'aiterm', version: '0.70.183' }) } } }
  const rows = (await http(createUsageApi({ harnessAuth, bots, transport }), 'GET', '/api/harness-auth')).body.harnesses
  assert.equal(rows.find(row => row.id === 'opencode').members, 1)
})

test('OpenCode is not offered for removal: Aiterm has no logout for it, and remove is refused before anything is sent', async () => {
  const calls = []
  const client = { async call(name, args) {
    calls.push(args.action)
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'authenticated', session_id: null, url: null, user_code: null, input_required: false, message: null } }
  } }
  const auth = new HarnessAuth({ bots: new Map(), client, cli: { view: () => ({ state: 'installed' }), absent: () => false } })
  assert.equal(auth.list().harnesses.find(item => item.id === 'opencode').removable, false)
  assert.equal((await auth.status('opencode')).removable, false)
  await assert.rejects(auth.remove('opencode'), { code: 'HARNESS_AUTH_LOGOUT_UNSUPPORTED', status: 409 })
  assert.deepEqual(calls, ['status'])
})

test('OpenCode: a refused address is told in auth.message and auth_ui.message; before that the instruction stays', async () => {
  let text = 'Open the sign-in address. If the browser then stops at an address it cannot open, paste that whole address here.'
  const binding = { session_id: 'auth-1', launch_id: null, metadata_identity: 'm', native_id: 'n', pane_id: 'p', server_pid: 1, server_started: 's', pane_pid: 2, pane_started: 's' }
  const client = { async call() {
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'blocked', session_id: 'auth-1', url: 'https://accounts.google.com/o', user_code: null, input_required: true, message: text,
      auth_ui: { schema: 'aiterm.auth-ui.v1', binding, stage: 'paste_code', title: 'OpenCode sign-in address', message: text, url: 'https://accounts.google.com/o', user_code: null, input: 'authorization_code', prompt_digest: 'a'.repeat(64), choices: [] } } }
  } }
  const auth = new HarnessAuth({ bots: new Map(), client, cli: { view: () => ({ state: 'installed' }), absent: () => false } })
  const first = await auth.start('opencode')
  assert.equal(first.auth.message, message('auth.openCode.signIn'))
  assert.equal(first.auth.auth_ui.message, text)
  text = 'OpenCode: This URL belongs to a different sign-in. ' + text
  const refused = await auth.status('opencode')
  assert.equal(refused.auth.message, message('auth.openCode.addressRefused'))
  assert.equal(refused.auth.auth_ui.message, message('auth.openCode.addressRefused'))
  assert.equal(refused.auth.auth_ui.stage, 'paste_code')
})

// docs/architecture/modules/usage/opencode-setup.md: first setup, background agent, sign-out.
const cli = { supported: true, view: id => ({ state: 'installed', id }), absent: () => false, notice: () => null }
const setupClient = (calls, state) => ({ async call(name, args) {
  calls.push(args)
  const signing = args.action === 'start'
  return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: signing ? 'waiting' : state.status, session_id: signing ? 'auth-1' : null,
    url: signing ? 'https://accounts.google.com/o' : null, user_code: null, input_required: signing, message: null } }
} })

async function setupFixture(t) {
  const { root } = await dir(t), calls = [], key = { enabled: false, apiKey: '' }, conversations = []
  await writeFile(join(root, 'bots.json'), JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath: join(root, 'bots.json'), botsRoot: join(root, 'bots') })
  await bots.initialize()
  const options = { root, bots, cli, get auth() { return new HarnessAuth({ bots, client: setupClient(calls, { status: 'blocked' }), cli }) },
    ready: settingReady(() => ({ configuration: () => key })), startConversation: async bot => conversations.push(bot) }
  const onboarding = new Onboarding(options)
  await onboarding.initialize()
  return { calls, key, conversations, options, onboarding }
}

test('selecting OpenCode starts no sign-in; the trial starts only by authStart', async t => {
  const f = await setupFixture(t)
  const selected = await f.onboarding.select('opencode')
  assert.deepEqual([selected.auth.status, selected.phase], ['blocked', 'authenticate'])
  assert.match(selected.startTerms, /Google AI Ultra/u)
  assert.match(selected.auth.message, /Gemini API/u)
  assert.equal(f.calls.some(call => call.action === 'start'), false)
  await assert.rejects(f.onboarding.start(), { code: 'SETUP_AUTH_REQUIRED' })
  assert.equal((await f.onboarding.authStart()).auth.session_id, 'auth-1')
  assert.deepEqual([f.calls.at(-1).harness, f.calls.at(-1).allowed_providers], ['opencode-machine', ['google-ai-plan']])
  // An older version reads harness:null; this one reads the added field back.
  const saved = JSON.parse(await readFile(f.onboarding.path, 'utf8'))
  assert.deepEqual([saved.harness, saved.addedHarness], [null, 'opencode'])
  const resumed = new Onboarding(f.options)
  await resumed.initialize()
  assert.equal(resumed.snapshot().harness, 'opencode')
})

test('a saved API key is enough for setup, and wins over a trial sign-in left running', async t => {
  const f = await setupFixture(t)
  await f.onboarding.select('opencode')
  await f.onboarding.authStart()
  Object.assign(f.key, { enabled: true, apiKey: 'AIzaFixture' })
  assert.equal((await f.onboarding.start()).phase, 'ready')
  assert.equal(f.calls.at(-1).action, 'cancel')
  assert.equal(f.conversations.length, 1)
})

test('the guide gets a model of the usable fuel', async () => {
  const models = { list: async () => ({ opencode: { models: [{ id: 'google-ai-plan/a', fuel: 'trial' }, { id: 'google/b', fuel: 'credit' }] } }) }
  const saved = [], bots = { update: async (id, change) => saved.push(change.model) }
  const guide = { id: 'bot-guide', harness: 'opencode', model: null }
  await setGuideModel({ bots, models, keyReady: () => true }, guide)
  await setGuideModel({ bots, models, keyReady: () => false }, guide)
  await setGuideModel({ bots, models, keyReady: () => false }, { ...guide, model: 'google-ai-plan/a' })
  assert.deepEqual(saved, ['google/b', 'google-ai-plan/a'])
  await assert.rejects(setGuideModel({ bots, models: { list: async () => ({ opencode: { error: {} } }) }, keyReady: () => true }, guide), { code: 'BACKGROUND_AGENT_MODELS_UNAVAILABLE' })
})

test('the setup trial sign-in is the Owner\'s, needs the terms, and passes the private channel', async () => {
  const started = [], api = createUsageApi({ onboarding: { authStart: async () => { started.push(1); return {} } }, notify: () => {} })
  const path = '/api/setup/auth/start'
  await assert.rejects(http(api, 'POST', path, {}), { code: 'HARNESS_AUTH_TERMS_REQUIRED', status: 409 })
  assert.equal((await http(createUsageApi({ onboarding: {}, internal: true }), 'POST', path, { terms_shown: true })).status, 403)
  assert.equal((await http(api, 'POST', path, { terms_shown: true })).status, 200)
  assert.equal(started.length, 1)
  const context = { generation: 'g', rootId: '1', kind: 'root', method: 'onboarding.authStart', mode: null, actor: owner, continuation: false }
  assert.equal(usageEffectValid('auth.call', { harness: 'opencode-machine', action: 'start', allowed_providers: ['google-ai-plan'] }, context, {}), true)
})

test('OpenCode is a background choice; a harness this version does not know reads as not chosen, with a flag', async t => {
  assert.equal(backgroundHarnesses.includes('opencode'), true)
  const { root } = await dir(t)
  const settings = new BackgroundAgentSettings({ root, models: async () => [{ id: 'google/b', efforts: [] }] })
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(settings.path, JSON.stringify({ schema: 'bellteam.background-agent-settings.v1', revision: '11111111-1111-4111-8111-111111111111', selection: { harness: 'later', model: 'm', reasoningEffort: '' } }))
  await settings.initialize()
  assert.deepEqual(settings.projection(), { backgroundAgent: { revision: null, selection: null }, backgroundAgentUnknown: true })
  await settings.update({ expectedRevision: null, harness: 'opencode', model: 'google/b', reasoningEffort: '' })
  assert.equal(settings.projection().backgroundAgentUnknown, undefined)
})

test('sign-out is offered from the Aiterm release the table names', async () => {
  const calls = [], auth = new HarnessAuth({ bots: new Map(), client: setupClient(calls, { status: 'blocked' }), cli, logoutSince: () => '0.70.300' })
  assert.equal(auth.removable('opencode'), true)
  await auth.remove('opencode')
  assert.deepEqual([calls.at(-1).action, calls.at(-1).allowed_providers], ['logout', ['google-ai-plan']])
  const aiterm = version => ({ connect: async () => {}, sdk: { getServerVersion: () => ({ name: 'aiterm', version }) } })
  for (const [version, able] of [['0.70.299', false], ['0.70.300', true], ['0.71.0', true], ['0.69.999', false]])
    assert.equal(await aitermAtLeast(aiterm(version), '0.70.300'), able, version)
})
