import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDirectReceiptAssembly, directFailureReport } from '../src/direct-receipt-assembly.mjs'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { createModuleExchangeMutex } from '../src/module-exchange-mutex.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'
import { Diagnostics } from '../src/diagnostics.mjs'
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { validateConversationResult } from '../src/conversation/results.mjs'
import { openCodeFuel } from '../src/opencode-fuel.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
async function settled(predicate) { for (let n = 0; n < 1000; n++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 1)) }; assert.fail('connection did not settle') }
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'direct-parent-'))
  const membersAdmission = new MembersAdmission(), exchangeMutex = createModuleExchangeMutex(), sends = [], errors = []
  const bots = new Map([['bot-peer', { id: 'bot-peer', name: 'Peer' }], ['bot-quincy', { id: 'bot-quincy', name: 'Quincy', session: 'quincy' }]])
  bots.refresh = async () => {}; bots.readRemovalStates = async () => ({ removals: [] }); bots.readMember = async () => {}
  const listeners = new Set(), aiControl = { paused: true, state: 'stopped',
    watch(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    admit() { this.assertEnabled(); return () => this.assertEnabled() },
    assertEnabled() { if (this.paused) throw Object.assign(Error('paused'), { code: 'AI_GLOBAL_PAUSED' }) },
    enable() { this.paused = false; this.state = 'enabled'; for (const fn of listeners) fn(this) },
  }
  const services = { bots, aiControl }
  const conversation = createConversationAssembly({ root, membersAdmission, exchangeMutex, getServices: () => services,
    createProcess: () => ({ start: async () => {}, close: async () => {}, request() { assert.fail('direct receive entered child') } }) })
  const transport = options.createTransport?.({ membersAdmission }) ?? new AitermTransport({ membersAdmission, conversationAdmission: conversation.admission,
    requireMember: async () => {}, assertWorkAllowed: () => aiControl.assertEnabled(), handoffContext: async () => '',
    waitProcess: async () => ({ outcome: 'done', turn_id: 'fresh-turn' }), client: { async call(name, args) {
      if (name === 'pty_send') { sends.push(args); if (options.nativeError) throw options.nativeError; if (options.nativeUnknown) throw Object.assign(Error('uncertain'), { code: 'BOT_SEND_OUTCOME_UNKNOWN' }); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } } }
      if (name === 'pty_list') return { content: [{ type: 'text', text: 'quincy' }] }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', turn_id: 'fresh-turn', text: 'Owner answer' } }
      if (name === 'pty_observe') return {}
      assert.fail('unexpected ' + name)
    }, async close() {} } })
  const legacy = new BellTeamMessenger({ bots, transport, logPath: join(root, 'logs/direct-messages.jsonl') })
  const direct = createDirectReceiptAssembly({ root, bots, transport, conversation, aiControl, exchangeMutex, environmentReady: options.environmentReady,
    assets: conversation.directAssets, legacy, onMessage: () => {}, onError: (error, context) => { errors.push(error); return options.onError?.(error, context) } })
  services.directReceipts = direct.receipts
  await conversation.initialize()
  t.after(async () => { await direct.close(); await transport.close(); await conversation.close(); await rm(root, { recursive: true, force: true }) })
  return { root, bots, membersAdmission, exchangeMutex, conversation, direct, sends, errors, aiControl, listeners, transport }
}

test('parent saves while AI paused/child closed; mutex release and enabled event dispatch same IDs once with Owner reply and Bridge hint', async t => {
  const f = await fixture(t); f.conversation.admission.close()
  const owner = await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'new Owner input' }))
  const peer = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'new peer input' }))
  const bridge = await f.conversation.run({ kind: 'bridge' }, () => f.direct.messenger.receiveCallBridge({ event: 'session.reply', session_id: 'call-1', target_id: 'bot-quincy', source_system: 'local', source_id: 'person', source_label: 'Caller', message: 'call text', seq: 3 }))
  assert.equal(owner.delivery, 'queued'); assert.equal(peer.delivery, 'queued'); assert.equal(bridge.delivery, 'queued')
  validateConversationResult('user.post', owner); validateConversationResult('direct.post', peer); validateConversationResult('call.receive', bridge)
  const release = f.exchangeMutex.reserve(); f.direct.start(); f.aiControl.enable(); await tick(); assert.equal(f.sends.length, 0)
  release()
  await settled(async () => f.sends.length === 3 && !(await f.direct.receipts.pending()).length)
  await settled(async () => (await f.direct.receipts.store.records()).some(row => row.message === 'Owner answer'))
  const records = await f.direct.receipts.store.records()
  assert.deepEqual(records.filter(row => row.durable_receipt).map(row => row.delivery_id), [owner.delivery_id, peer.delivery_id, bridge.delivery_id])
  assert.ok(JSON.stringify(f.sends[2]).includes('session_id=call-1、from_party=local'))
  f.direct.requestDrain(); await tick(); await tick(); assert.equal(f.sends.length, 3)
  assert.equal(f.errors.length, 0)
  await f.direct.close(); assert.equal(f.listeners.size, 0)
})

// bug-paused-once-schedules: the lattice child marks chart prompts repeatable; the real capture port must accept it.
test('a repeatable chart prompt passes the conversation capture port and stays repeatable on the saved row', async t => {
  const f = await fixture(t)
  const prompt = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'chart prompt', repeatable: true }))
  assert.equal(prompt.delivery, 'queued')
  assert.equal((await f.direct.receipts.store.records()).find(row => row.delivery_id === prompt.delivery_id).repeatable, true)
})

// peer-summary-prod-fix: the durable receipt path builds its callbacks from notificationCallbacks, so a Bot-to-Bot delivery carries onSummary
// (the kind execution needs to hand the request summary back) and the summary becomes the log record both Bots' peer rows read.
test('a Bot-to-Bot durable dispatch carries onSummary, which writes the delivery summary record', async t => {
  let captured = null
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, watchQueue: () => () => {}, async close() {}, async notify(_bot, _text, options) { captured = options; return { delivery: 'running' } } }) })
  f.aiControl.enable()
  const peer = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'peer input' }))
  f.direct.start()
  await settled(() => captured)
  assert.equal(typeof captured.onSummary, 'function')
  await captured.onSummary('表示幅の修正を頼む')
  const rows = await f.direct.receipts.store.timeline('bot-quincy')
  assert.equal(rows.find(row => row.kind === 'peer' && row.id === peer.delivery_id).requestSummary, '表示幅の修正を頼む')
})

