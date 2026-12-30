import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { BotAdministration } from '../src/bot-administration.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'
import { CapacityContinuation, recoverableTurnFailure, continuationKeyOf } from '../src/capacity-continuation.mjs'
import { HarnessAccounts } from '../src/harness-accounts.mjs'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'
import { mkdir, writeFile } from 'node:fs/promises'

const tick = () => new Promise(resolve => setImmediate(resolve))
const observation = receipt => ({ schema: 'aiterm.agent-wait-result.v1', outcome: 'error', error: 'provider limit',
  session_id: receipt.session_id, launch_id: receipt.launch_id, vendor: receipt.vendor, operation_id: null,
  turn_id: receipt.vendor === 'codex' ? `turn-${receipt.event_cursor}` : null, ...(receipt.input_id ? { input_id: receipt.input_id } : {}),
  failure: { category: 'rate_limited', execution: 'unknown', terminal: true, future_effects: 'unknown', boundary: {
    event_cursor: receipt.event_cursor, operation_id: null, turn_id: receipt.vendor === 'codex' ? `turn-${receipt.event_cursor}` : null,
    ...(receipt.input_id ? { input_id: receipt.input_id } : {}),
  } } })

// The continuation is delivered after the recovery settles (the messenger's queue): wait for the n-th pty_send.
async function sent(f, n) {
  for (const end = Date.now() + 10_000; Date.now() < end && f.calls.filter(x => x.name === 'pty_send').length < n;) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(f.calls.filter(x => x.name === 'pty_send').length, n)
}

