// opencode-seat.md: the credit never runs while the switch is off, and a busy seat takes nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCodeFuel, openCodeFailureRow, openCodeUnknownRow, openCodeLaunchRow, openCodeModelName, openCodePort, joinPrivateEnv, openCodeQuotaFailure } from '../src/opencode-fuel.mjs'
import { HarnessAccounts } from '../src/harness-accounts.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { LiveModelCatalog } from '../src/model-catalog.mjs'
import { AitermClient } from '../src/aiterm-client.mjs'

const off = { creditEnabled: async () => false, key: async () => assert.fail('the key is asked only while on') }
const keyed = revision => ({ creditEnabled: async () => true, key: async () => ({ ok: true, key: 'k', revision }) })
const on = keyed('r1')

test('fuel: trial takes no key; credit needs the switch and gets the key only at resolve', async () => {
  assert.equal((await openCodeFuel('google-ai-plan/m', off)).privateEnv, null)
  for (const port of [off, null, { creditEnabled: async () => { throw new Error('x') } }])
    await assert.rejects(openCodeFuel('google/m', port), { code: 'OPENCODE_API_KEY_OFF', effect: 'not_started' })
  await assert.rejects(openCodeFuel('opencode/big-pickle', on), { code: 'OPENCODE_PROVIDER_REFUSED' })
  const credit = await openCodeFuel('google/m', on)
  assert.deepEqual(await credit.privateEnv.resolve(), { GEMINI_API_KEY: 'k' })
  const missing = await openCodeFuel('google/m', { ...on, key: async () => ({ ok: false }) })
  await assert.rejects(missing.privateEnv.resolve(), { code: 'OPENCODE_API_KEY_PROBLEM' })
})

test('rows carry their code; other errors have none', () => {
  assert.equal(openCodeFailureRow('google-ai-plan/m', 'allowance_used').code, 'OPENCODE_ALLOWANCE_USED')
  assert.equal(openCodeFailureRow('google/m', 'quota_used').code, 'OPENCODE_API_LIMIT_USED')
  assert.equal(openCodeFailureRow('google/m', null), null)
  assert.equal(openCodeLaunchRow('google-ai-plan/m', new Error('AGENT_MACHINE_UNAVAILABLE: reason=provider_unavailable session/new failed')).code, 'OPENCODE_NOT_SIGNED_IN')
  assert.equal(openCodeLaunchRow('google/m', new Error('AGENT_RESUME_FAILED: reason=sign_in_required x')).code, 'OPENCODE_API_KEY_PROBLEM')
  assert.equal(openCodeLaunchRow('google-ai-plan/m', new Error('AGENT_MACHINE_UNAVAILABLE: cwd missing; reason=sign_in_required')), null)
  assert.equal(openCodeModelName({ id: 'google/g', display_name: 'G' }), 'G（APIキー）')
  assert.equal(openCodeFailureRow('google-ai-plan/m', 'plan_not_eligible').code, 'OPENCODE_PLAN_NOT_ELIGIBLE')
})

test('an unknown failure says what to do in the Owner language, then the provider words', async () => {
  const refused = new Error('AITERM_TURN_ERROR: This model is no longer available to new users.')
  const port = userLanguage => openCodePort({ settings: () => null, userLanguage })
  const ja = await openCodeUnknownRow('google/m', refused, port(async () => 'ja'))
  assert.equal(ja.code, undefined)
  assert.match(ja.text, /^Geminiから答え.*ほかのモデル.*\nThis model is no longer available to new users\.$/u)
  assert.match((await openCodeUnknownRow('google-ai-plan/m', refused, port(async () => 'en'))).text, /^Gemini did not answer\. Another model may work/u)
  assert.match((await openCodeUnknownRow('google/m', refused, port(async () => { throw new Error('unread') }))).text, /^Gemini/u)
  assert.equal(await openCodeUnknownRow('google/m', new Error('AITERM_TURN_CLI_EXITED'), null), null)
})

test('a failed turn of unknown reason puts that row in the conversation', async () => {
  const transport = new AitermTransport({ openCode: openCodePort({ settings: () => null, userLanguage: async () => 'en' }), client: { call: async () => ({}) } })
  transport.runningBot = async () => ({ model: 'google/m' })
  transport.waitUntilDone = async () => { throw new Error('AITERM_TURN_ERROR: Google says no.') }
  const rows = []
  await assert.rejects(transport.waitForTurnCompletion({ bot: { id: 'bot-1', harness: 'opencode' }, controller: new AbortController() },
    { session: 'bot-1', receipt: { harness: 'opencode-machine' } }, words => rows.push(...words)), /AITERM_TURN_ERROR/u)
  assert.deepEqual(rows, [{ text: 'Gemini did not answer. Another model may work. Google replied:\nGoogle says no.', kind: 'error' }])
})