test('native unknown is retained without replay; later independent peer input still proceeds', async t => {
  const f = await fixture(t, { nativeUnknown: true }); f.direct.start(); f.aiControl.enable()
  const receive = message => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message }))
  const first = await receive('first fresh payload')
  await settled(async () => (await f.direct.receipts.store.durableReceipts())[0]?.delivery === 'unknown')
  const second = await receive('second fresh payload')
  await settled(async () => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === second.delivery_id)?.delivery === 'unknown')
  f.direct.requestDrain(); await tick(); await tick()
  assert.equal(f.sends.length, 2)
  assert.notEqual(first.delivery_id, second.delivery_id)
})

test('parent authorization rejects spoofed sender/target; save failure cannot acknowledge or invoke native', async t => {
  const f = await fixture(t)
  assert.throws(() => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-quincy', target: 'user', message: 'spoof' })), { code: 'CONVERSATION_SENDER_FORBIDDEN' })
  // Audit H2: a Bot never opens an Owner turn.
  assert.throws(() => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'user', target: 'bot-quincy', message: 'spoof' })), { code: 'CONVERSATION_METHOD_FORBIDDEN' })
  assert.throws(() => f.conversation.run({ kind: 'usage', botId: 'bot-peer', source: 'question' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'wrong target' })), { code: 'CONVERSATION_TARGET_FORBIDDEN' })
  await mkdir(join(f.root, 'logs/direct-messages.jsonl'), { recursive: true })
  await assert.rejects(f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'cannot save' })), { code: 'EISDIR' })
  assert.equal(f.sends.length, 0)
})

test('parent attachment uses shared deletion gate without child admission and survives source removal', async t => {
  const f = await fixture(t), png = Buffer.from([137,80,78,71,13,10,26,10])
  const context = f.conversation.moduleOperations.reserve(); f.conversation.admission.close()
  const receipt = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'image', image: { mime: 'image/png', data: png.toString('base64') } }))
  const record = (await f.direct.receipts.store.records()).find(row => row.delivery_id === receipt.delivery_id)
  assert.deepEqual(await readFile(join(f.conversation.directAssets.directory('bot-peer'), record.image_assets[0].file)), png)
  try { await f.conversation.assets.prepareBotAssetRemoval('bot-peer', context) }
  finally { f.conversation.moduleOperations.finish(context) }
  await assert.rejects(f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'closed image', image: { mime: 'image/png', data: png.toString('base64') } })), { message: 'IMAGE_BOT_REMOVAL_PENDING' })
})

test('direct assets save files and copy forwarded images under the same lease; a Owner post with files is saved', async t => {
  const f = await fixture(t), png = Buffer.from([137,80,78,71,13,10,26,10]), assets = f.conversation.directAssets
  const [source] = await assets.saveAll({ owner: 'bot-peer', id: 'src-1', images: [{ mime: 'image/png', data: png.toString('base64') }] })
  const copied = await assets.copyAll({ owner: 'user', id: 'fwd-1', sources: [{ owner: source.owner, file: source.file }] })
  assert.equal(copied.assets.length, 1); assert.equal(copied.images[0].data, png.toString('base64'))
  assert.deepEqual(await readFile(join(assets.directory('user'), copied.assets[0].file)), png)
  const [saved] = await assets.saveFiles({ owner: 'user', id: 'file-1', files: [{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('hello').toString('base64') }] })
  assert.equal(saved.size, 5); assert.deepEqual(await readFile(join(assets.directory('user'), saved.file)), Buffer.from('hello'))
  f.conversation.admission.close()
  const receipt = await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'with a file',
    files: [{ name: 'b.txt', mime: 'text/plain', data: Buffer.from('world').toString('base64') }] }))
  const record = (await f.direct.receipts.store.records()).find(row => row.delivery_id === receipt.delivery_id)
  assert.equal(record.file_assets.length, 1)
})

test('proven pre-input refusal remains queued without a self-loop and resumes on a later normal event', async t => {
  const f = await fixture(t); let reads = 0, available = false
  f.bots.readMember = async () => { reads++; if (!available) throw Object.assign(Error('not ready'), { code: 'MEMBERS_NOT_ACCEPTED' }) }
  const receipt = await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'wait once' }))
  f.direct.start(); f.aiControl.enable()
  await settled(async () => reads === 1 && (await f.direct.receipts.store.durableReceipts())[0]?.delivery === 'queued')
  await tick(); await tick(); assert.equal(reads, 1); assert.equal(f.sends.length, 0)
  available = true; f.direct.requestDrain()
  await settled(async () => f.sends.length === 1 && !(await f.direct.receipts.pending()).length)
  assert.equal((await f.direct.receipts.store.records())[0].delivery_id, receipt.delivery_id)
})