async function fixture(t, { failures = 1, onAuth = () => {}, changeFailure = x => x, accounts = null, rateLimitFallback = null, launchOnDemand = false, waitResult = null, home = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'capacity-continuation-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bot = { id: 'bot-synthetic', name: 'Synthetic', session: 'bot-synthetic', project: root,
    harness: 'claude', model: 'fable', reasoningEffort: 'high', fastMode: false, ...home?.bot }
  const bots = new Map([[bot.id, bot]]), calls = [], receipts = new Map(), moves = new Set()
  bots.refresh = async () => {}
  bots.previewUpdate = async (id, changes) => ({ ...bots.get(id), ...changes })
  bots.update = async (id, changes) => { const value = { ...bots.get(id), ...changes }; bots.set(id, value); return value }
  // Limit ends after the real clock: the engine records each accepted input at real time, and a limit end before it is not due.
  let sends = 0, enabled = true, last = null
  const launched = new Map([[bot.session, { harness: home?.seat ?? 'claude-code', launchId: 'a'.repeat(32), vendorSessionId: home?.vendorSessionId }]])
  const epoch = Date.now() + 3_600_000
  const client = { launchOptions: async () => ({}), async call(name, args, options = {}) {
    options.admissionCheck?.(); calls.push({ name, args, login: options.claudeLogin ?? null })
    if (name === 'pty_send') {
      const seat = launched.get(args.session_id)
      if (launchOnDemand && !seat) throw Object.assign(Error('no seat'), { code: 'AGENT_SESSION_REQUIRED', effect: 'not_started' })
      calls.at(-1).accepted = true
      sends++
      const vendor = launchOnDemand ? seat.harness.split('-')[0] : bots.get(bot.id).harness
      const receipt = { mode: 'agent_dispatch', session_id: args.session_id, launch_id: seat?.launchId ?? 'a'.repeat(32),
        vendor, harness: seat?.harness, event_cursor: sends, ...(vendor === 'claude' ? { input_id: String(sends).padStart(32, '0') } : {}),
        wait_process: { executable: 'synthetic', args: [String(sends)] } }
      receipts.set(sends, receipt); last = { session: args.session_id, n: sends, vendor }
      return { structuredContent: receipt }
    }
    if (name === 'pty_close') return { structuredContent: { session_id: args.session_id } }
    if (name === 'agent_launch') {
      const launchId = randomUUID().replaceAll('-', '')
      launched.set(args.session_name, { harness: args.harness, launchId, vendorSessionId: home?.launchedVendorSessionId })
      return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name ?? bot.id,
        harness: args.harness, launch_id: launchId, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
    }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '', turn_id: `turn-${sends}` } }
    if (name === 'pty_observe') {
      if (!launchOnDemand) return { structuredContent: { words: [], event_cursor: sends } }
      const seat = launched.get(args.session_id)
      return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id,
        exists: Boolean(seat), launch_id: seat?.launchId ?? null, state: seat ? 'idle' : 'missing', words: [] } }
    }
    // Aiterm 0.70.26 limit end (harness-accounts.md): the seat of the last send, cut by a limit when that send's wait failed.
    if (name === 'pty_list') {
      const seat = launched.get(last?.session)
      return { structuredContent: { schema: 'aiterm.pty-list-result.v1',
        sessions: last ? [{ session_id: last.session, harness: seat?.harness ?? `${last.vendor}-cli`,
          launch_id: seat?.launchId, vendor_session_id: seat?.vendorSessionId,
          last_input_at: new Date(epoch + last.n * 1000).toISOString(),
          limit_end: last.n <= failures && last.vendor === 'claude'
            ? { at: new Date(epoch + last.n * 1000 + 500).toISOString(), reset_at: null, continued: false, hold: null } : null }] : [] } }
    }
    throw Error(`unexpected ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '', accounts, rateLimitFallback, resolveBot: id => bots.get(id),
    ...(launchOnDemand ? { runtimeLaunchesPath: join(root, 'launches.json'), captureRuntime: async () => ({ generation: null }) } : {}),
    trackCompletion: operation => { moves.add(operation); operation.then(() => moves.delete(operation), () => moves.delete(operation)) },
    updateSession: (id, session) => bots.update(id, { session }),
    assertWorkAllowed: () => { if (!enabled) throw Object.assign(Error('paused'), { code: 'AI_GLOBAL_PAUSED' }) },
    waitProcess: async descriptor => {
      const n = Number(descriptor.args[0]), receipt = receipts.get(n)
      if (waitResult) return waitResult(n, receipt)
      return n <= failures ? changeFailure(observation(receipt)) : { outcome: 'done', turn_id: `turn-${n}` }
    } })
  transport.isRunning = async () => true
  transport.holdReleasePollMs = 1
  const admin = new BotAdministration({ bots, transport, writeLog() {} })
  const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
  const recovery = new CapacityContinuation({ bots, administration: admin, messenger, accounts, transport,
    assertEnabled: () => { if (!enabled) throw Object.assign(Error('paused'), { code: 'AI_GLOBAL_PAUSED' }) },
    harnessAuth: { status: async harness => { await onAuth({ harness, bots, stop: () => { enabled = false } }); return { status: 'authenticated' } } },
    models: { forHarness: async harness => ({ defaultModel: harness === 'codex' ? 'gpt-6.1-sol' : 'available', models: [
      { id: harness === 'codex' ? 'gpt-6-sol' : 'available', efforts: ['high'] },
      ...(harness === 'codex' ? [{ id: 'gpt-6.1-sol', efforts: ['high'] }] : []),
    ] }) } })
  transport.continuation = recovery
  t.after(() => transport.close())
  const start = () => messenger.sendmessage({ from: 'scheduler', target: bot.id, message: 'ORIGINAL_PRIVATE_BODY' })
  // A wall-clock deadline, not an iteration count: recovery does real file writes and outran 100 x 2 ms on a loaded runner.
  const settle = async () => { for (const end = Date.now() + 10_000; Date.now() < end;) { await new Promise(resolve => setTimeout(resolve, 2)); if (!recovery.pending.size && !transport.jobs.size && !transport.accountMoves.size && !moves.size) return } throw Error('recovery did not settle') }
  const bindMachine = (session, harness, vendorSessionId) => launched.set(session, {
    harness, launchId: randomUUID().replaceAll('-', ''), vendorSessionId,
  })
  return { root, bot, bots, calls, transport, admin, recovery, start, settle, bindMachine }
}

test('bound Fable capacity error closes old native, selects live latest Sol and sends a new saved-work continuation', async t => {
  const f = await fixture(t, { changeFailure: x => ({ ...x, failure: { ...x.failure, category: 'capacity' } }) }); const original = await f.start(); await f.settle()
  const sends = f.calls.filter(x => x.name === 'pty_send')
  assert.equal(sends.length, 2)
  assert.equal(sends[0].args.text.split('ORIGINAL_PRIVATE_BODY').length - 1, 1)
  assert.doesNotMatch(sends[1].args.text, /ORIGINAL_PRIVATE_BODY/)
  assert.match(sends[1].args.text, /docs\//)
  assert.ok(sends[1].args.text.includes(original.delivery_id), 'new continuation names the saved original request without copying its body')
  assert.equal(f.bots.get(f.bot.id).harness, 'codex'); assert.equal(f.bots.get(f.bot.id).model, 'gpt-6.1-sol')
  assert.ok(f.calls.findIndex(x => x.name === 'pty_close') < f.calls.findIndex(x => x.name === 'agent_launch'))
  const rows = (await readFile(join(f.root, 'messages.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(rows.some(x => x.delivery_id === original.delivery_id && x.delivery === 'failed'))
  assert.equal(rows.filter(x => x.schema === 'bellteam.direct-message.v1').length, 2)
})

test('a switch whose launch waits on a login still sends the continuation (application dropped)', async t => {
  const f = await fixture(t, { changeFailure: x => ({ ...x, failure: { ...x.failure, category: 'capacity' } }) })
  f.transport.reconfigure = async () => { throw Object.assign(Error('AGENT_AUTH_REQUIRED'), { code: 'AGENT_AUTH_REQUIRED', effect: 'not_started', preLaunch: true }) }
  f.transport.seatLaunch = () => ({ code: 'AGENT_AUTH_REQUIRED' })
  await f.start(); await f.settle(); await sent(f, 2)
  assert.equal(f.admin.applications.size, 0)
})

test('capacity recovery reaches Antigravity when the other harnesses are signed out', async t => {
  const f = await fixture(t, { changeFailure: x => ({ ...x, failure: { ...x.failure, category: 'capacity' } }) })
  f.recovery.harnessAuth = { status: async harness => ({ status: harness === 'antigravity' ? 'authenticated' : 'unauthenticated' }) }
  await f.start(); await f.settle()
  assert.equal(f.bots.get(f.bot.id).harness, 'antigravity')
})

test('capacity and repeated alternate limits have a finite two-harness continuation budget', async t => {
  const f = await fixture(t, { failures: 10, changeFailure: x => ({ ...x, failure: { ...x.failure, category: 'capacity' } }) })
  await f.start(); await f.settle()
  assert.equal(f.calls.filter(x => x.name === 'pty_send').length, 3)
  assert.equal(f.calls.filter(x => x.name === 'pty_close').length, 2)
  assert.equal(f.recovery.states.get(f.bot.id).sent, 2)
})

test('pause or newer model during candidate lookup prevents automatic configuration and send', async t => {
  for (const change of ['pause', 'model']) {
    const f = await fixture(t, { changeFailure: x => ({ ...x, failure: { ...x.failure, category: 'capacity' } }), onAuth: ({ bots, stop }) => { if (change === 'pause') stop(); else bots.set('bot-synthetic', { ...bots.get('bot-synthetic'), model: 'owner-new-model' }) } })
    await f.start(); await f.settle()
    assert.equal(f.calls.filter(x => x.name === 'pty_send').length, 1)
    assert.equal(f.calls.filter(x => x.name === 'pty_close').length, 0)
  }
})

test('a rate limit without account evidence does not use the built-in capacity selection', async t => {
  const f = await fixture(t)
  await f.start()
  await f.settle()
  assert.equal(f.calls.filter(x => x.name === 'pty_send').length, 1)
  assert.equal(f.calls.filter(x => x.name === 'agent_launch').length, 0)
})

test('unbound, nonterminal, legacy and mismatched input failures never authorize recovery', async () => {
  const receipt = { mode: 'agent_dispatch', session_id: 'original', launch_id: 'a'.repeat(32), vendor: 'claude', event_cursor: 1, input_id: 'b'.repeat(32) }
  const result = observation(receipt)
  assert.equal(recoverableTurnFailure(receipt, result).execution, 'unknown')
  for (const changed of [{ failure: undefined }, { failure: { ...result.failure, terminal: false } },
    { failure: { ...result.failure, boundary: null } }, { input_id: 'c'.repeat(32) }, { launch_id: 'c'.repeat(32) },
    { failure: { ...result.failure, boundary: { ...result.failure.boundary, event_cursor: 2 } } }])
    assert.equal(recoverableTurnFailure(receipt, { ...result, ...changed }), null)
  assert.equal(recoverableTurnFailure({ ...receipt, mode: 'agent_steer' }, result), null)
  const recovery = new CapacityContinuation({})
  recovery.failed({ deliveryId: 'untrusted\ntext', failure: result.failure })
  assert.equal(recovery.pending.size, 0)
})

test('a limit on the 1st account starts a new seat on the 2nd (old seat left) before any harness switch', async t => {
  const home = await mkdtemp(join(tmpdir(), 'capacity-accounts-')); t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.claude/projects'), { recursive: true })
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  t.after(() => accounts.close())
  await accounts.prepare('claude', '2nd')
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  await mkdir(join(home, '.bellteam-accounts/claude/1st'), { recursive: true })
  await writeFile(join(home, '.bellteam-accounts/claude/1st/oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  let reads = 0
  const rateLimitFallback = async () => {
    reads++
    return { revision: randomUUID(), patterns: [{ steps: [
      { harness: 'claude', model: 'fable' }, { harness: 'codex', model: 'gpt-6.2-sol' },
    ] }] }
  }
  const f = await fixture(t, { accounts, rateLimitFallback, changeFailure: result => ({ ...result, outcome: 'rate_limited',
    rate_limit: "You've hit your weekly limit", error: "You've hit your weekly limit" }) })
  // Only the fixture's first seat runs; the move names the new seat and the continuation's delivery launches it.
  f.transport.isRunning = async bot => f.bots.get(bot.id).session === 'bot-synthetic'
  await accounts.setSeat(f.bot.id, '1st')
  await f.transport.accountReview
  await f.start(); await f.settle(); await sent(f, 2)
  // The move only names the new seat (no launch beside the idle old one); the continuation's delivery goes to the new name,
  // where Aiterm launches it (the fixture's pty_send answers for any name).
  assert.equal(f.calls.some(x => x.name === 'agent_launch'), false, 'no seat launched by the move')
  assert.equal(f.calls.some(x => x.name === 'pty_close'), false, 'the old seat is left as it is')
  assert.match(f.bots.get(f.bot.id).session, /^bot-synthetic-2nd-[0-9a-z]+$/u)
  assert.equal(f.bots.get(f.bot.id).harness, 'claude', 'same harness and model: only the account changed')
  const sends = f.calls.filter(x => x.name === 'pty_send')
  assert.equal(sends[1].args.session_id, f.bots.get(f.bot.id).session)
  assert.match(sends[1].args.text, /2ndアカウント/)
  // The continuation re-inputs the delivery text that hit the limit, once (capacity-continuation.md "Continuation with the original text").
  assert.match(sends[1].args.text, /利用上限で、この依頼の途中で止まりました/)
  assert.equal(sends[1].args.text.split('ORIGINAL_PRIVATE_BODY').length - 1, 1)
  assert.equal(accounts.seatSlot(f.bot.id), '2nd')
  assert.equal(reads, 0, 'a usable Claude slot takes priority over the configured target')
  assert.deepEqual(accounts.limitFor('claude', '1st', 'fable').map(x => [x.scope, x.resetAt]), [['all', null]])
  assert.deepEqual(f.transport.seatAccount(f.bot.id), { harness: 'claude', slot: '2nd', preferredSlot: '1st' })
})

// Production 2026-11-09 07:37 JST: the Fable limit came without Aiterm's terminal-failure proof and nothing moved.
test('an account limit without the terminal-failure proof still resumes on the 2nd and sends the continuation, never another harness', async t => {
  const home = await mkdtemp(join(tmpdir(), 'capacity-accounts-noproof-')); t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.claude/projects'), { recursive: true })
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  t.after(() => accounts.close())
  await accounts.prepare('claude', '2nd')
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  const f = await fixture(t, { accounts, changeFailure: x => ({ ...x, outcome: 'rate_limited',
    rate_limit: "You're out of usage credits. Run /usage-credits to keep using Fable 5.1 or /model to switch models.",
    failure: { ...x.failure, terminal: false } }) })
  f.transport.isRunning = async bot => f.bots.get(bot.id).session === 'bot-synthetic'
  await f.start(); await f.settle(); await sent(f, 2)
  assert.equal(f.calls.some(x => x.name === 'agent_launch'), false, 'no seat launched by the move')
  const sends = f.calls.filter(x => x.name === 'pty_send')
  assert.equal(sends[1].args.session_id, f.bots.get(f.bot.id).session)
  assert.match(sends[1].args.text, /2ndアカウント/)
  assert.equal(f.bots.get(f.bot.id).harness, 'claude')
  assert.equal(accounts.seatSlot(f.bot.id), '2nd')
})

async function sharedQuotaFallback(t, target, nativeHarness, provider = 'codex') {
  const home = await mkdtemp(join(tmpdir(), 'shared-fallback-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let recovered = false
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'),
    readUsage: async root => recovered && root === join(home, '.claude') ? [{ scope: 'fable', percent: 0 }] : [], log: () => {} })
  for (const slot of ['1st', '2nd']) {
    const root = join(home, '.bellteam-accounts', 'claude', slot)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  }
  const model = 'fable'
  const first = { harness: provider, model: 'configured-first' }
  const second = { harness: target, reasoningEffort: 'low', model: 'configured-next' }
  // An omitted home effort is a wildcard.
  const record = { revision: randomUUID(), patterns: [{ steps: [{ harness: 'claude', model }, first, first, second, second] }] }
  const vendorSessionId = 'native-first'
  const retryDate = new Date(Date.now() + 3_600_000)
  const retryAt = retryDate.toISOString().replace(/:\d\d\.\d{3}Z$/, ':00.000Z')
  const retryText = retryDate.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
  const evidence = (receipt, vendorId) => {
    const bound = observation(receipt), turn = `turn-${receipt.event_cursor}`
    return { ...bound, vendor_session_id: vendorId, turn_id: turn,
      failure: { ...bound.failure, boundary: { ...bound.failure.boundary, turn_id: turn } },
      ...(provider === 'codex'
        ? { outcome: 'rate_limited', rate_limit: 'Usage limit reached. Please try again at ' + retryText.replace(/, (\d{1,2}:)/, ' $1') + ' UTC.', error_kind: null,
            quota_exhaustion: { source: 'codex_rollout' } }
        : { outcome: 'error', error_kind: 'acp_error',
            quota_exhaustion: { source: 'grok_acp', reason: 'subscription:free-usage-exhausted' } }) }
  }
  const overlap = provider === 'grok'
  const held = Promise.withResolvers()
  const following = Promise.withResolvers()
  const advanceInput = overlap ? 6 : 4
  const f = await fixture(t, { accounts, rateLimitFallback: async () => record, launchOnDemand: true,
    waitResult: async (n, receipt) => {
      if (n === 1) return { ...observation(receipt), outcome: 'rate_limited', rate_limit: "You've hit your Fable limit" }
      if (n === 2 || n === advanceInput) return evidence(receipt, vendorSessionId)
      if (overlap && n === 4) {
        following.resolve()
        await held.promise
        return evidence(receipt, vendorSessionId)
      }
      if (n === 3) return evidence(receipt, 'another-native-session')
      if (n === advanceInput + 1) return { ...observation(receipt), error_kind: 'rate_limit_exceeded' }
      return { outcome: 'done', turn_id: `turn-${n}` }
    } })
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model, text: "You've hit your Fable limit" })
  await accounts.setSeat(f.bot.id, '2nd')
  await f.start()
  await f.settle()
  const planSession = f.bots.get(f.bot.id).session
  assert.match(planSession, /^bot-synthetic-1st-fallback[0-9a-f]{32}$/u)
  const launches = () => f.calls.filter(x => x.name === 'agent_launch')
  assert.deepEqual(launches().map(x => [x.args.model, x.args.reasoning_effort, x.login]), [[first.model, undefined, null]])
  assert.equal(f.bots.get(f.bot.id).session, planSession, 'unbound CLI evidence leaves the fallback selected')
  const raw = JSON.parse(await readFile(join(f.root, 'launches.json'), 'utf8'))
  assert.equal(raw.launches[planSession].fallback.index, 1)
  // An edit to shared settings cannot restart the already active incident.
  record.patterns = []
  const boundHarness = provider === 'codex' && target === 'cursor' ? 'codex-cli' : `${provider}-machine`
  f.bindMachine(planSession, boundHarness, vendorSessionId)
  await f.start()
  await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, planSession, 'a different native session cannot move the pointer')
  if (overlap) {
    const firstInput = f.start()
    await following.promise
    try { await f.start() } finally { held.resolve() }
    await firstInput
    await f.settle()
    assert.equal(f.bots.get(f.bot.id).session, planSession, 'overlapping inputs cannot authorize advancement')
  }
  await f.start()
  await f.settle()
  const nextSession = f.bots.get(f.bot.id).session
  const providerRows = accounts.limitFor(provider, '1st', first.model)
  assert.equal(providerRows.length, 1)
  const skipForAnother = await f.transport.fallbackSkip({ ...f.bot, id: 'bot-another' }, [first, second])
  assert.equal(skipForAnother(first), true)
  if (provider === 'codex') assert.equal(providerRows[0].resetAt, retryAt)
  if (target === provider) {
    assert.doesNotMatch(nextSession, /-1st-fallback[0-9a-f]{32}$/u, 'the exhausted pointer returns home')
    assert.deepEqual(launches().map(x => x.args.model), [first.model], 'a second model on the same exhausted account stays uncalled')
    await assert.rejects(() => f.transport.dispatch(f.bots.get(f.bot.id), 'blocked', []), { code: 'BOT_RATE_LIMIT_WAIT' })
    return
  }
  assert.notEqual(nextSession, planSession)
  assert.equal(f.calls.filter(x => x.accepted).at(-1).args.session_id, nextSession, 'the continuation wakes the next seat immediately')
  await f.start()
  await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, nextSession, 'an ordinary throttle does not change the selection')
  assert.equal(launches().at(-1).args.harness, nativeHarness)
  assert.deepEqual(launches().map(x => [x.args.model, x.args.reasoning_effort, x.login]), [
    [first.model, undefined, null], [second.model, 'low', target === 'claude' ? '1st' : null],
  ])
  const sentInputs = f.calls.filter(x => x.name === 'pty_send' && x.accepted)
  // The account recovery's continuation and the fallback step's: each limit end carries its own key.
  assert.equal(sentInputs.filter(x => /継続キー/.test(x.args.text)).length, 2)
  assert.equal(sentInputs.length, advanceInput + 2, 'each original or continuation input is accepted once')
  recovered = true
  await accounts.rereadLimits()
  await f.settle()
  await f.start()
  await f.settle()
  assert.equal(launches().at(-1).args.model, model)
  assert.equal(launches().at(-1).login, '1st')
  const saved = f.bots.get(f.bot.id)
  assert.deepEqual([saved.harness, saved.model, saved.reasoningEffort, saved.fastMode], ['claude', model, 'high', false])
}

for (const [target, nativeHarness] of [
  ['claude', 'claude-machine'], ['codex', 'codex-machine'], ['grok', 'grok-machine'],
  ['cursor', 'cursor-machine'], ['antigravity', 'antigravity-machine'],
]) {
  test(`shared quota fallback keeps the home, advances to configured ${target}, and returns after recovery`,
    t => sharedQuotaFallback(t, target, nativeHarness))
}

test('a bound Grok ACP free-allowance error advances the shared fallback', t =>
  sharedQuotaFallback(t, 'codex', 'codex-machine', 'grok'))

for (const [seat, source, group] of [
  ['cursor-cli', 'cursor_transcript', 'Other Models'],
  ['cursor-machine', 'cursor_acp', 'Other Models'],
  ['cursor-machine', 'cursor_acp', undefined],
]) {
  test(`bound ${source} quota records ${group ?? 'the account'} and selects the fallback`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'cursor-shared-quota-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), log: () => {} })
    const cursor = { harness: 'cursor', model: 'claude-sonnet-4-5' }
    const codex = { harness: 'codex', model: 'gpt-6.2-sol' }
    const steps = [cursor, codex]
    const vendorSessionId = 'cursor-native'
    const f = await fixture(t, { accounts, launchOnDemand: true, home: { bot: cursor, seat, vendorSessionId },
      rateLimitFallback: async () => ({ patterns: [{ steps }] }),
      waitResult: async (n, receipt) => {
        if (n !== 1) return { outcome: 'done', turn_id: 'next' }
        const result = observation(receipt)
        return { ...result, outcome: 'rate_limited', error_kind: null, vendor_session_id: vendorSessionId, turn_id: 'cursor:1',
          quota_exhaustion: { source, ...(group ? { group } : {}) },
          failure: { ...result.failure, boundary: { ...result.failure.boundary, turn_id: 'cursor:1' } } }
      } })
    await f.start(); await f.settle()
    const scope = group ? 'other_models:' + cursor.model : 'all'
    assert.deepEqual(accounts.limitFor('cursor', '1st', cursor.model).map(row => row.scope), [scope])
    assert.deepEqual(accounts.limitFor('cursor', '1st', 'composer-2').map(row => row.scope), group ? [] : ['all'])
    const other = { ...cursor, id: 'bot-another' }
    const fallback = await f.transport.accountFallback(other)
    assert.deepEqual(fallback.steps[fallback.index], codex)
    assert.deepEqual(f.transport.seatFallback(f.bot.id), { ...codex, reasoningEffort: null })
  })
}

test('reflecting an upstream reset leaves running work on its seat and restores the selected Claude slot for ordinary delivery', async t => {
  const home = await mkdtemp(join(tmpdir(), 'shared-fallback-owner-reset-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  for (const slot of ['1st', '2nd']) {
    const root = join(home, '.bellteam-accounts', 'claude', slot)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
    await accounts.recordLimit({ harness: 'claude', slot, model: 'fable', text: "You've hit your weekly limit" })
  }
  const running = Promise.withResolvers(), finish = Promise.withResolvers()
  const rateLimitFallback = async () => ({ patterns: [{ steps: [
    { harness: 'claude', model: 'fable' }, { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' },
  ] }] })
  const f = await fixture(t, { accounts, rateLimitFallback, failures: 0, launchOnDemand: true,
    waitResult: async n => { if (n === 1) { running.resolve(); await finish.promise } return { outcome: 'done', turn_id: `turn-${n}` } } })
  const delivery = f.start()
  await running.promise
  const temporary = f.bots.get(f.bot.id).session
  try {
    const [{ scope, limitId }] = (await accounts.list()).harnesses[0].slots[0].limits
    assert.deepEqual((await accounts.resetLimits('1st', [{ scope, limitId }])).clearedScopes, ['all'])
    await f.transport.accountReview
    assert.equal(f.bots.get(f.bot.id).session, temporary)
    assert.equal(accounts.limitFor('claude', '2nd', 'fable').length, 1)
    assert.equal(f.calls.some(call => call.name === 'agent_stop' || call.name === 'pty_close'), false)
  } finally { finish.resolve() }
  await delivery
  await f.settle()
  await f.start()
  await f.settle()
  const launches = f.calls.filter(call => call.name === 'agent_launch')
  assert.deepEqual(launches.map(call => [call.args.model, call.login]), [['claude-sonnet-5-5-medium', null], ['fable', '1st']])
  assert.equal(f.calls.filter(call => call.accepted).length, 2)
})

test('updating the saved fallback order moves an active temporary fallback seat on the next idle delivery without interrupting a running turn', async t => {
  const home = await mkdtemp(join(tmpdir(), 'shared-fallback-reorder-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  t.after(() => accounts.close())
  for (const slot of ['1st', '2nd']) {
    const root = join(home, '.bellteam-accounts', 'claude', slot)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  }
  const model = 'fable'
  const record = { revision: randomUUID(), patterns: [{ steps: [
    { harness: 'claude', model },
    { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' },
  ] }] }
  const f = await fixture(t, { accounts, rateLimitFallback: async () => record, launchOnDemand: true,
    waitResult: async (n, receipt) => n === 1
      ? { ...observation(receipt), outcome: 'rate_limited', rate_limit: "You've hit your Fable limit" }
      : { outcome: 'done', turn_id: `turn-${n}` } })
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model, text: "You've hit your Fable limit" })
  await accounts.setSeat(f.bot.id, '2nd')
  await f.start()
  await f.settle()
  const agySession = f.bots.get(f.bot.id).session
  assert.match(agySession, /^bot-synthetic-1st-fallback[0-9a-f]{32}$/u)
  const launches = () => f.calls.filter(x => x.name === 'agent_launch')
  assert.deepEqual(launches().map(x => [x.args.harness, x.args.model]), [['antigravity-machine', 'claude-sonnet-5-5-medium']])

  // Unchanged settings keep the active temporary seat.
  await f.start()
  await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, agySession)
  assert.equal(launches().length, 1)

  // Reordering the saved pattern puts Codex first; background account review while idle keeps the active temporary seat
  // until the next normal delivery at an idle boundary moves to Codex.
  record.revision = randomUUID()
  record.patterns = [{ steps: [
    { harness: 'claude', model },
    { harness: 'codex', model: 'gpt-6.2-sol' },
    { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' },
  ] }]
  await f.transport.reviewAccounts()
  await accounts.recordLimit({ harness: 'claude', slot: '2nd', model, text: "You've hit your Fable limit" })
  await f.transport.accountReview
  await f.transport.accountMoves.get(f.bot.id)
  assert.equal(f.bots.get(f.bot.id).session, agySession, 'background account review must not move the temporary seat before an ordinary delivery')
  assert.equal(launches().length, 1)

  const limitEnd = new Date(accounts.now() + 7_200_000).toISOString()
  const previousSends = f.calls.filter(call => call.accepted).length
  await f.recovery.resume(f.bots.get(f.bot.id), { limitEnd })
  await f.settle()
  const sends = f.calls.filter(call => call.accepted)
  assert.equal(sends.length, previousSends + 1)
  assert.equal(sends.at(-1).args.session_id, agySession, 'keyed recovery delivers once on the existing temporary seat')
  assert.doesNotMatch(sends.at(-1).args.text, /ORIGINAL_PRIVATE_BODY/)
  assert.equal(f.bots.get(f.bot.id).session, agySession)
  assert.equal(launches().length, 1)

  await f.start()
  await f.settle()
  const codexSession = f.bots.get(f.bot.id).session
  assert.notEqual(codexSession, agySession, 'updated fallback order moves the temporary seat pointer')
  assert.match(codexSession, /^bot-synthetic-1st-fallback[0-9a-f]{32}$/u)
  assert.deepEqual(launches().map(x => [x.args.harness, x.args.model]), [
    ['antigravity-machine', 'claude-sonnet-5-5-medium'],
    ['codex-machine', 'gpt-6.2-sol'],
  ])
  const saved = f.bots.get(f.bot.id)
  assert.deepEqual([saved.harness, saved.model, saved.reasoningEffort, saved.fastMode], ['claude', model, 'high', false])
})

test('bound Antigravity ACP third-party quota advances to next eligible step (skipping other third-party models, keeping Gemini/other harnesses) and rejects non-third-party/generic 429', async t => {
  const home = await mkdtemp(join(tmpdir(), 'shared-fallback-agy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  t.after(() => accounts.close())
  for (const slot of ['1st', '2nd']) {
    const root = join(home, '.bellteam-accounts', 'claude', slot)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  }
  const model = 'fable'
  const agyThirdParty1 = { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' }
  const agyThirdParty2 = { harness: 'antigravity', model: 'claude-opus-5-5-medium' }
  const agyGemini = { harness: 'antigravity', model: 'gemini-4-neon-medium' }
  const record = { revision: randomUUID(), patterns: [{ steps: [
    { harness: 'claude', model }, agyThirdParty1, agyThirdParty2, agyGemini,
  ] }] }
  const vendorSessionId = '3a503823-168b-4f96-8616-00715cc4a220'
  const resetAt = new Date(Date.now() + 3_600_000).toISOString()
  const agyQuota = (receipt, vendorId, overrides = {}) => {
    const bound = observation(receipt), turn = `turn-${receipt.event_cursor}`
    return {
      ...bound, outcome: 'rate_limited', rate_limit: 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 159h43m9s.',
      reset_at: resetAt, error: null, error_kind: null, vendor_session_id: vendorId, turn_id: turn,
      quota_exhaustion: { source: 'antigravity_acp', group: 'third_party', reason: 'third_party_quota_reached' },
      failure: { ...bound.failure, boundary: { ...bound.failure.boundary, turn_id: turn } },
      ...overrides,
    }
  }
  const f = await fixture(t, { accounts, rateLimitFallback: async () => record, launchOnDemand: true,
    waitResult: async (n, receipt) => {
      if (n === 1) return { ...observation(receipt), outcome: 'rate_limited', rate_limit: "You've hit your Fable limit" }
      // Non-third-party group (Gemini) and generic 429 error must never advance.
      if (n === 2) return agyQuota(receipt, vendorSessionId, { quota_exhaustion: { source: 'antigravity_acp', group: 'gemini', reason: 'third_party_quota_reached' } })
      if (n === 3) return agyQuota(receipt, vendorSessionId, { outcome: 'error', error: 'HTTP 429', error_kind: 'rate_limit_exceeded', quota_exhaustion: undefined })
      // Mismatched native session must never advance.
      if (n === 4) return agyQuota(receipt, 'other-vendor-session')
      // Exact bound third-party quota advances past agyThirdParty2 directly to agyGemini.
      if (n === 5) return agyQuota(receipt, vendorSessionId)
      return { outcome: 'done', turn_id: `turn-${n}` }
    } })
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model, text: "You've hit your Fable limit" })
  await accounts.setSeat(f.bot.id, '2nd')
  await f.start(); await f.settle()
  const agySession = f.bots.get(f.bot.id).session
  assert.match(agySession, /^bot-synthetic-1st-fallback[0-9a-f]{32}$/u)
  f.bindMachine(agySession, 'antigravity-machine', vendorSessionId)

  // n=1 triggered continuation (n=2: gemini group, did not advance).
  // n=3 (generic 429) and n=4 (wrong vendor_session_id): neither may advance.
  for (let i = 0; i < 2; i++) {
    await f.start(); await f.settle()
    assert.equal(f.bots.get(f.bot.id).session, agySession, `attempt ${i + 3} must not advance`)
  }
  assert.deepEqual(accounts.limitFor('antigravity', '1st', agyThirdParty1.model), [], 'unbound errors do not record quotas')
  // n=5: matched Antigravity third-party quota sends one new continuation to the next seat.
  await f.start(); await f.settle()
  const nextSession = f.bots.get(f.bot.id).session
  assert.notEqual(nextSession, agySession, 'matched third-party quota advances to next eligible step')
  const launches = () => f.calls.filter(x => x.name === 'agent_launch')
  assert.equal(f.calls.filter(call => call.accepted).length, 6, 'quota handling sends exactly one continuation')
  assert.equal(launches().length, 2, 'the continuation launches the next seat')

  const rows = accounts.limitFor('antigravity', '1st', agyThirdParty2.model)
  assert.deepEqual(rows.map(row => [row.scope, row.resetAt, row.resetSource]), [['third_party', resetAt, 'provider']])
  assert.deepEqual(accounts.limitFor('antigravity', '1st', agyGemini.model), [])

  // The next ordinary delivery reuses agyGemini (skipping agyThirdParty2).
  await f.start(); await f.settle()
  assert.deepEqual(launches().map(x => [x.args.harness, x.args.model]), [
    ['antigravity-machine', 'claude-sonnet-5-5-medium'],
    ['antigravity-machine', 'gemini-4-neon-medium'],
  ])
  const saved = f.bots.get(f.bot.id)
  assert.deepEqual([saved.harness, saved.model, saved.reasoningEffort, saved.fastMode], ['claude', model, 'high', false])
})

test('bound Antigravity individual quota is recorded for the account: the home moves to its fallback, every other Bot of the account goes straight there, the Owner reset sends them home', async t => {
  const vendorSessionId = '3a503823-168b-4f96-8616-00715cc4a220'
  const resetAt = new Date(Date.now() + 3_600_000).toISOString()
  const home = await mkdtemp(join(tmpdir(), 'capacity-agy-')); t.after(() => rm(home, { recursive: true, force: true }))
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {} })
  t.after(() => accounts.close())
  const quota = (receipt, overrides = {}) => {
    const bound = observation(receipt), turn = `turn-${receipt.event_cursor}`
    return { ...bound, outcome: 'rate_limited', rate_limit: '⚠ Individual quota reached. Resets in 1h14m15s.', reset_at: resetAt, error: null, error_kind: null,
      vendor_session_id: vendorSessionId, turn_id: turn, quota_exhaustion: { source: 'antigravity_acp', group: 'individual', reason: 'individual_quota_reached' },
      failure: { ...bound.failure, boundary: { ...bound.failure.boundary, turn_id: turn } }, ...overrides }
  }
  const record = { revision: randomUUID(), patterns: [{ steps: [
    { harness: 'antigravity', model: 'gemini-4-neon-medium' }, { harness: 'claude', model: 'opus', reasoningEffort: 'medium' },
  ] }] }
  const f = await fixture(t, { accounts, launchOnDemand: true, rateLimitFallback: async () => record,
    home: { bot: { harness: 'antigravity', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' }, seat: 'antigravity-machine', vendorSessionId },
    waitResult: async (n, receipt) => n === 1 ? quota(receipt) : { outcome: 'done', turn_id: `turn-${n}` } })
  const sends = () => f.calls.filter(x => x.name === 'pty_send' && x.accepted)
  const launches = () => f.calls.filter(x => x.name === 'agent_launch')
  const changes = []
  const emit = f.transport.activity.emitChange.bind(f.transport.activity)
  f.transport.activity.emitChange = change => { changes.push(change); return emit(change) }
  assert.equal(f.transport.seatFallback(f.bot.id), null)
  await f.start(); await f.settle()
  const fallback = f.bots.get(f.bot.id).session
  assert.match(fallback, /^bot-synthetic-1st-fallback[0-9a-f]{32}$/u)
  assert.deepEqual(f.transport.seatFallback(f.bot.id), { harness: 'claude', model: 'opus', reasoningEffort: 'medium' })
  assert.ok(changes.some(change => change.topics.includes('bots') && change.botIds.includes(f.bot.id)), 'the move tells clients to re-read the member')
  // The limit is one registry row of the account, with the provider's own reset time.
  const rows = accounts.limitFor('antigravity', '1st', null)
  assert.deepEqual(rows.map(row => [row.scope, row.resetAt, row.resetSource]), [['all', resetAt, 'provider']])
  const listed = (await accounts.list()).harnesses.find(item => item.harness === 'antigravity')
  assert.deepEqual(listed.slots.map(slot => [slot.slot, slot.limits.map(limit => limit.limitId)]), [['1st', [rows[0].limitId]]])
  // One continuation message: the delivery text again, once, with the one-line reason and the key of the recorded cut.
  assert.equal(sends().length, 2)
  assert.match(sends()[1].args.text, /利用上限で、この依頼の途中で止まりました/)
  assert.equal(sends()[1].args.text.split('ORIGINAL_PRIVATE_BODY').length - 1, 1)
  assert.match(sends()[1].args.text, new RegExp(`継続キー: ${accounts.cut(f.bot.id).at}`))
  assert.deepEqual(launches().map(x => x.args.harness), ['claude-machine'])
  const saved = f.bots.get(f.bot.id)
  assert.deepEqual([saved.harness, saved.model, saved.reasoningEffort], ['antigravity', 'gemini-4-neon-medium', 'medium'])
  // Another Bot of the same account never calls the home: its delivery is routed to the fallback by the registry alone.
  const other = { ...f.bot, id: 'bot-other', session: 'bot-other' }
  const plan = await f.transport.accountFallback(other)
  assert.equal(plan.steps[plan.index].harness, 'claude')
  // A Claude-home Bot skips the Antigravity step of its pattern while the account is limited.
  const claudePlan = await f.transport.accountFallback({ ...f.bot, id: 'bot-claude', harness: 'claude', model: 'fable', reasoningEffort: null })
  assert.equal(claudePlan, null, 'not both Claude slots limited: no fallback at all')
  // Before the reset the next delivery stays on the fallback seat.
  await f.start(); await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, fallback)
  // The Owner saves another fallback step (effort high): the next delivery moves the running fallback seat to it.
  record.patterns[0].steps[1] = { harness: 'claude', model: 'opus', reasoningEffort: 'high' }
  await f.start(); await f.settle()
  assert.notEqual(f.bots.get(f.bot.id).session, fallback)
  assert.deepEqual(f.transport.seatFallback(f.bot.id), { harness: 'claude', model: 'opus', reasoningEffort: 'high' })
  // The Owner clears the limit (one public clear): the next delivery goes home.
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope: 'all', limitId: rows[0].limitId }], 'antigravity')).clearedScopes, ['all'])
  assert.deepEqual(accounts.limitFor('antigravity', '1st', null), [])
  assert.equal(await f.transport.accountFallback(other), null)
  await f.start(); await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, 'bot-synthetic')
  assert.equal(sends().at(-1).args.session_id, 'bot-synthetic')
  assert.equal(f.transport.seatFallback(f.bot.id), null)
})

test('configured quota continuation crosses three fallback seats and sends nothing on exhaustion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-chain-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const accounts = new HarnessAccounts({ home: root, statePath: join(root, 'accounts.json'), log: () => {} })
  const steps = [
    { harness: 'antigravity', model: 'gemini-4-neon-medium' },
    { harness: 'grok', model: 'grok-model' },
    { harness: 'codex', model: 'codex-model' },
    { harness: 'cursor', model: 'cursor-model' },
  ]
  const resetAt = new Date(Date.now() + 3_600_000).toISOString()
  const vendorSessionId = 'bound-vendor-session'
  const quotas = {
    antigravity: { source: 'antigravity_acp', group: 'individual', reason: 'individual_quota_reached' },
    grok: { source: 'grok_acp', reason: 'subscription:free-usage-exhausted' },
    codex: { source: 'codex_rollout' },
    cursor: { source: 'cursor_acp' },
  }
  const f = await fixture(t, { accounts, launchOnDemand: true, rateLimitFallback: async () => ({ patterns: [{ steps }] }),
    home: { bot: steps[0], seat: 'antigravity-machine', vendorSessionId, launchedVendorSessionId: vendorSessionId },
    waitResult: (n, receipt) => {
      if (n > steps.length) return { outcome: 'done', turn_id: `turn-${n}` }
      const result = observation(receipt)
      return { ...result, vendor_session_id: vendorSessionId, reset_at: resetAt, error_kind: null,
        outcome: receipt.vendor === 'grok' ? 'error' : 'rate_limited', quota_exhaustion: quotas[receipt.vendor],
        turn_id: `turn-${n}`, failure: { ...result.failure, boundary: { ...result.failure.boundary, turn_id: `turn-${n}` } } }
    } })
  const receipts = new DurableMessageReceipts({ root, bots: f.bots,
    dispatch: ({ record, queue, callbacks }) => f.transport.notify(f.bots.get(record.target), record.message, {
      queue, onStatus: callbacks.onStatus,
    }) })
  const send = t.mock.method(receipts, 'sendmessage')
  const resume = t.mock.method(f.recovery, 'resume')
  f.recovery.messenger = receipts
  await f.start()
  for (let i = 1; i < steps.length; i++) {
    await f.settle()
    const queued = await receipts.pending()
    assert.equal(queued.length, 1, 'one continuation per completed quota failure')
    assert.equal(queued[0].message.split('ORIGINAL_PRIVATE_BODY').length, 2)
    assert.equal((await receipts.dispatchSaved(queued[0].delivery_id)).dispatched, true)
  }
  await f.settle()
  assert.equal(f.bots.get(f.bot.id).session, f.bot.id)
  assert.equal(send.mock.callCount(), steps.length - 1, 'exhaustion sends zero new messages')
  assert.equal(resume.mock.callCount(), steps.length - 1, 'exhaustion makes zero new resume calls')
  assert.deepEqual(await receipts.pending(), [])
  assert.deepEqual(f.calls.filter(x => x.name === 'agent_launch').map(x => x.args.harness), ['grok-machine', 'codex-machine', 'cursor-machine'])
  assert.equal(f.calls.filter(x => x.accepted).length, steps.length)
})

test('Antigravity individual quota with another vendor session or no saved fallback keeps the home seat', async t => {
  const vendorSessionId = '3a503823-168b-4f96-8616-00715cc4a220'
  const quota = (receipt, vendor) => {
    const bound = observation(receipt), turn = `turn-${receipt.event_cursor}`
    return { ...bound, outcome: 'rate_limited', rate_limit: 'Individual quota reached', reset_at: null, error: null, error_kind: null,
      vendor_session_id: vendor, turn_id: turn, quota_exhaustion: { source: 'antigravity_acp', group: 'individual', reason: 'individual_quota_reached' },
      failure: { ...bound.failure, boundary: { ...bound.failure.boundary, turn_id: turn } } }
  }
  const home = { bot: { harness: 'antigravity', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' }, seat: 'antigravity-machine', vendorSessionId }
  for (const [vendor, record] of [['other-vendor-session', { revision: randomUUID(), patterns: [{ steps: [
    { harness: 'antigravity', model: 'gemini-4-neon-medium' }, { harness: 'claude', model: 'opus' }] }] }], [vendorSessionId, { revision: randomUUID(), patterns: [] }]]) {
    const accountsHome = await mkdtemp(join(tmpdir(), 'capacity-agy-')); t.after(() => rm(accountsHome, { recursive: true, force: true }))
    const accounts = new HarnessAccounts({ home: accountsHome, statePath: join(accountsHome, 'accounts.json'), readUsage: async () => [], log: () => {} })
    t.after(() => accounts.close())
    const f = await fixture(t, { accounts, launchOnDemand: true, rateLimitFallback: async () => record, home,
      waitResult: async (n, receipt) => quota(receipt, vendor) })
    await f.start(); await f.settle()
    assert.equal(f.bots.get(f.bot.id).session, 'bot-synthetic')
    // Unbound evidence records nothing; with no saved pattern the true limit is recorded but the Bot stays home.
    assert.equal(accounts.limitFor('antigravity', '1st', null).length, vendor === 'other-vendor-session' ? 0 : 1)
    assert.equal(f.calls.filter(x => x.name === 'pty_send' && x.accepted).length, 1)
  }
})

test('the re-input names its sender, quotes the text once, and never carries a continuation key of its own text', async () => {
  const sent = []
  const recovery = new CapacityContinuation({ bots: new Map(), administration: {}, messenger: { sendmessage: async value => { sent.push(value); return { delivery_id: 'd2' } } },
    models: {}, harnessAuth: {}, assertEnabled() {} })
  const botId = 'bot-quote'
  recovery.states.set(botId, { attempted: new Set(), sent: 0, deliveryId: 'd1', origin: 'd1',
    original: { text: '前の依頼です（継続キー: 2026-12-04T00:00:00.000Z）本文', from: 'bot-sender', fromName: '送り主' } })
  await recovery.resume({ id: botId }, { slot: null, deliveryId: 'd1', limitEnd: '2026-12-04T01:00:00.000Z' })
  const text = sent[0].message
  assert.match(text, /^前の席は利用上限で、この依頼の途中で止まりました。一時的に利用できるAIの席で/u)
  assert.match(text, /送信者: 送り主\n\n前の依頼です本文/u)
  assert.equal(continuationKeyOf(text), '2026-12-04T01:00:00.000Z', 'only the engine key counts')
  assert.equal(text.split('継続キー').length - 1, 1)
  // No kept text: the fixed message of before.
  recovery.states.set(botId, { attempted: new Set(), sent: 0, deliveryId: 'd1', origin: 'd1', original: null })
  await recovery.resume({ id: botId }, { slot: '2nd', deliveryId: 'd1' })
  assert.match(sent[1].message, /^利用上限かログイン切れで止まっていた前の処理を、同じAIの2ndアカウントの席で続けてください。/u)
})

for (const homeHarness of ['claude', 'cursor']) {
  test(`${homeHarness} home: a recovered earlier fallback waits for the active turn, then moves at idle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'recover-earlier-fallback-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const accounts = new HarnessAccounts({ home: root, statePath: join(root, 'accounts.json'), readUsage: async () => [], log: () => {} })
    const home = { harness: homeHarness, model: homeHarness === 'claude' ? 'fable' : 'claude-sonnet-4-5' }
    const higher = { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' }
    const lower = { harness: 'codex', model: 'gpt-6.2-sol' }
    const steps = [home, higher, lower]
    if (homeHarness === 'claude') {
      const login = join(root, '.bellteam-accounts', 'claude', '1st')
      await mkdir(login, { recursive: true })
      await writeFile(join(login, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
    }
    await accounts.recordLimit({ ...home, slot: '1st', text: "You've hit your weekly limit" })
    await accounts.recordLimit({ ...higher, slot: '1st', quotaGroup: 'individual' })
    const started = Promise.withResolvers(), finished = Promise.withResolvers()
    const f = await fixture(t, { accounts, home: { bot: home, seat: `${homeHarness}-machine` }, launchOnDemand: true,
      failures: 0, rateLimitFallback: async () => ({ patterns: [{ steps }] }),
      waitResult: async n => {
        if (n === 1) { started.resolve(); await finished.promise }
        return { outcome: 'done', turn_id: `turn-${n}` }
      } })
    t.after(() => finished.resolve())
    await f.start()
    await started.promise
    const lowerSession = f.bots.get(f.bot.id).session
    const launches = () => f.calls.filter(call => call.name === 'agent_launch').map(call => call.args.model)
    assert.deepEqual(launches(), [lower.model])
    try {
      const [{ scope, limitId }] = (await accounts.list()).harnesses.find(row => row.harness === higher.harness).slots[0].limits
      assert.deepEqual((await accounts.resetLimits('1st', [{ scope, limitId }], higher.harness)).clearedScopes, ['all'])
      await f.transport.accountReview
      assert.equal(f.bots.get(f.bot.id).session, lowerSession)
      assert.deepEqual(launches(), [lower.model])
      assert.equal(f.calls.some(call => ['agent_stop', 'pty_close'].includes(call.name)), false)
    } finally { finished.resolve() }

    await f.settle()
    assert.deepEqual(f.transport.seatFallback(f.bot.id), { ...higher, reasoningEffort: null })
    assert.notEqual(f.bots.get(f.bot.id).session, lowerSession)
    assert.deepEqual(launches(), [lower.model], 'the idle move reserves the next seat')
    await f.start()
    await f.settle()
    assert.deepEqual(launches(), [lower.model, higher.model])
    assert.equal(f.calls.filter(call => call.accepted).length, 2)
    assert.equal(f.calls.some(call => ['agent_stop', 'pty_close'].includes(call.name)), false)
  })
}
