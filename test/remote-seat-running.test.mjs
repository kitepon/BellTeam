import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'

// remote-seat.md "Seat liveness" (Trony 2026-11-13: every terminal seat showed online:false while working).
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'remote-running-')); t.after(() => rm(root, { recursive: true, force: true }))
  const state = { local: ['bot-l'], seats: ['bot-a'], unread: ['bot-b'], meta: true }
  const calls = []
  const client = { async call(name, args, options) {
    if (name !== 'pty_list') throw Error(`unexpected ${name}`)
    calls.push(options?.meta ? 'turns' : 'list')
    if (options?.meta && state.pending) await state.pending
    const turns = { schema: 'aiterm.seat-turns.v1', unread: state.unread,
      seats: state.seats.map(session_id => ({ session_id, launch_id: 'a'.repeat(32), harness: 'claude-code', ...(state.commands?.[session_id] ? { current_command: state.commands[session_id] } : {}), turn: { state: 'idle' } })) }
    return { content: [{ type: 'text', text: state.local.map(id => `${id}\tclaude`).join('\n') }],
      ...(options?.meta && state.meta ? { _meta: { 'aiterm/seat_turns': turns } } : {}) }
  } }
  const transport = new AitermTransport({ client, runtimeLaunchesPath: join(root, 'launches.json'), handoffContext: async () => '' })
  const bot = (id, terminalId = '') => ({ id, session: id, harness: 'claude', terminalId, projectRoot: terminalId ? '/Users/o/p' : '' })
  const bots = [bot('bot-l'), bot('bot-m'), bot('bot-a', 'mac'), bot('bot-b', 'mac'), bot('bot-c', 'win')]
  return { transport, bots, state, calls }
}

test('the roster reads the current remote snapshot while a seat-turns poll is stalled', async t => {
  const { transport, bots, state, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  state.pending = pending.promise
  const poll = transport.seatTurns(bots)
  try {
    assert.deepEqual([...await transport.runningBots(bots)], ['bot-l'])
    assert.deepEqual(calls.filter(type => type === 'list'), ['list'])
  } finally { pending.resolve(); await poll }
  assert.equal(calls.filter(type => type === 'turns').length, 1, 'only the observer reads remote seats')
  assert.deepEqual([...await transport.runningBots(bots)].sort(), ['bot-a', 'bot-b', 'bot-l'])
  state.seats = []; state.unread = []
  await transport.seatTurns(bots)
  assert.deepEqual([...await transport.runningBots(bots)], ['bot-l'])
})

test('an operational running check can read an unobserved remote seat and reuse a valid result', async t => {
  const { transport, bots, state, calls } = await fixture(t)
  state.meta = false
  assert.equal(await transport.isRunning(bots[2]), false)
  state.meta = true
  assert.equal(await transport.isRunning(bots[2]), true)
  assert.deepEqual(calls, ['turns', 'turns'])
  assert.equal(await transport.isRunning(bots[2]), true)
  assert.deepEqual(calls, ['turns', 'turns'], 'the latest valid read covers this session')
})

test('liveOnly counts a remote seat only when its row proves a live command, never a hibernated or unread one', async t => {
  const { transport, bots, state } = await fixture(t)
  state.commands = { 'bot-a': 'claude' }
  await transport.seatTurns(bots)
  assert.deepEqual([...await transport.runningBots(bots, { liveOnly: true })].sort(), ['bot-a', 'bot-l'])
  state.commands = { 'bot-a': 'hibernated' }
  await transport.seatTurns(bots)
  assert.deepEqual([...await transport.runningBots(bots)].sort(), ['bot-a', 'bot-b', 'bot-l'], 'the roster still lists the hibernated seat')
  assert.deepEqual([...await transport.runningBots(bots, { liveOnly: true })], ['bot-l'], 'unread bot-b and hibernated bot-a are not live')
})

test('the roster reuses a fresh seat-turns read; anything that acts asks Aiterm again', async () => {
  let lists = 0
  const client = { async call(name) { if (name !== 'pty_list') throw Error(name); lists++; return { structuredContent: { sessions: [{ session_id: 'bot-a', current_command: 'claude' }] } } } }
  const transport = new AitermTransport({ client })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude' }
  await transport.seatTurns([]); assert.equal(lists, 1)
  assert.deepEqual([...await transport.runningBots([bot])], ['bot-a']); assert.equal(lists, 1)
  assert.equal(await transport.isRunning(bot), true); assert.equal(lists, 2)
  await transport.runningBots([bot], { liveOnly: true }); assert.equal(lists, 3)
  transport.seatListShareMs = 0
  await transport.runningBots([bot]); assert.equal(lists, 4)
})