test('application constructs sole receiver before child start and performs initial pending drain after the graph is complete', async t => {
  const { createApplicationRuntime } = await import('../src/application-runtime.mjs')
  const { FeatureSettings } = await import('../src/feature-settings.mjs')
  const { OwnerProfile } = await import('../src/owner-profile.mjs')
  const { UserRules } = await import('../src/user-rules.mjs')
  const { createSyntheticNotificationsProcess } = await import('./helpers/notifications-process.mjs')
  const { writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'direct-application-'))
  const bot = { id: 'bot-quincy', name: 'Quincy', session: 'quincy', project: join(root, 'bots/bot-quincy'), harness: 'codex' }
  const bots = new Map([[bot.id, bot]])
  bots.refresh = async () => {}; bots.readRemovalStates = async () => ({ removals: [] }); bots.projectPath = id => join(root, 'bots', id)
  const settings = new FeatureSettings({ root, environment: {} }), ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [settings, ownerProfile, userRules]) await value.initialize()
  await mkdir(join(root, 'logs'))
  const original = { schema: 'bellteam.direct-message.v1', durable_receipt: true, delivery_id: 'original-saved-id', at: new Date().toISOString(), from: 'user', target: bot.id, message: 'saved before bootstrap', image: false, delivery: 'queued' }
  await writeFile(join(root, 'logs/direct-messages.jsonl'), JSON.stringify(original) + '\n')
  let childStartReceiver, sends = 0
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_REMOTE_SEAT_PORT: '0' },
    bootstrap: { bots, settings, ownerProfile, userRules, aiterm: {}, createNotificationsProcess: createSyntheticNotificationsProcess,
      createConversationAssembly: options => createConversationAssembly({ ...options, createProcess: processOptions => ({
        async start() { childStartReceiver = options.getServices().directReceipts; assert.ok(childStartReceiver); processOptions.onState({ phase: 'running', available: true, exchanging: true }) },
        snapshot: () => ({ phase: 'running', available: true }), async close() {}, request() { assert.fail('new direct entered child') },
      }) }),
    },
    client: { async call(name) {
      if (name === 'pty_send') { sends++; return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'reply' } }
      if (name === 'pty_observe') return {}
      assert.fail('unexpected ' + name)
    }, async close() {} },
  })
  // The SDK waiter is irrelevant to reception; use an explicit terminal fixture for this queued new turn.
  runtime.services.transport.waitProcess = async () => ({ outcome: 'done' })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  assert.equal(childStartReceiver, runtime.services.directMessages.receipts)
  // Z-c: saved input drains from the afterListenReady contact, after listen (update-hold.md).
  await runtime.services.lifecycle.afterListenReady()
  await settled(async () => sends === 1 && !(await childStartReceiver.pending()).length)
  assert.equal((await childStartReceiver.store.records())[0].delivery_id, original.delivery_id)
})

test('parent display reads saved history while the conversation child is unavailable', async t => {
  const { createApplicationRuntime } = await import('../src/application-runtime.mjs')
  const { FeatureSettings } = await import('../src/feature-settings.mjs')
  const { OwnerProfile } = await import('../src/owner-profile.mjs')
  const { UserRules } = await import('../src/user-rules.mjs')
  const { createSyntheticNotificationsProcess } = await import('./helpers/notifications-process.mjs')
  const { writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'direct-application-'))
  const bot = { id: 'bot-quincy', name: 'Quincy', session: 'quincy', project: join(root, 'bots/bot-quincy'), harness: 'codex' }
  const bots = new Map([[bot.id, bot]])
  bots.refresh = async () => {}; bots.readRemovalStates = async () => ({ removals: [] }); bots.projectPath = id => join(root, 'bots', id)
  const settings = new FeatureSettings({ root, environment: {} }), ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [settings, ownerProfile, userRules]) await value.initialize()
  await mkdir(join(root, 'logs'))
  const original = { schema: 'bellteam.direct-message.v1', durable_receipt: true, delivery_id: 'original-saved-id', at: new Date().toISOString(), from: 'user', target: bot.id, message: 'saved before bootstrap', image: false, delivery: 'delivered' }
  await writeFile(join(root, 'logs/direct-messages.jsonl'), JSON.stringify(original) + '\n')
  let childStartReceiver, sends = 0
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_REMOTE_SEAT_PORT: '0' },
    bootstrap: { bots, settings, ownerProfile, userRules, aiterm: {}, createNotificationsProcess: createSyntheticNotificationsProcess,
      createConversationAssembly: options => createConversationAssembly({ ...options, createProcess: processOptions => ({
        async start() { childStartReceiver = options.getServices().directReceipts; assert.ok(childStartReceiver); processOptions.onState({ phase: 'running', available: true, exchanging: true }) },
        snapshot: () => ({ phase: 'running', available: true }), async close() {}, request() { assert.fail('new direct entered child') },
      }) }),
    },
    client: { async call(name) {
      if (name === 'pty_send') { sends++; return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'reply' } }
      if (name === 'pty_observe') return {}
      assert.fail('unexpected ' + name)
    }, async close() {} },
  })
  // The SDK waiter is irrelevant to reception; use an explicit terminal fixture for this queued new turn.
  runtime.services.transport.waitProcess = async () => ({ outcome: 'done' })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  assert.equal(childStartReceiver, runtime.services.directMessages.receipts)
  runtime.services.conversationAssembly.admission.close('module_child_exit')
  const views = await runtime.services.store.recentViews([bot.id])
  assert.equal(views.get(bot.id).at(-1).message, original.message)
  assert.equal((await runtime.services.store.timeline(bot.id))[0].message, original.message)
  assert.equal(sends, 0)
  assert.equal((await childStartReceiver.store.records())[0].delivery_id, original.delivery_id)
})


test('direct first failure reaches registered diagnostics with bound safe fields and no private error data', async t => {
  const secret = 'PRIVATE_MESSAGE_BODY_STACK_ENV_PATH'
  const error = Object.assign(Error(secret), { code: 'BOT_SEND_OUTCOME_UNKNOWN',
    cause: { code: secret }, aitermResponseReturned: true, effect: 'not_started',
    mcp_request: { phase: 'call', tool: 'pty_send', outcome: 'unknown' },
    executionError: { schema: 'invalid', effect: 'not_started' }, secret })
  let diagnostics, reports = 0
  const f = await fixture(t, { nativeError: error, onError: (failure, context) => {
    reports++; return diagnostics.record(directFailureReport(failure, context))
  } })
  diagnostics = new Diagnostics(join(f.root, 'diagnostics.json')); await diagnostics.initialize()
  f.direct.start(); f.aiControl.enable()
  const receipt = await f.conversation.run({ kind: 'owner' }, () =>
    f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: secret }))
  await settled(async () => (await f.direct.receipts.store.durableReceipts())[0]?.delivery === 'unknown')
  await diagnostics.pending
  const rows = await diagnostics.list()
  assert.equal(rows.length, 1); assert.equal(reports, 1)
  assert.deepEqual(JSON.parse(rows[0].diagnostic_log), {
    // a444n: the status stage gets execution's failure object without mcp_request, so an unknown outcome is read from the thrown error and filed under its own code.
    delivery_id: receipt.delivery_id, target: 'bot-quincy', stage: 'status',
    code: 'BOT_SEND_OUTCOME_UNKNOWN', cause_code: null, returned: true,
    tool: 'pty_send', request_phase: 'call', effect: null, outcome: 'unknown', mcp_error: null,
    failure: { error_type: 'Error', error_code: 'unknown', cause_code: 'unknown' },
  })
  assert.equal(rows[0].category, 'SERVER_DELIVERY_OUTCOME_UNKNOWN'); assert.equal(rows[0].severity, 'warn')
  assert.ok(!JSON.stringify(rows).includes(secret))
  assert.equal(JSON.parse(directFailureReport(error).diagnostic_log).effect, null)
  f.direct.requestDrain(); await tick(); await tick(); assert.equal(f.sends.length, 1)
})

