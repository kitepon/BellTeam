import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'

// configuration-delivery.md "A delivery moves past a change that waits for it": the change waits for this delivery, so the move never waits for it.
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

function fixture(t, saved) {
  const sent = [], order = []
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, now: () => Date.now(), limitFor: () => [], knownLimit: async () => null,
    selection: async () => ({ slot: '1st', stamp: null }), seatSlot: () => '1st', renewDue: async () => false, setSeat: async () => {} }
  const transport = new AitermTransport({ client: { call: async () => ({}) }, accounts, resolveBot: () => saved })
  t.after(() => transport.close())
  const fallback = { steps: [{ harness: 'claude', model: 'sonnet' }], index: 0 }
  transport.requireAccess = async () => {}
  transport.memberOperation = async (bot, operation) => operation({})
  transport.imageFiles = async () => []
  transport.removeRetainedImages = async () => {}
  transport.seatTargetChanged = async () => false
  transport.seatRulesChanged = async () => false
  transport.accountFallback = async () => fallback
  transport.currentFallback = async (bot, session = transport.session(bot)) => session === 'bot-a' ? null : fallback
  transport.observeForDispatch = async () => ({ schema: 'aiterm.pty-observe-result.v1', exists: false, launch_id: null, session_id: 'bot-a' })
  transport.recordRuntimeLaunch = async () => {}
  transport.updateSession = async () => {}
  transport.sendToSession = async session => { sent.push(session); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }
  transport.restartNow = async () => { order.push('change'); return 'bot-a' }
  transport.limitedFallbackSeat = async () => false
  transport.changeSession = async () => { order.push('change'); return {} }
  // An admitted delivery: active from before its seat is chosen until its turn ends.
  let end
  const completion = new Promise(resolve => { end = resolve })
  const job = { id: 'job-1', bot: { id: 'bot-a' }, info: {}, completion, controller: new AbortController(), markStopped() { this.controller.abort() } }
  transport.activity.register(job)
  transport.activity.admit(job)
  return { transport, job, sent, order, finish: () => { transport.activity.release(job); end() } }
}

const home = { id: 'bot-a', session: 'bot-a', harness: 'antigravity', model: 'm', project: '/tmp' }
const changes = {
  'a restart change': transport => transport.reconfigure({ ...home, harness: 'codex' }, home),
  'a deferred model change': transport => transport.reconfigure({ ...home, model: 'old' }, home),
  'a stop for new MCP settings': transport => transport.stopForConfiguration(home),
}

for (const [name, change] of Object.entries(changes)) test(`a delivery moves to its fallback seat while ${name} waits for that delivery`, async t => {
  const { transport, job, sent, order, finish } = fixture(t, home)
  const pending = change(transport)
  pending.catch(() => {})
  await settle()
  const delivery = transport.dispatchInOrder(home, 'hello', [], { executionJob: job })
  assert.notEqual(await Promise.race([delivery, settle().then(() => 'stuck')]), 'stuck')
  assert.match(sent[0], /^bot-a-1st-fallback/)
  assert.deepEqual([sent.length, order.length], [1, 0])
  // Later deliveries still see the change, and it runs once the delivery ends.
  assert.equal(transport.configurationChanges.has('bot-a'), true)
  finish()
  await settle()
  assert.deepEqual([order, transport.configurationChanges.has('bot-a')], [['change'], false])
})

test('a delivery still waits for a change that is already replacing the seat', async t => {
  const { transport, job, sent } = fixture(t, home)
  let done
  transport.configurationChanges.track('bot-a', new Promise(resolve => { done = resolve }))
  const delivery = transport.dispatchInOrder(home, 'hello', [], { executionJob: job })
  await settle()
  assert.equal(sent.length, 0)
  done()
  await delivery
  assert.equal(sent.length, 1)
})
