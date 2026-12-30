import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { HarnessAccounts } from '../src/harness-accounts.mjs'

// harness-accounts.md "Known-limited hold": every usable Claude slot limited and no fallback step -> BOT_RATE_LIMIT_WAIT before any Aiterm call.
function setup({ limited }) {
  const calls = [], sent = [], reports = []
  const client = { call: async name => { calls.push(name); return {} } }
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, inputAt: () => null, freeSlot: async () => null,
    now: () => Date.now(), bothLimited: async () => Boolean(limited), knownLimit: async () => limited, renewDue: async () => false }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', model: 'sonnet', project: '/tmp' }
  const transport = new AitermTransport({ client, accounts, resolveBot: () => bot, reportError: report => reports.push(report) })
  transport.imageFiles = async () => []
  transport.accountFallback = async () => null
  transport.currentFallback = async () => null
  transport.ownerAccountDomain = async () => true
  transport.seatTargetChanged = async () => false
  transport.hibernatedOtherHarness = async () => false
  transport.sendToSession = async (session, message) => { sent.push([session, message]); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }
  transport.removeRetainedImages = async () => {}
  return { transport, bot, calls, sent, reports }
}

test('known-limited with no fallback: dispatch throws BOT_RATE_LIMIT_WAIT with resetAt and makes zero Aiterm calls', async () => {
  const resetAt = '2026-12-09T19:00:00.000Z'
  const { transport, bot, calls, sent } = setup({ limited: { resetAt } })
  await assert.rejects(() => transport.dispatch(bot, 'hello', []), error =>
    error.code === 'BOT_RATE_LIMIT_WAIT' && error.effect === 'not_started' && error.resetAt === resetAt)
  assert.deepEqual(calls, [])
  assert.deepEqual(sent, [])
  await transport.close()
})

test('known-limited submission passes the typed wait back without reporting a failure', async t => {
  const resetAt = '2026-12-09T19:00:00.000Z'
  const { transport, bot, calls, sent, reports } = setup({ limited: { resetAt } })
  t.after(() => transport.close())
  const statuses = []
  const pending = transport.submit(bot, 'hello', { onStatus: status => statuses.push(status) })
  const expected = { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt }
  await Promise.all([assert.rejects(pending.accepted, expected), assert.rejects(pending, expected)])
  assert.deepEqual(statuses, [])
  assert.deepEqual(reports, [])
  assert.equal(transport.activity.failed.has(bot.id), false)
  assert.deepEqual([calls, sent], [[], []])
})

test('not limited (a slot or the limit freed): the same dispatch sends', async () => {
  const { transport, bot, sent } = setup({ limited: null })
  await transport.dispatch(bot, 'hello', [])
  assert.deepEqual(sent, [['bot-a', 'hello']])
  await transport.close()
})

// Fallback hardening (stage2 s02): items 1-3 of the plan.
test('F59: a remote Bot reads accountOwner from the registry, only when something is limited', async t => {
  let reads = 0, opened = 0
  const { transport } = setup({ limited: null })
  t.after(() => transport.close())
  delete transport.ownerAccountDomain
  const bot = { id: 'bot-r', session: 'bot-r', harness: 'claude', model: 'sonnet', project: '/tmp', terminalId: 'mac' }
  transport.remoteSeats = { terminals: { connection: { target: async () => { opened++; return { accountOwner: 'owner' } } },
    registry: { get: async () => { reads++; return { accountOwner: 'owner' } } } } }
  assert.equal((await transport.fallbackSkip(bot, [{ harness: 'claude', model: 'opus' }]))({ harness: 'claude', model: 'opus' }), false)
  assert.equal(reads, 0, 'nothing limited: no registry read')
  assert.equal(await transport.ownerAccountDomain(bot), true)
  assert.deepEqual([reads, opened], [1, 0])
  delete transport.remoteSeats.terminals.registry
  assert.equal(await transport.ownerAccountDomain(bot), true)
  assert.equal(opened, 1, 'a parent without the registry port keeps the old read')
  transport.remoteSeats = null
})