test('a lost answer keeps its timeout cause; a failure without unknown-outcome evidence stays a high send failure (a444n, BugHub b740c850)', () => {
  const lost = Object.assign(Error('x'), { code: 'BOT_SEND_FAILED', cause: new McpError(ErrorCode.RequestTimeout, 'timed out'),
    mcp_request: { phase: 'call', tool: 'pty_send', outcome: 'unknown' } })
  const context = { delivery_id: '11111111-2222-3333-4444-555555555555', target: 'bot-quincy', stage: 'status', outcome: 'unknown' }
  const report = directFailureReport(lost, context)
  assert.equal(report.code, 'SERVER_DELIVERY_OUTCOME_UNKNOWN')
  assert.deepEqual([JSON.parse(report.diagnostic_log).cause_code, JSON.parse(report.diagnostic_log).outcome], ['MCP_REQUEST_TIMEOUT', 'unknown'])
  assert.equal(directFailureReport({ code: 'BOT_SEND_FAILED' }, { ...context, outcome: undefined }).code, 'SERVER_DELIVERY_SEND_FAILED')
})

test('a failed status the transport followed to its end (turnCompleted) files no tracking-failure report; other failures still do', async t => {
  const failure = { code: 'BOT_SEND_FAILED', delivery_error: { code: 'BOT_SEND_FAILED' } }
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, envelope, options) {
      await options.onStatus('running')
      // Execution's status failure carrying the turn-end marker (wait-contract.md); the control input carries none.
      queueMicrotask(() => options.onStatus('failed', envelope.includes('harness end')
        ? { ...failure, turnCompleted: true, waitOutcome: 'error', failureCategory: 'other' } : failure))
      return { delivery: 'running' }
    } }) })
  f.direct.start(); f.aiControl.enable()
  const receive = message => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message }))
  const failed = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery === 'failed'
  const ended = await receive('harness end')
  await settled(() => failed(ended.delivery_id))
  assert.deepEqual(f.errors, [])
  const lost = await receive('tracking lost')
  await settled(() => failed(lost.delivery_id))
  await settled(() => f.errors.length === 1)
  assert.equal(f.errors[0].turnCompleted, undefined)
})

test('the receipt holder\'s report names the failed send step of the thrown error (a Gemini Web send that never reached acceptance)', async t => {
  const logs = []
  const f = await fixture(t, { onError: (error, context) => logs.push(JSON.parse(directFailureReport(error, context).diagnostic_log)),
    createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
      async notify(_bot, _envelope, options) {
        await options.onStatus('failed', { code: 'BOT_DELIVERY_FAILED', delivery_error: { code: 'BOT_DELIVERY_FAILED' } })
        throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN', failedStep: 'pictures_not_uploaded' })
      } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'ten pictures' }))
  await settled(() => logs.length === 1)
  assert.equal(logs[0].failedStep, 'pictures_not_uploaded')
})

test('a deliberate stop (BOT_STOPPED, AI_GLOBAL_PAUSED) at preflight or acceptance files no tracking-failure report; other rejections still do', async t => {
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, envelope) {
      const code = envelope.includes('restart') ? 'BOT_STOPPED' : envelope.includes('pause') ? 'AI_GLOBAL_PAUSED' : 'BOT_SEND_FAILED'
      throw Object.assign(new Error(code), { code })
    } }) })
  f.direct.start(); f.aiControl.enable()
  const receive = message => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message }))
  await receive('restart'); await tick(); await tick()
  await receive('pause'); await tick(); await tick()
  assert.deepEqual(f.errors, [])
  await receive('lost'); await settled(() => f.errors.length === 1)
  assert.equal(f.errors[0].code, 'BOT_SEND_FAILED')
  // preflight: the pause refuses before any input (last, because that message stays at the head of the target's lane)
  let refused = 0
  f.aiControl.admit = () => { refused++; throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) }
  await receive('before input'); await settled(() => refused > 0); await tick(); await tick()
  assert.equal(f.errors.length, 1)
})

test('an update-hold refusal (BOT_UPDATE_HOLD) keeps the receipt queued without a report; the release drain delivers it', async t => {
  let held = true, notified = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, _envelope, options) {
      notified++
      if (held) throw Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, effect: 'not_started' })
      await options.onStatus('running'); return { delivery: 'running' }
    } }) })
  f.direct.start(); f.aiControl.enable()
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'during the swap' }))
  await settled(async () => notified > 0 && await status(saved.delivery_id) === 'queued')
  assert.deepEqual(f.errors, [])
  held = false; f.direct.requestDrain()
  await settled(async () => await status(saved.delivery_id) === 'running')
  assert.deepEqual(f.errors, [])
  await f.direct.close()
})