test('the port has a language key only when the parent passes one (an older engine refuses unknown keys)', () => {
  const settings = () => null
  assert.deepEqual(Object.keys(openCodePort({ settings })), ['creditEnabled', 'key'])
  assert.deepEqual(Object.keys(openCodePort({ settings, userLanguage: async () => 'en' })), ['language', 'creditEnabled', 'key'])
})

test('a message to a running OpenCode turn is typed with no fuel check and no close', async () => {
  for (const seen of [{ exists: true, harness_alive: true, state: 'busy' }, { exists: true, harness_alive: true, state: 'blocked' },
    { exists: true, harness_alive: true, state: 'unknown', reason: 'machine_starting' }]) {
    const { transport, bot, closes } = creditSeat(off, seen)
    await transport.openCodeBeforeSend(bot, 'bot-1', { check: () => {} })
    assert.deepEqual(closes, [])
  }
  const dead = creditSeat(off, { exists: true, harness_alive: false, state: 'busy' })
  await assert.rejects(dead.transport.openCodeBeforeSend(dead.bot, 'bot-1', { check: () => {} }), { code: 'OPENCODE_API_KEY_OFF' })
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
  await assert.rejects(transport.openCodeBeforeSend(bot, 'bot-1', { check: () => {} }), { code: 'OPENCODE_API_KEY_OFF' })
  assert.deepEqual(calls, [['pty_close', true]])
})

test('model list: credit models and the key only while the switch is on', async () => {
  const seen = []
  const client = () => ({ seatProject: '/srv/x', close: async () => {}, call: async (_name, args, options) => {
    seen.push([args.allowed_providers, Boolean(options.privateEnv)])
    return { structuredContent: { schema: 'aiterm.agent-models.v1', harness: 'opencode-machine', efforts: [],
      models: args.allowed_providers.map(provider => ({ id: `${provider}/g`, efforts: [] })) } }
  } })
  const list = openCode => new LiveModelCatalog({ client, openCode, cwd: '/srv/x', log: () => {} }).forHarness('opencode')
  assert.deepEqual((await list(off)).models.map(model => model.fuel), ['trial'])
  assert.deepEqual((await list(on)).models.map(model => model.fuel), ['trial', 'credit'])
  assert.deepEqual(seen, [[['google-ai-plan'], false], [['google-ai-plan', 'google'], true]])
})

