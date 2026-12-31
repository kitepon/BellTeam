// opencode-seat.md: the credit never runs while the switch is off, and a busy seat takes nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openCodeFuel, openCodeFailureRow, openCodeLaunchRow, openCodeModelName } from '../src/opencode-fuel.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { LiveModelCatalog } from '../src/model-catalog.mjs'

const off = { creditEnabled: async () => false, key: async () => assert.fail('the key is asked only while on') }
const on = { creditEnabled: async () => true, key: async () => ({ ok: true, key: 'k' }) }

test('fuel: trial takes no key; credit needs the switch and gets the key only at resolve', async () => {
  assert.equal((await openCodeFuel('google-ai-plan/m', off)).privateEnv, null)
  for (const port of [off, null, { creditEnabled: async () => { throw new Error('x') } }])
    await assert.rejects(openCodeFuel('google/m', port), { code: 'OPENCODE_CREDIT_OFF', effect: 'not_started' })
  await assert.rejects(openCodeFuel('opencode/big-pickle', on), { code: 'OPENCODE_PROVIDER_REFUSED' })
  const credit = await openCodeFuel('google/m', on)
  assert.deepEqual(await credit.privateEnv.resolve(), { GEMINI_API_KEY: 'k' })
  const missing = await openCodeFuel('google/m', { ...on, key: async () => ({ ok: false }) })
  await assert.rejects(missing.privateEnv.resolve(), { code: 'OPENCODE_KEY_PROBLEM' })
})

test('rows carry their code; other errors have none', () => {
  assert.equal(openCodeFailureRow('google-ai-plan/m', 'allowance_used').code, 'OPENCODE_ALLOWANCE_USED')
  assert.equal(openCodeFailureRow('google/m', 'quota_used').code, 'OPENCODE_CREDIT_USED')
  assert.equal(openCodeFailureRow('google/m', null), null)
  assert.equal(openCodeLaunchRow('google-ai-plan/m', new Error('AGENT_MACHINE_UNAVAILABLE: reason=provider_unavailable session/new failed')).code, 'OPENCODE_NOT_SIGNED_IN')
  assert.equal(openCodeLaunchRow('google/m', new Error('AGENT_RESUME_FAILED: reason=sign_in_required x')).code, 'OPENCODE_KEY_PROBLEM')
  assert.equal(openCodeLaunchRow('google-ai-plan/m', new Error('AGENT_MACHINE_UNAVAILABLE: cwd missing; reason=sign_in_required')), null)
  assert.equal(openCodeModelName({ id: 'google/g', display_name: 'G' }), 'G（100ドル枠）')
})

test('a busy OpenCode seat keeps the words queued instead of being closed or relaunched', async () => {
  const transport = new AitermTransport({ client: { call: async () => { throw Object.assign(new Error('busy'), { code: 'BOT_SEND_BUSY', effect: 'not_started' }) } } })
  transport.readRuntimeLaunches = async () => ({ s: { harness: 'opencode-machine' } })
  await assert.rejects(transport.sendToSession('s', 'hi', []), { code: 'BOT_AWAITING_USER', effect: 'not_started' })
})

test('switch off: a credit seat is refused before the send and its idle process is closed', async () => {
  const calls = []
  const transport = new AitermTransport({ openCode: off, client: { call: async name => { calls.push(name); return {} } } })
  const bot = { id: 'bot-1', harness: 'opencode', model: 'google/m' }
  transport.readRuntimeLaunches = async () => ({ 'bot-1': { harness: 'opencode-machine', settings: { model: 'google/m' } } })
  transport.session = () => 'bot-1'
  transport.memberOperation = (_bot, run) => run()
  transport.observeForDispatch = async () => ({ exists: true, state: 'idle' })
  transport.changeSession = async (_bot, name, args) => { calls.push([name, args.hibernate]) }
  await assert.rejects(transport.openCodeBeforeSend(bot, 'bot-1', { check: () => {} }), { code: 'OPENCODE_CREDIT_OFF' })
  assert.deepEqual(calls, [['pty_close', true]])
})

test('model list: credit models and the key only while the switch is on', async () => {
  const seen = []
  const client = () => ({ seatProject: '/srv/x', close: async () => {}, call: async (_name, args, options) => {
    seen.push([args.allowed_providers, Boolean(options.privateEnv)])
    return { structuredContent: { schema: 'aiterm.agent-models.v1', harness: 'opencode-machine', efforts: [],
      models: args.allowed_providers.map(provider => ({ id: `${provider}/g`, efforts: [] })) } }
  } })
  const list = openCode => new LiveModelCatalog({ client, openCode, harnesses: ['opencode'], cwd: '/srv/x', log: () => {} }).forHarness('opencode')
  assert.deepEqual((await list(off)).models.map(model => model.fuel), ['trial'])
  assert.deepEqual((await list(on)).models.map(model => model.fuel), ['trial', 'credit'])
  assert.deepEqual(seen, [[['google-ai-plan'], false], [['google-ai-plan', 'google'], true]])
})

test('model list: a session that cannot open names the sign-in step; other errors stay', async () => {
  const fail = text => new LiveModelCatalog({ openCode: off, harnesses: ['opencode'], cwd: '/srv/x', log: () => {},
    client: () => ({ seatProject: '/srv/x', close: async () => {}, call: async () => { throw new Error(text) } }) }).forHarness('opencode')
  const refused = 'MODEL_CATALOG_UNAVAILABLE: Cannot get the model list of OpenCode: '
  await assert.rejects(fail(`${refused}reason=provider_unavailable Internal error`), { code: 'MODEL_CATALOG_UNAVAILABLE', message: /にまだログインしていません/u })
  await assert.rejects(fail(`${refused}reason=sign_in_required Authentication required`), { message: /Googleのログインが切れました/u })
  await assert.rejects(fail(`${refused}opencode acp stopped answering; reason=sign_in_required`), { message: /stopped answering/u })
})

test('a restart resume that cannot open its session carries the plain reason', async () => {
  const transport = new AitermTransport({ client: { launchOptions: async () => ({}), call: async () => {} } })
  const bot = { id: 'bot-1', harness: 'opencode', model: 'google-ai-plan/m', project: '/p' }
  transport.readRuntimeLaunches = async () => ({})
  transport.seatHarness = () => 'opencode-machine'
  transport.session = () => 'bot-1'
  transport.memberOperation = (_bot, run) => run({})
  transport.captureStopVersion = () => 0
  transport.requireStopVersion = () => {}
  transport.requireAccess = async () => {}
  transport.captureLaunchRuntime = async () => ({})
  transport.recordedRuntimeGeneration = async () => undefined
  transport.changeSession = async () => { throw Object.assign(new Error('AGENT_RESUME_FAILED: reason=sign_in_required'), { code: 'AGENT_RESUME_FAILED' }) }
  await assert.rejects(transport.resumePreviouslyActive(bot, { harness: 'opencode-machine', sessionId: 'bot-1' }),
    error => error.code === 'AGENT_RESUME_FAILED' && error.openCodeRow.code === 'OPENCODE_SIGN_IN_EXPIRED' && Boolean(error.publicMessage))
})