test('a launch refused by the swap files no report: BOT_LAUNCH_FAILED status held, thrown BOT_UPDATE_HOLD or stale-generation not_started (a447n, BugHub 3beb1932); other failures still report', async t => {
  const proof = { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_STALE_GENERATION', effect: 'not_started', follow_up: 'none' }
  const seen = []
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, envelope, options) {
      seen.push(envelope)
      const failure = { code: 'BOT_LAUNCH_FAILED', delivery_error: { code: 'BOT_LAUNCH_FAILED' } }
      await options.onStatus('failed', failure)
      throw envelope.includes('hold') ? Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503 })
        : envelope.includes('stale') ? Object.assign(new Error('BOT_LAUNCH_FAILED'), { code: 'BOT_LAUNCH_FAILED', executionError: proof, effect: 'not_started' })
        : Object.assign(new Error('BOT_LAUNCH_FAILED'), { code: 'BOT_LAUNCH_FAILED', executionError: { ...proof, code: 'EXECUTION_BUSY' } })
    } }) })
  f.direct.start(); f.aiControl.enable()
  const receive = message => f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message }))
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const held = await receive('hold'), stale = await receive('stale')
  await settled(async () => await status(held.delivery_id) === 'queued' && await status(stale.delivery_id) === 'queued' && seen.length >= 2)
  for (let n = 0; n < 20; n++) await tick()
  assert.deepEqual(f.errors, [])
  await receive('real failure'); await settled(() => f.errors.length >= 1)
  assert.equal(f.errors[0].code, 'BOT_LAUNCH_FAILED')
  await f.direct.close()
})

for (const proven of [true, false]) {
  test(`a remote launch refused ${proven ? 'with' : 'without'} the not-started proof (CREDENTIAL_UNAVAILABLE after a Body swap) ${proven ? 'files no report and is requeued' : 'still reports'} (BugHub 3beb1932)`, async t => {
    let seen = 0
    const contexts = []
    const f = await fixture(t, { onError: (_error, context) => { contexts.push(context) }, createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
      async notify(_bot, _envelope, options) {
        seen++
        await options.onStatus('failed', { code: 'BOT_LAUNCH_FAILED', delivery_error: { code: 'BOT_LAUNCH_FAILED' } })
        if (!proven) throw Object.assign(new Error('BOT_LAUNCH_FAILED'), { code: 'BOT_LAUNCH_FAILED', executionError: { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_BUSY', effect: 'not_started', follow_up: 'none' } })
        throw Object.assign(new Error('CREDENTIAL_UNAVAILABLE'), { code: 'CREDENTIAL_UNAVAILABLE', effect: 'not_started',
          remoteSeatNotStarted: { schema: 'bellteam.remote-seat-not-started.v1', code: 'CREDENTIAL_UNAVAILABLE', deliveryId: 'x', botId: 'bot-quincy', terminalId: 'macbook' } })
      } }) })
    f.direct.start(); f.aiControl.enable()
    await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'after the swap' }))
    await settled(() => seen >= 1)
    for (let n = 0; n < 20; n++) await tick()
    if (proven) assert.deepEqual(f.errors, [])
    else {
      await settled(() => f.errors.length > 0) // the report is filed after the failed status; 20 ticks were not enough on a loaded runner
      assert.equal(f.errors[0]?.code, 'BOT_LAUNCH_FAILED')
      assert.equal(contexts[0].evidence, 'thrown'); assert.equal(contexts[0].evidence_code, 'BOT_LAUNCH_FAILED'); assert.equal(contexts[0].remote_proof, false)
      assert.equal(JSON.parse(directFailureReport(f.errors[0], contexts[0]).diagnostic_log).evidence_code, 'BOT_LAUNCH_FAILED')
    }
    await f.direct.close()
  })
}

test('a thrown status-stage launch failure names the Aiterm cause in diagnostic_log (BugHub 3beb1932 r16)', async t => {
  const rows = []
  const f = await fixture(t, { onError: (error, context) => { rows.push(directFailureReport(error, context)) }, createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, _envelope, options) {
      await options.onStatus('failed', { code: 'BOT_LAUNCH_FAILED', delivery_error: { code: 'BOT_LAUNCH_FAILED' } })
      throw Object.assign(new Error('aiterm: AGENT_LAUNCH_UNCONFIRMED: private words native_reason=process_start_unreadable'), { aitermResponseReturned: true })
    } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'wake' }))
  await settled(() => rows.length > 0)
  const log = JSON.parse(rows[0].diagnostic_log)
  assert.deepEqual([log.cause_code, log.returned, log.evidence_code, log.native_reason],
    ['AGENT_LAUNCH_UNCONFIRMED', true, 'AGENT_LAUNCH_UNCONFIRMED', 'process_start_unreadable'])
  assert.doesNotMatch(rows[0].diagnostic_log, /private words/u)
  await f.direct.close()
})

test('a thrown non-Aiterm status-stage failure keeps its evidence code and cause in diagnostic_log (BugHub 19f8721f r8)', async t => {
  const rows = []
  const f = await fixture(t, { onError: (error, context) => { rows.push(directFailureReport(error, context)) }, createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, _envelope, options) {
      await options.onStatus('failed', { code: 'BOT_DELIVERY_FAILED', delivery_error: { code: 'BOT_DELIVERY_FAILED' } })
      throw Object.assign(new Error('private words', { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) }), { code: 'BROWSER_CDP_CLOSED' })
    } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'wake' }))
  await settled(() => rows.length > 0)
  const log = JSON.parse(rows[0].diagnostic_log)
  assert.deepEqual([log.code, log.evidence_code, log.failure.error_type, log.failure.cause_code],
    ['BOT_DELIVERY_FAILED', 'BROWSER_CDP_CLOSED', 'Error', 'ECONNRESET'])
  assert.doesNotMatch(rows[0].diagnostic_log, /private words/u)
  await f.direct.close()
})

test('a send refused by the user\'s own setting (the OpenCode API key switch is off) files no delivery report (BugHub 3beb1932)', async t => {
  let seen = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, _envelope, options) {
      seen++
      await options.onStatus('failed', { code: 'BOT_LAUNCH_FAILED', delivery_error: { code: 'BOT_LAUNCH_FAILED' } })
      await openCodeFuel('google/m', { creditEnabled: async () => false })
    } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'key off' }))
  await settled(() => seen > 0)
  for (let n = 0; n < 20; n++) await tick()
  assert.deepEqual(f.errors, [])
  await f.direct.close()
})

test('a continuation refused as superseded (typed not_started) files no delivery-failure report (BugHub 19f8721f)', async t => {
  let seen = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify() {
      seen++
      throw Object.assign(new Error('CONTINUATION_SUPERSEDED'), { code: 'CONTINUATION_SUPERSEDED', effect: 'not_started' })
    } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'continue' }))
  await settled(async () => seen > 0)
  for (let n = 0; n < 20; n++) await tick()
  assert.deepEqual(f.errors, [])
  await f.direct.close()
})