function routing({ limitedModels = [], agyLimited = true, owner = true, current = null } = {}) {
  const records = []
  const future = new Date(Date.now() + 3600_000).toISOString()
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, now: () => Date.now(), freeSlot: async () => null,
    limitFor: (harness) => harness === 'antigravity' && agyLimited ? [{ resetAt: future }] : [],
    bothLimited: async model => limitedModels.includes(model), recordLimit: async entry => { records.push(entry) } }
  const claudeHome = { id: 'bot-a', session: 'bot-a', harness: 'claude', model: 'fable', project: '/tmp' }
  const agyHome = { id: 'bot-b', session: 'bot-b', harness: 'antigravity', model: 'agy-home', project: '/tmp' }
  const steps = home => [home, { harness: 'claude', model: 'opus' }, { harness: 'codex', model: 'gpt' }]
  const record = { patterns: [{ steps: [{ harness: 'claude', model: 'fable' }, { harness: 'antigravity', model: 'agy-a' }, { harness: 'codex', model: 'gpt' }] },
    { steps: steps({ harness: 'antigravity', model: 'agy-home' }) }] }
  const transport = new AitermTransport({ client: { call: async () => ({}) }, accounts, rateLimitFallback: async () => record })
  transport.ownerAccountDomain = async () => owner
  transport.currentFallback = async () => current
  return { transport, claudeHome, agyHome, records }
}

test('1: a running Antigravity fallback step moves on when its account becomes limited, without refreshOrder', async t => {
  const current = { home: { harness: 'claude', model: 'fable', reasoningEffort: null },
    steps: [{ harness: 'claude', model: 'fable' }, { harness: 'antigravity', model: 'agy-a' }, { harness: 'codex', model: 'gpt' }], index: 1 }
  const { transport, claudeHome } = routing({ current })
  t.after(() => transport.close())
  assert.equal((await transport.accountFallback(claudeHome)).index, 2)
})

test('2: an Antigravity-home member never falls into a Claude step whose slots are all limited', async t => {
  const limited = routing({ limitedModels: ['opus'] }), free = routing()
  t.after(() => Promise.all([limited.transport.close(), free.transport.close()]))
  assert.equal((await limited.transport.accountFallback(limited.agyHome)).index, 2)
  assert.equal((await free.transport.accountFallback(free.agyHome)).index, 1)
})

test('3: a non-owner terminal never routes by, or records into, the container Antigravity account', async t => {
  const { transport, agyHome, records } = routing({ owner: false })
  t.after(() => transport.close())
  assert.equal(await transport.accountFallback(agyHome), null)
  transport.isIdle = () => true
  assert.equal(await transport.startHomeFallback(agyHome, { session_id: 'bot-b', launch_id: 'x', quotaResetAt: null }), false)
  assert.deepEqual(records, [])
})

// Stage 3 (m01): three remaining holes.
test('a: the running fallback step is limited and no later step is usable: both routers return null (hold), never the limited step', async t => {
  const steps = [{ harness: 'claude', model: 'fable' }, { harness: 'antigravity', model: 'agy-a' }]
  const { transport, claudeHome, agyHome } = routing({ current: { home: { harness: 'claude', model: 'fable', reasoningEffort: null }, steps, index: 1 } })
  t.after(() => transport.close())
  assert.equal(await transport.accountFallback(claudeHome), null)
  transport.currentFallback = async () => ({ home: { harness: 'antigravity', model: 'agy-home', reasoningEffort: null },
    steps: [{ harness: 'antigravity', model: 'agy-home' }, { harness: 'claude', model: 'opus' }], index: 1 })
  transport.accounts.bothLimited = async model => model === 'opus'
  transport.rateLimitFallback = async () => ({ patterns: [{ steps: [{ harness: 'antigravity', model: 'agy-home' }, { harness: 'claude', model: 'opus' }] }] })
  assert.equal(await transport.homeAccountFallback(agyHome), null)
})

test('b: an Antigravity-home member with its account limited and no fallback holds with zero Aiterm calls', async () => {
  const resetAt = new Date(Date.now() + 3600_000).toISOString()
  const { transport, bot, calls, sent } = setup({ limited: null })
  bot.harness = 'antigravity'; bot.model = 'agy-home'
  transport.accounts.now = () => Date.now()
  transport.accounts.limitFor = () => [{ resetAt }]
  await assert.rejects(() => transport.dispatch(bot, 'hello', []), error =>
    error.code === 'BOT_RATE_LIMIT_WAIT' && error.effect === 'not_started' && error.resetAt === resetAt)
  assert.deepEqual([calls, sent], [[], []])
  await transport.close()
})

