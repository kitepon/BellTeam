import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermTransport, agentWaitInput } from '../src/aiterm-transport.mjs'
import { SeatTurnWatch } from '../src/seat-activity.mjs'

// rules-relaunch.md "Seat in use" (BugHub 95f155b7): Aiterm idle does not mean BellTeam has read the turn; closing the seat
// deletes the launch record the accepted deliveries still wait on.
const idle = { exists: true, state: 'idle', reason: 'composer_ready', pending_child_deliveries: 0, activity: { post_startup_process_count: 0 } }
const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', model: 'sonnet', project: '/tmp' }
const activity = (id, extra) => ({ id, bot, info: {}, ...extra })

async function deliver(others, { observed = idle, targetChanged = false } = {}) {
  const calls = []
  const transport = new AitermTransport({ client: { call: async () => ({}) }, resolveBot: () => bot })
  Object.assign(transport, {
    imageFiles: async () => [], removeRetainedImages: async () => {}, seatTargetChanged: async () => targetChanged, seatRulesChanged: async () => true,
    observeForDispatch: async () => observed, hibernatedOtherHarness: async () => false, hibernatedStaleSettings: async () => false,
    memberOperation: (_, run) => run(), wake: async () => { calls.push('wake'); return 'bot-a' },
    changeSession: async (_, name) => { calls.push(name) },
    sendToSession: async () => { calls.push('send'); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } },
  })
  for (const item of others) transport.activity.admit(item)
  await transport.dispatch(bot, 'next input', [])
  for (const item of others) transport.activity.release(item)
  await transport.close()
  return calls
}

test('a seat whose accepted delivery is still waited on is not relaunched', async () => {
  assert.deepEqual(await deliver([activity('draining', { nativeSession: 'bot-a' })]), ['send'])
})

test('a delivery still waiting for its dispatch slot, or one that lost tracking, does not hold the relaunch', async () => {
  assert.deepEqual(await deliver([activity('queued', {}), activity('untracked', { nativeSession: 'bot-a', nativeUnconfirmed: new Error('x') })]),
    ['pty_close', 'wake', 'send'])
})

// bug-f381c18646ec: an observation that cannot be read is not an absent seat; a wake over a live seat ends in SESSION_EXISTS.
test('an unread observation with only the rules changed delivers on the same seat', async () => {
  assert.deepEqual(await deliver([], { observed: null }), ['send'])
  assert.deepEqual(await deliver([], { observed: null, targetChanged: true }), ['wake', 'send'])
})

test('the old-seat close keeps a session that is still read', async () => {
  const transport = new AitermTransport({ client: { call: async (name, args) => {
    if (name === 'pty_list') return { structuredContent: { sessions: [{ session_id: 'bot-a-1st-old' }] } }
    if (name === 'pty_observe') return { structuredContent: idle }
    assert.equal(args.session_id, 'bot-a-1st-old')
    return { structuredContent: { outcome: 'closed' } }
  } } })
  transport.readRuntimeLaunches = async () => ({})
  transport.session = () => 'bot-a-2nd-new'
  const draining = activity('draining', { nativeSession: 'bot-a-1st-old' })
  transport.activity.admit(draining)
  assert.deepEqual(await transport.closeOldSeats([bot]), [])
  transport.activity.release(draining)
  assert.deepEqual(await transport.closeOldSeats([bot]), ['bot-a-1st-old'])
  await transport.close()
})

test('the gemini-web return waits while the fallback seat is still read', async () => {
  const moves = []
  const session = `bot-a-1st-fallback${'c'.repeat(32)}`
  const draining = activity('draining', { nativeSession: session })
  const transport = new AitermTransport({ client: { call: async () => ({}) } })
  Object.assign(transport, { accounts: {}, session: () => session, accountFallback: async () => null, observeForDispatch: async () => idle,
    switchAccount: async () => { moves.push('switch') } })
  transport.activity.admit(draining)
  await transport.routeGeminiWeb(bot, { check: () => {}, membersLease: null })
  assert.deepEqual(moves, [])
  transport.activity.release(draining)
  await transport.routeGeminiWeb(bot, { check: () => {}, membersLease: null })
  assert.deepEqual(moves, ['switch'])
})

test('a turn watch holds its session, and a fallback dispatch in flight holds the gemini-web return', async () => {
  const moves = []
  const session = `bot-a-1st-fallback${'c'.repeat(32)}`
  const transport = new AitermTransport({ client: { call: async () => ({}) } })
  Object.assign(transport, { accounts: {}, session: () => session, accountFallback: async () => null, observeForDispatch: async () => idle,
    switchAccount: async () => { moves.push('switch') } })
  const watch = new SeatTurnWatch({ id: 'w', bot, session, turn: { turn_id: 't' }, groupId: 'g', now: 0 })
  assert.equal(watch.nativeSession, session)
  transport.activity.dispatches.set(bot.id, Promise.resolve())
  await transport.routeGeminiWeb(bot, { check: () => {}, membersLease: null })
  assert.deepEqual(moves, [])
  transport.accounts = null
  await transport.close()
})

test('agentWaitInput keeps the launch binding of a pty_send receipt', () => {
  const launch = 'b'.repeat(32)
  assert.deepEqual(agentWaitInput({ session_id: 'bot-a', wait_process: { executable: '/node', args: ['/lib/aiterm-wait-cli.js', '--session', 'bot-a', '--launch', launch, '--input', 'i1'] } }),
    { session_id: 'bot-a', expected_launch_id: launch, input_id: 'i1', wait_ms: 600_000 })
})