test('an image refused for a remote seat ends failed (never queued, never unknown) and files no launch or tracking report (a463, BugHub 3beb1932/7681ba25)', async t => {
  const proof = { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_UNSUPPORTED', effect: 'not_started', follow_up: 'none' }
  let seen = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(_bot, _envelope, options) {
      seen++
      await options.onStatus('failed', { code: 'BOT_SEND_FAILED', delivery_error: { code: 'BOT_SEND_FAILED' } })
      throw Object.assign(new Error('REMOTE_IMAGE_UNSUPPORTED'), { code: 'BOT_IMAGE_UNSUPPORTED', status: 409, executionError: proof })
    } }) })
  f.direct.start(); f.aiControl.enable()
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'with a picture' }))
  const status = async () => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === saved.delivery_id)?.delivery
  await settled(async () => seen > 0 && await status() === 'failed')
  for (let n = 0; n < 20; n++) await tick()
  assert.equal(await status(), 'failed')
  assert.equal(seen, 1)
  assert.deepEqual(f.errors, [])
  await f.direct.close()
})

test('a message whose target Bot was deleted after it was saved files no delivery report (BOT_NOT_FOUND is a designed end)', async t => {
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {}, async notify() { assert.fail('a deleted target must not be dispatched') } }) })
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'then gone' }))
  assert.ok(saved.delivery_id)
  f.bots.delete('bot-quincy')
  f.direct.start(); f.aiControl.enable()
  for (let n = 0; n < 30; n++) await tick()
  assert.deepEqual(f.errors, [])
})

test('an Owner turn refused by the update hold files no report from its completion either, and stays queued', async t => {
  const hold = () => Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, effect: 'not_started' })
  let called = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    turn() { called++; const completion = Promise.reject(hold()); completion.accepted = Promise.reject(hold()); completion.accepted.catch(() => {}); return completion } }) })
  f.direct.start(); f.aiControl.enable()
  const saved = await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'during the swap' }))
  const status = async () => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === saved.delivery_id)?.delivery
  await settled(async () => called > 0 && await status() === 'queued')
  await tick(); await tick()
  assert.deepEqual(f.errors, [])
  await f.direct.close()
})

test('a target whose acceptance is pending does not delay a later saved input for another target', async t => {
  const holds = new Map(), notified = []
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(bot, _envelope, options) {
      notified.push(bot.id)
      if (bot.id === 'bot-quincy') await new Promise(resolve => holds.set(bot.id, resolve))
      await options.onStatus('running'); return { delivery: 'running' }
    } }) })
  f.direct.start(); f.aiControl.enable()
  const receive = (from, target, message) => f.conversation.run({ kind: 'bot', botId: from }, () => f.direct.messenger.sendmessage({ from, target, message }))
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const held = await receive('bot-peer', 'bot-quincy', 'held input')
  await settled(async () => notified.includes('bot-quincy'))
  const independent = await receive('bot-quincy', 'bot-peer', 'independent input')
  await settled(async () => await status(independent.delivery_id) === 'running')
  assert.deepEqual(notified, ['bot-quincy', 'bot-peer']); assert.equal(await status(held.delivery_id), 'dispatching')
  holds.get('bot-quincy')()
  await settled(async () => await status(held.delivery_id) === 'running')
  assert.equal(f.errors.length, 0)
  await f.direct.close()
})

test('a149c: dispatch waits the target seat setup before taking a members lease, so a cold start holds no lease slot', async t => {
  const gate = Promise.withResolvers(), waited = [], notified = []
  const f = await fixture(t, { environmentReady: project => { waited.push(project); return project === '/p/quincy' ? gate.promise : undefined },
    createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
      async notify(bot, _envelope, options) { notified.push(bot.id); await options.onStatus('running'); return { delivery: 'running' } } }) })
  f.bots.get('bot-quincy').project = '/p/quincy'
  let leases = 0
  const withLease = f.membersAdmission.withLease.bind(f.membersAdmission)
  f.membersAdmission.withLease = (operation, options) => { leases++; return withLease(operation, options) }
  f.direct.start(); f.aiControl.enable()
  const receive = (from, target, message) => f.conversation.run({ kind: 'bot', botId: from }, () => f.direct.messenger.sendmessage({ from, target, message }))
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const held = await receive('bot-peer', 'bot-quincy', 'cold seat input')
  await settled(async () => waited.includes('/p/quincy'))
  assert.equal(leases, 0); assert.deepEqual(notified, [])
  gate.resolve()
  await settled(async () => await status(held.delivery_id) === 'running')
  assert.equal(leases, 1); assert.deepEqual(notified, ['bot-quincy'])
  // A Bot with no project (created after startup) is not waited on.
  const other = await receive('bot-quincy', 'bot-peer', 'no project')
  await settled(async () => await status(other.delivery_id) === 'running')
  assert.deepEqual(waited, ['/p/quincy']); assert.equal(f.errors.length, 0)
  await f.direct.close()
})

test('direct receipts hand the work-summary worker who sent them, and a bridge call none', async t => {
  const f = await fixture(t), seen = []
  f.transport.startWorkSummary = (job, _delivery, authority) => seen.push([job.info.from, authority?.context ?? null])
  await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'owner' }))
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'peer' }))
  await f.conversation.run({ kind: 'bridge' }, () => f.direct.messenger.receiveCallBridge({ event: 'session.reply', session_id: 'call-1', target_id: 'bot-quincy', source_system: 'local', source_id: 'person', source_label: 'Caller', message: 'call', seq: 1 }))
  f.direct.start(); f.aiControl.enable()
  await settled(async () => seen.length === 3)
  assert.deepEqual(Object.fromEntries(seen.map(([from, context]) => [from.startsWith('bridge') || from.includes(':') ? 'bridge' : from, context])), {
    user: { actor: { kind: 'owner' }, rootMethod: 'user.post' },
    'bot-peer': { actor: { kind: 'bot', botId: 'bot-peer' }, rootMethod: 'direct.post' },
    bridge: null })
})