test('model list: a session that cannot open names the sign-in step; other errors stay', async () => {
  const fail = text => new LiveModelCatalog({ openCode: off, cwd: '/srv/x', log: () => {},
    client: () => ({ seatProject: '/srv/x', close: async () => {}, call: async () => { throw new Error(text) } }) }).forHarness('opencode')
  const refused = 'MODEL_CATALOG_UNAVAILABLE: Cannot get the model list of OpenCode: '
  await assert.rejects(fail(`${refused}reason=provider_unavailable Internal error`), { code: 'MODEL_CATALOG_UNAVAILABLE', message: /Gemini APIキーを登録してください/u })
  await assert.rejects(fail(`${refused}reason=sign_in_required Authentication required`), { message: /Gemini APIキーを登録してください/u })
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

// A credit seat of Bot "bot-1" launched with key revision r1, observed as `seen`.
function creditSeat(openCode, seen = { exists: true, state: 'idle' }) {
  const closes = [], record = { harness: 'opencode-machine', botId: 'bot-1', keyRevision: 'r1', settings: { model: 'google/m' } }
  const transport = new AitermTransport({ openCode, client: { call: async () => ({}) } })
  const bot = { id: 'bot-1', harness: 'opencode', model: 'google/m' }
  transport.resolveBot = () => bot
  transport.readRuntimeLaunches = async () => ({ 'bot-1': record })
  transport.session = () => 'bot-1'
  transport.memberOperation = (_bot, run) => run()
  transport.observeForDispatch = async () => seen
  transport.changeSession = async (_bot, name) => { closes.push(name) }
  return { transport, bot, record, closes }
}

test('key revision: the same key keeps the seat; another one closes it, also after a restart, once it is idle', async () => {
  const same = creditSeat(keyed('r1'))
  assert.equal(await same.transport.openCodeCreditStale(same.bot), false)
  await same.transport.openCodeBeforeSend(same.bot, 'bot-1', { check: () => {} })
  assert.deepEqual(same.closes, [])

  const busy = creditSeat(keyed('r2'), { exists: true, state: 'busy' })
  busy.transport.openCodeCreditChanged()
  await busy.transport.openCodeClosing
  assert.deepEqual(busy.closes, [])
  await assert.rejects(busy.transport.openCodeBeforeSend(busy.bot, 'bot-1', { check: () => {} }), { code: 'BOT_AWAITING_USER' })

  // A new process has only the launch record to go by.
  const restarted = creditSeat(keyed('r2'))
  assert.equal(await restarted.transport.openCodeCreditStale(restarted.bot), true)
  restarted.transport.openCodeCreditChanged()
  await restarted.transport.openCodeClosing
  assert.deepEqual(restarted.closes, ['pty_close'])
})

test('an unobserved seat is not counted as closed and takes nothing', async () => {
  const { transport, bot, closes } = creditSeat(keyed('r2'), null)
  assert.equal(await transport.openCodeClose(bot), false)
  await assert.rejects(transport.openCodeBeforeSend(bot, 'bot-1', { check: () => {} }), { code: 'BOT_AWAITING_USER' })
  assert.deepEqual(closes, [])
})

test('the parent port reads key and revision from the usage projection only while on', async () => {
  const port = configuration => openCodePort({ settings: () => ({ configuration: () => configuration }) })
  assert.deepEqual(await port({ enabled: true, apiKey: 'k', revision: 'r' }).key(), { ok: true, key: 'k', revision: 'r' })
  assert.deepEqual(await port({ enabled: false, apiKey: 'k', revision: 'r' }).key(), { ok: false })
  assert.deepEqual(await port({ enabled: true, apiKey: '', revision: '' }).key(), { ok: false })
  assert.equal((await openCodeFuel('google/m', on)).used.revision, undefined)
})

test('terminal launch: the key travels with the seat values and no server environment goes along', async t => {
  const credit = await openCodeFuel('google/m', on)
  const privateEnv = joinPrivateEnv({ names: ['BELLTEAM_MCP_TOKEN'], resolve: async () => ({ BELLTEAM_MCP_TOKEN: 't' }) }, credit.privateEnv)
  const original = AitermClient.prototype.call, launches = []
  t.after(() => { AitermClient.prototype.call = original })
  AitermClient.prototype.call = async function (name, args) { launches.push([name, args.env_vars, this.env ?? null]); return {} }
  const launch = (extra, env) => original.call(new AitermClient({ command: 'true' }), 'agent_launch',
    { harness: 'opencode-machine', terminal: {}, cwd: '/t', ...extra }, { env: { GEMINI_API_KEY: 'server', HOME: '/server' }, privateEnv: env })
  await launch({ model: 'google/m' }, privateEnv)
  await launch({ model: 'google-ai-plan/m' }, { names: ['BELLTEAM_MCP_TOKEN'], resolve: async () => ({ BELLTEAM_MCP_TOKEN: 't' }) })
  assert.deepEqual(launches.map(([, names]) => names), [['BELLTEAM_MCP_TOKEN', 'GEMINI_API_KEY'], ['BELLTEAM_MCP_TOKEN']])
  assert.equal(credit.used.revision, 'r1')
})

// opencode-seat.md "Rate-limit fallback": one quota pool per fuel, the running step decides, a credit step without a key is skipped.
const TRIAL = 'google-ai-plan/m', CREDIT = 'google/m'
const keyless = { creditEnabled: async () => false, key: async () => ({ ok: false }) }
const home = { id: 'bot-o', harness: 'opencode', model: TRIAL, project: '/tmp' }

async function registry(t) {
  const root = await mkdtemp(join(tmpdir(), 'opencode-fallback-'))
  const accounts = new HarnessAccounts({ home: root, statePath: join(root, 'state.json'), log: () => {} })
  t.after(async () => { accounts.close(); await rm(root, { recursive: true, force: true }) })
  return accounts
}

function transportWith(t, { accounts = null, openCode = on, record = null, launches = {} } = {}) {
  const transport = new AitermTransport({ accounts, openCode, client: { call: async () => ({}) }, rateLimitFallback: async () => record })
  transport.readRuntimeLaunches = async () => launches
  transport.ownerAccountDomain = async () => true
  t.after(() => transport.close())
  return transport
}

test('quota: one limit per fuel over every model of it, listed as all limited and reset by the Owner', async t => {
  const accounts = await registry(t)
  await accounts.recordLimit({ harness: 'opencode', slot: '1st', model: TRIAL, text: 'allowance_used' })
  assert.equal(accounts.limitFor('opencode', '1st', 'google-ai-plan/other').length, 1)
  assert.equal(accounts.limitFor('opencode', '1st', CREDIT).length, 0)
  const row = (await accounts.list()).harnesses.find(entry => entry.harness === 'opencode')
  assert.deepEqual(row.allLimited.map(entry => entry.scope), ['trial'])
  const { scope, limitId } = row.slots[0].limits[0]
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope, limitId }], 'opencode')).clearedScopes, ['trial'])
})