test('c: resetAt is the earliest across the home harness and the limited fallback steps', async t => {
  const at = ms => new Date(Date.now() + ms).toISOString()
  const { transport, agyHome } = routing()
  t.after(() => transport.close())
  transport.accounts.limitFor = () => [{ resetAt: at(3 * 3600_000) }]
  transport.accounts.knownLimit = async model => model === 'opus' ? { resetAt: at(3600_000) } : null
  const hold = await transport.rateLimitHold(agyHome, null)
  assert.ok(Date.parse(hold.resetAt) < Date.now() + 2 * 3600_000)
})


test('shared third-party quota skips configured and current steps for other bots; Gemini and expiry still route', async t => {
  const home = await mkdtemp(join(tmpdir(), 'known-limited-third-party-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let now = Date.now()
  const resetAt = new Date(now + 60_000).toISOString()
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), now: () => now, log: () => {} })
  accounts.bothLimited = async () => true
  accounts.freeSlot = async () => null
  const claude = { harness: 'claude', model: 'fable' }
  const thirdParty = { harness: 'antigravity', model: 'claude-sonnet-5-5-medium' }
  const codex = { harness: 'codex', model: 'gpt-6.2-sol' }
  const gemini = { id: 'bot-gemini', harness: 'antigravity', model: 'gemini-4-neon-medium' }
  const steps = [claude, thirdParty, codex]
  const newBot = { ...claude, id: 'bot-new' }
  const currentBot = { ...claude, id: 'bot-current' }
  const oldSession = currentBot.id + '-1st-fallback' + 'a'.repeat(32)
  const activeSteps = new Map([[oldSession, { home: { ...claude, reasoningEffort: null }, steps, index: 1 }]])
  const sent = []
  const transport = new AitermTransport({ accounts, client: { call: async name => assert.fail(name) },
    rateLimitFallback: async () => ({ patterns: [{ steps }] }) })
  t.after(() => transport.close())
  transport.sessions.set(currentBot.id, oldSession)
  transport.currentFallback = async (bot, session = transport.session(bot)) => activeSteps.get(session) ?? null
  transport.imageFiles = async () => []
  transport.ownerAccountDomain = async () => true
  transport.seatTargetChanged = async () => false
  transport.hibernatedOtherHarness = async () => false
  transport.limitHeldBoundary = async () => false
  transport.sendToSession = async session => {
    sent.push(session)
    return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } }
  }
  transport.switchAccount = async bot => {
    const plan = await transport.accountFallback(bot)
    const session = bot.id + '-1st-fallback' + 'b'.repeat(32)
    activeSteps.set(session, plan)
    transport.sessions.set(bot.id, session)
    return { session }
  }

  assert.equal((await transport.accountFallback(newBot)).index, 1)
  await accounts.recordLimit({ harness: 'antigravity', slot: '1st', quotaGroup: 'third_party', resetAt })
  transport.observeForDispatch = async () => ({ exists: true, state: 'busy' })
  const nextBoundaryCheck = new Date(now + 2000).toISOString()
  await assert.rejects(() => transport.dispatch(currentBot, 'hello', []),
    { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt: nextBoundaryCheck })
  now += 2000
  assert.deepEqual(sent, [], 'a busy limited seat does not receive input')
  transport.observeForDispatch = async () => ({ exists: true, state: 'idle' })
  for (const bot of [newBot, currentBot]) {
    await transport.dispatch(bot, 'hello', [])
    const selected = activeSteps.get(sent.at(-1))
    assert.deepEqual(selected.steps[selected.index], codex)
  }
  await transport.dispatch(gemini, 'hello', [])
  assert.equal(sent.at(-1), gemini.id)
  now = Date.parse(resetAt)
  assert.equal((await transport.accountFallback({ ...claude, id: 'bot-after-reset' })).index, 1)
})