test('accepted status projects closed execution codes before callback normalization', async t => {
  const detail = { step: 'wait', waitOutcome: 'error', turnCode: 'AITERM_TURN_ERROR', errorCode: 'AITERM_WAIT_INVALID', waitFailureCode: 'AITERM_WAIT_FAILED' }
  const reports = []
  const f = await fixture(t, { onError: (error, context) => reports.push(directFailureReport(error, context)),
    createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
      async notify(_bot, _envelope, options) {
        await options.onStatus('running')
        await options.onStatus('failed', { code: 'BOT_DELIVERY_FAILED', delivery_error: { code: 'BOT_DELIVERY_FAILED' },
          execution_failure: { ...detail, message: 'PRIVATE' } }, { admission: 'accepted', completion: 'unknown' })
        return { delivery: 'running' }
      } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'test' }))
  await settled(() => reports.length > 0)
  assert.equal(reports[0].code, 'SERVER_TURN_TRACKING_FAILED')
  assert.deepEqual(JSON.parse(reports[0].diagnostic_log).execution_failure, detail)
  assert.doesNotMatch(reports[0].diagnostic_log, /PRIVATE/)
  for (const execution_failure of [undefined, { step: 'PRIVATE' }]) {
    const report = directFailureReport({ execution_failure }, { stage: 'status', accepted: true })
    assert.equal(Object.hasOwn(JSON.parse(report.diagnostic_log), 'execution_failure'), false)
  }
})

test('each failed-delivery stage files under its own code and fingerprint; accepted-then-lost keeps SERVER_TURN_TRACKING_FAILED (BugHub 95f155b7)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stage-code-')); t.after(() => rm(root, { recursive: true, force: true }))
  const base = { delivery_id: '11111111-2222-3333-4444-555555555555', target: 'bot-quincy' }
  const cases = [
    [{ code: 'BOT_LAUNCH_FAILED' }, { ...base, stage: 'status' }, 'SERVER_DELIVERY_LAUNCH_FAILED'],
    [{ code: 'BOT_SEND_FAILED' }, { ...base, stage: 'status' }, 'SERVER_DELIVERY_SEND_FAILED'],
    [{ code: 'BOT_DELIVERY_FAILED' }, { ...base, stage: 'status' }, 'SERVER_DELIVERY_FAILED'],
    [{ code: 'BOT_NOT_FOUND' }, { ...base, stage: 'preflight' }, 'SERVER_DELIVERY_PREFLIGHT_FAILED'],
    [{ code: 'BOT_SEND_FAILED' }, { ...base, stage: 'status', accepted: true }, 'SERVER_TURN_TRACKING_FAILED'],
    [Error('x'), { ...base, stage: 'completion', accepted: true }, 'SERVER_TURN_TRACKING_FAILED'],
    [{ code: 'BOT_SEND_FAILED' }, { ...base, stage: 'status', outcome: 'unknown' }, 'SERVER_DELIVERY_OUTCOME_UNKNOWN'],
  ]
  const diagnostics = new Diagnostics(join(root, 'diagnostics.json')); await diagnostics.initialize()
  for (const [error, context, code] of cases) {
    const report = directFailureReport(error, context)
    assert.equal(report.code, code); assert.equal(report.module, 'conversation')
    await diagnostics.record(report)
  }
  assert.equal((await diagnostics.list()).length, 6)
})

// a413 (durable-receipt.md "A seat awaiting its user"): an open question dialog is a seat waiting on its user, not a dead seat.
test('a seat awaiting its user keeps the saved ID queued without a failed row or a report, is not asked again until its turn ends, then is delivered once', async t => {
  let awaiting = true, idle = false, notified = 0, listener = () => {}
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => idle, watchQueue: fn => { listener = fn; return () => {} }, async close() {},
    async notify(_bot, _envelope, options) {
      notified++
      if (awaiting) throw Object.assign(new Error('このBotは質問の画面で答えを待っています。'), { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started' })
      await options.onStatus('running'); await options.onStatus('delivered'); return { delivery: 'delivered' }
    } }) })
  f.direct.start(); f.aiControl.enable()
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'while the dialog is open' }))
  await settled(async () => notified === 1 && await status(saved.delivery_id) === 'queued')
  // Other drains (any queue change, an explicit request) skip the Bot while it awaits its user.
  f.direct.requestDrain(); await new Promise(resolve => setTimeout(resolve, 20)); f.direct.requestDrain(); await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(notified, 1)
  const rows = (await f.direct.receipts.store.records()).filter(row => row.delivery_id === saved.delivery_id).map(row => row.delivery)
  assert.equal(rows.includes('failed'), false)
  assert.deepEqual(f.errors, [])
  // Its turn ended (queue change, Bot idle) and the dialog is gone: the same ID is sent once and delivered.
  awaiting = false; idle = true
  listener({ botIds: ['bot-quincy'] })
  await settled(async () => notified === 2 && await status(saved.delivery_id) === 'delivered')
  assert.deepEqual(f.errors, [])
})

// Eternity RP-02: an idle seat (login wait) refuses, then its own release emits a queue change; that flagged change must not re-drain the receipt.
test('a refused awaiting-user job\'s own release (awaitRefused) does not re-drain; the unflagged turn end or login ready delivers once', async t => {
  let notified = 0, awaiting = true, listener
  const durable = []
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => true, watchQueue: fn => { listener = fn; return () => {} }, async close() {},
    async notify(_bot, _envelope, options) {
      notified++; durable.push(options.durableReceipt)
      if (awaiting) throw Object.assign(new Error('GEMINI_WEB_LOGIN'), { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started' })
      await options.onStatus('running'); await options.onStatus('delivered'); return { delivery: 'delivered' }
    } }) })
  f.direct.start(); f.aiControl.enable()
  const status = async id => (await f.direct.receipts.store.durableReceipts()).find(row => row.delivery_id === id)?.delivery
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'while login is open' }))
  await settled(async () => notified === 1 && await status(saved.delivery_id) === 'queued')
  listener({ botIds: ['bot-quincy'], awaitRefused: true }); await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(notified, 1)
  awaiting = false; listener({ botIds: ['bot-quincy'] })
  await settled(async () => notified === 2 && await status(saved.delivery_id) === 'delivered')
  assert.deepEqual(durable, [true, true]); assert.deepEqual(f.errors, [])
})