const receipt = { mode: 'agent_dispatch', harness: 'opencode-machine', session_id: 's', launch_id: 'a'.repeat(32) }
const failed = reason => ({ outcome: 'rate_limited', session_id: 's', launch_id: 'a'.repeat(32),
  failure: { category: 'rate_limited', reason, execution: 'unknown', terminal: true, future_effects: 'unknown', boundary: {} } })

test('only a used-up quota of the running provider is quota evidence', () => {
  assert.equal(openCodeQuotaFailure(receipt, failed('allowance_used'), TRIAL).quotaSource, 'allowance_used')
  assert.equal(openCodeQuotaFailure(receipt, failed('quota_used'), CREDIT).quotaSource, 'quota_used')
  for (const [reason, model] of [['rate_limit', TRIAL], ['plan_not_eligible', TRIAL], ['quota_used', TRIAL], ['allowance_used', CREDIT], ['quota_used', 'opus']])
    assert.equal(openCodeQuotaFailure(receipt, failed(reason), model), null)
  const steer = { ...receipt, mode: 'agent_steer' }
  assert.equal(openCodeQuotaFailure(steer, { ...failed('quota_used'), steer: { placement: 'next_turn' } }, CREDIT).quotaSource, 'quota_used')
  assert.equal(openCodeQuotaFailure(steer, { ...failed('quota_used'), steer: { placement: 'same_turn' } }, CREDIT), null)
  assert.equal(openCodeQuotaFailure(receipt, { ...failed('quota_used'), launch_id: 'b'.repeat(32) }, CREDIT), null)
})

test('a limited OpenCode home goes to its first usable step; a credit step without a key is skipped', async t => {
  const accounts = await registry(t)
  await accounts.recordLimit({ harness: 'opencode', slot: '1st', model: TRIAL, text: 'allowance_used' })
  const record = { patterns: [{ steps: [{ harness: 'opencode', model: TRIAL }, { harness: 'opencode', model: CREDIT }, { harness: 'codex', model: 'gpt' }] }] }
  assert.equal((await transportWith(t, { accounts, record }).accountFallback(home)).index, 1)
  assert.equal((await transportWith(t, { accounts, record, openCode: keyless }).accountFallback(home)).index, 2)
  const step = { harness: 'opencode', model: CREDIT }
  assert.equal((await transportWith(t, { openCode: keyless }).fallbackSkip(home, [step]))(step), true)
})

test('a fallback seat runs the step, also for the credit check of another member\'s harness', async t => {
  const session = 'bot-c-1st-fallback' + 'c'.repeat(32)
  const member = { id: 'bot-c', harness: 'claude', model: 'opus', session, project: '/tmp' }
  const plan = { home: { harness: 'claude', model: 'opus', reasoningEffort: null }, steps: [{ harness: 'claude', model: 'opus' }, { harness: 'opencode', model: CREDIT }], index: 1 }
  const launches = { [session]: { harness: 'opencode-machine', botId: 'bot-c', fallback: plan, fuelModel: CREDIT, keyRevision: 'r0', settings: { model: 'opus' } } }
  const transport = transportWith(t, { launches })
  transport.session = () => session
  assert.equal((await transport.runningBot(member)).model, CREDIT)
  assert.equal(await transport.openCodeCreditStale(member), true)
  launches[session].keyRevision = 'r1'
  assert.equal(await transport.openCodeCreditStale(member), false)
})
