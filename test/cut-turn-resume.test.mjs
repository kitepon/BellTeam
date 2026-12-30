import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { CapacityContinuation } from '../src/capacity-continuation.mjs'
import { HarnessAccounts } from '../src/harness-accounts.mjs'

// harness-accounts.md "A cut turn of any AI": no usable step -> the reset sends exactly one continuation.
const HOUR = 3_600_000
async function world(t, harness) {
  const home = await mkdtemp(join(tmpdir(), 'cut-turn-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let now = Date.parse('2026-12-30T00:00:00.000Z')
  const sent = []
  const bot = { id: 'bot-a', session: 'bot-a', harness, model: 'm', reasoningEffort: null, project: home }
  const engine = async () => {
    const accounts = new HarnessAccounts({ home, statePath: join(home, 'accounts.json'), readUsage: async () => [], log: () => {},
      now: () => now, timers: { set: () => ({ unref() {} }), clear: () => {} } })
    await accounts.load()
    const client = { call: async name => name === 'pty_list' ? { structuredContent: { sessions: [] } } : assert.fail(`unexpected ${name}`) }
    const transport = new AitermTransport({ client, accounts, resolveBot: () => bot, rateLimitFallback: async () => ({ patterns: [] }) })
    transport.observeForDispatch = async () => ({ exists: true, state: 'idle' })
    const continuation = new CapacityContinuation({ bots: new Map([[bot.id, bot]]), accounts, transport, assertEnabled: () => {},
      messenger: { sendmessage: async ({ message }) => { sent.push(message); return { delivery_id: randomUUID() } } } })
    transport.continuation = continuation
    t.after(() => transport.close())
    return { accounts, transport, continuation }
  }
  const settle = async e => {
    for (let round = 0; round < 3; round++) {
      await Promise.allSettled([...e.continuation.pending])
      await e.transport.accountReview
      await Promise.allSettled([...e.transport.accountMoves.values()])
      await e.accounts.writing
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  const cutTurn = async e => {
    const deliveryId = randomUUID(), at = new Date(now).toISOString()
    const failure = { quotaExceeded: true, vendor: harness, quotaSource: 'bound', quotaResetAt: new Date(now + HOUR).toISOString(),
      category: 'rate_limited', session_id: 'bot-a', launch_id: 'a'.repeat(32), ...(harness === 'antigravity' ? { quotaGroup: 'individual' } : {}) }
    e.continuation.failed({ bot, deliveryId, failure, check: () => {}, cut: { at, failure, session: 'bot-a', deliveryId } })
    await settle(e)
    return { at, deliveryId }
  }
  return { bot, sent, engine, settle, cutTurn, pass: ms => { now += ms } }
}

for (const harness of ['codex', 'grok', 'cursor', 'antigravity']) {
  test(`${harness}: a cut turn with no usable step goes on once after the reset, also across a registry reload`, async t => {
    const w = await world(t, harness), first = await w.engine()
    const { at, deliveryId } = await w.cutTurn(first)
    assert.deepEqual(first.accounts.cut('bot-a'), { at, deliveryId })
    await first.transport.reviewAccounts(); await w.settle(first)
    assert.equal(w.sent.length, 0, 'still limited')
    const second = await w.engine()
    w.pass(HOUR + 1000)
    await second.transport.reviewAccounts(); await w.settle(second)
    assert.equal(w.sent.length, 1)
    assert.match(w.sent[0], new RegExp(`delivery_id=${deliveryId}.*継続キー: ${at}`, 'su'))
    assert.doesNotMatch(w.sent[0], /一時的に利用できる/)
    await second.transport.reviewCutTurns(); await w.settle(second)
    assert.equal(w.sent.length, 1, 'claimed: never twice')
  })

  test(`${harness}: an accepted message or a stop before the reset sends no continuation`, async t => {
    for (const event of ['input', 'stop']) {
      const w = await world(t, harness), e = await w.engine()
      await w.cutTurn(e)
      w.pass(1000)
      if (event === 'input') await e.accounts.recordInput('bot-a', new Date(e.accounts.now()).toISOString())
      else await e.accounts.setStopped('bot-a')
      w.pass(HOUR)
      await e.transport.reviewAccounts(); await w.settle(e)
      assert.equal(w.sent.length, 0, event)
    }
  })
}

test('a message that arrives first carries the cut work, again on redelivery, and no separate continuation follows', async t => {
  const w = await world(t, 'codex'), e = await w.engine()
  const { deliveryId } = await w.cutTurn(e)
  const queue = { groupId: randomUUID(), from: 'bot-x' }
  assert.equal(await e.transport.carryCut(w.bot, 'next', queue), '', 'still limited: the message waits and claims nothing')
  w.pass(HOUR + 1000)
  const line = await e.transport.carryCut(w.bot, 'next', queue)
  assert.match(line, new RegExp(deliveryId))
  assert.equal(await e.transport.carryCut(w.bot, 'next', queue), line)
  assert.equal(await e.transport.carryCut(w.bot, 'other', { groupId: randomUUID(), from: 'bot-y' }), '')
  await e.transport.reviewAccounts(); await w.settle(e)
  assert.equal(w.sent.length, 0)
})

test('an assumed limit hit again right after it ended doubles up to 6 h', async t => {
  const w = await world(t, 'grok'), e = await w.engine()
  const hours = []
  for (let i = 0; i < 5; i++) {
    const entry = await e.accounts.recordLimit({ harness: 'grok', slot: '1st', model: 'm', text: 'x' })
    const span = Date.parse(entry.resetAt) - e.accounts.now()
    hours.push(span / HOUR)
    w.pass(span + 1000)
  }
  assert.deepEqual(hours, [1, 2, 4, 6, 6])
})

test('a turn cut after an engine exchange is written by the running engine and goes on once', async t => {
  const w = await world(t, 'codex'), retired = await w.engine(), successor = await w.engine()
  await w.cutTurn(successor)
  assert.equal(retired.accounts.cut('bot-a'), null)
  w.pass(HOUR + 1000)
  await successor.transport.reviewAccounts(); await w.settle(successor)
  assert.equal(w.sent.length, 1)
})

test('moving the member to a free AI goes on at once through reviewCutTurns', async t => {
  const w = await world(t, 'codex'), e = await w.engine()
  await w.cutTurn(e)
  w.bot.harness = 'cursor'
  await e.transport.reviewCutTurns(['bot-a']); await w.settle(e)
  assert.equal(w.sent.length, 1)
})