// harness-accounts.md "Known-limited hold": BOT_RATE_LIMIT_WAIT (thrown after invoked=true) is a refusal before any input: no report, not failed.
test('a known-limited wait (BOT_RATE_LIMIT_WAIT) files no report and no failed row', async t => {
  let notified = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify() { notified++; throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT'), { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt: '2026-12-09T19:00:00.000Z' }) } }) })
  f.direct.start(); f.aiControl.enable()
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'while limited' }))
  await settled(async () => notified >= 1)
  const rows = (await f.direct.receipts.store.records()).filter(row => row.delivery_id === saved.delivery_id).map(row => row.delivery)
  assert.equal(rows.includes('failed'), false)
  assert.deepEqual(f.errors, [])
})

test('a browser loss before any input (BOT_BROWSER_WAIT) files no report and no failed row (bug-ade188e47021-r8)', async t => {
  let notified = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify() { notified++; throw Object.assign(new Error('BOT_BROWSER_WAIT'), { code: 'BOT_BROWSER_WAIT', effect: 'not_started' }) } }) })
  f.direct.start(); f.aiControl.enable()
  const saved = await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'while the sidecar restarts' }))
  await settled(async () => notified >= 1)
  const rows = (await f.direct.receipts.store.records()).filter(row => row.delivery_id === saved.delivery_id).map(row => row.delivery)
  assert.equal(rows.includes('failed'), false)
  assert.deepEqual(f.errors, [])
})

// BugHub 3beb1932: the same delivery's launch refusal (a seat not ready, typed not_started), asked again with a growing wait, is filed once per delivery.
test('a not-started launch refusal asked again is filed once per delivery', async t => {
  let asks = 0
  const f = await fixture(t, { createTransport: ({ membersAdmission }) => ({ membersAdmission, isIdle: () => false, watchQueue: () => () => {}, async close() {},
    async notify(bot, _envelope, options) {
      asks++
      await options.onStatus('failed', { code: 'BOT_LAUNCH_FAILED', delivery_error: { code: 'BOT_LAUNCH_FAILED' } })
      throw Object.assign(new Error('BOT_SESSION_UNCONFIRMED'), { code: 'BOT_SESSION_UNCONFIRMED', effect: 'not_started', normalInputPending: {
        schema: 'bellteam.normal-input-pending.v1', deliveryId: options.queue.groupId, botId: bot.id, sessionId: 's1', launchId: null,
        stage: 'before_execution_registration', effect: 'not_started', reason: 'session_absent' } })
    } }) })
  f.direct.start(); f.aiControl.enable()
  await f.conversation.run({ kind: 'bot', botId: 'bot-peer' }, () => f.direct.messenger.sendmessage({ from: 'bot-peer', target: 'bot-quincy', message: 'launch keeps failing' }))
  for (let n = 0; n < 400 && asks < 2; n++) await new Promise(resolve => setTimeout(resolve, 10)) // #3414: the second ask comes after the 1 s wait
  assert.ok(asks >= 2)
  assert.equal(f.errors.filter(error => error.code === 'BOT_LAUNCH_FAILED').length, 1)
})

test('a failure that carries the cleaned Aiterm error names it in the diagnostic (BugHub 7681ba25 b740c850 3beb1932 95f155b7)', () => {
  const mcp_error = { tool: 'pty_send', message: 'text is 87295 bytes, the limit is 65536', truncated: false }
  const log = JSON.parse(directFailureReport(Object.assign(new Error('x'), { code: 'BOT_SEND_FAILED', mcp_error }), { stage: 'status' }).diagnostic_log)
  assert.deepEqual(log.mcp_error, mcp_error)
  assert.equal(JSON.parse(directFailureReport({ code: 'BOT_SEND_FAILED', mcp_error: { tool: 'agent_launch', message: 'secret', truncated: false } }, { stage: 'status' }).diagnostic_log).mcp_error, null)
})

// message-receipt.md "Close at Body shutdown" (bug-body-restart-45s-outage-20261228 e5): no turn completion is awaited.
const turnTransport = turns => ({ membersAdmission }) => ({ membersAdmission, watchQueue: () => () => {}, async close() {},
  turn(_bot, _text, options) { const turn = Promise.withResolvers(); turn.promise.accepted = Promise.resolve({ delivery: 'running' }); turns.push({ ...turn, options }); return turn.promise } })

test('close() does not wait for a running Owner turn; a reply between stop() and close() is saved, one after close() writes nothing', async t => {
  const turns = []
  const f = await fixture(t, { createTransport: turnTransport(turns) })
  f.aiControl.enable()
  const post = message => f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message }))
  await post('first'); f.direct.start(); await settled(() => turns.length === 1)
  await post('second'); f.direct.requestDrain(); await settled(() => turns.length === 2)
  const answers = async () => (await f.direct.receipts.store.records()).map(row => row.message).filter(text => text?.startsWith('answer'))
  await f.direct.stop()
  turns[0].resolve('answer one')
  await settled(async () => (await answers()).length === 1)
  await f.direct.close()
  const before = (await f.direct.receipts.store.records()).length
  turns[1].resolve('answer two'); await turns[1].options.onStatus('delivered'); await tick(); await tick()
  assert.deepEqual(await answers(), ['answer one'])
  assert.equal((await f.direct.receipts.store.records()).length, before)
  assert.equal(f.errors.length, 0)
})

test('stop() during the seat setup wait leaves the receipt queued without a transport call', async t => {
  const turns = []
  let waiting = false
  const f = await fixture(t, { createTransport: turnTransport(turns), environmentReady: () => { waiting = true; return new Promise(() => {}) } })
  f.bots.get('bot-quincy').project = f.root
  f.aiControl.enable()
  const owner = await f.conversation.run({ kind: 'owner' }, () => f.direct.messenger.enqueueUserTurn({ target: 'bot-quincy', message: 'held' }))
  f.direct.start(); await settled(() => waiting)
  await f.direct.close()
  assert.equal(turns.length, 0)
  assert.deepEqual((await f.direct.receipts.pending()).map(row => row.delivery_id), [owner.delivery_id])
  assert.equal(f.errors.length, 0)
})
