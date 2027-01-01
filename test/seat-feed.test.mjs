import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'
import { RemoteRoutes } from '../src/remote-route.mjs'
import { SeatFeed } from '../src/seat-feed.mjs'

const row = (session_id, launch_id, state = 'idle') => ({ session_id, launch_id, turn: { state } })
// Each call waits for the test's answer; an aborted call rejects, as the MCP SDK does.
function aiterm() {
  const calls = []
  let changed = 0, at = 1000
  const feed = new SeatFeed({ now: () => at, retryMs: 1, onChange: () => changed++,
    call: (args, { signal } = {}) => new Promise((resolve, reject) => {
      calls.push({ args, answer: data => resolve({ structuredContent: data }), signal })
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }) })
  const next = async () => { await new Promise(done => setTimeout(done, 5)); return calls.at(-1) }
  return { feed, next, changes: () => changed, pass: ms => { at += ms } }
}
const ids = view => view.sessions.map(item => `${item.session_id}:${item.launch_id}`).sort()

test('the table keeps unchanged rows, drops gone ones, and an empty answer keeps it fresh', async () => {
  const { feed, next, changes, pass } = aiterm()
  const first = feed.list()
  ;(await next()).answer({ cursor: 'c1', full: true, sessions: [row('a', '1'), row('b', '1')] })
  assert.deepEqual(ids(await first), ['a:1', 'b:1'])
  const second = await next()
  assert.equal(second.args.cursor, 'c1')
  second.answer({ cursor: 'c2', full: false, sessions: [row('a', '1', 'running')], gone: [] })
  const third = await next()
  assert.equal(changes(), 1)
  assert.deepEqual(ids(await feed.list()), ['a:1', 'b:1'], 'a full: false answer is merged')
  pass(14_000)
  third.answer({ cursor: 'c2', full: false, sessions: [], gone: [] })
  const fourth = await next()
  pass(14_000)
  assert.deepEqual(ids(await feed.list()), ['a:1', 'b:1'])
  assert.equal(changes(), 2, 'every answer asks for a judgment')
  fourth.answer({ cursor: 'c3', full: false, sessions: [], gone: ['b'] })
  await next()
  assert.deepEqual(ids(await feed.list()), ['a:1'])
  pass(15_000)
  await assert.rejects(feed.list(), { code: 'AITERM_SEAT_FEED_STALE' })
  await feed.stop()
})

test('only a call with a cursor sets a time limit: the first list keeps the SDK default', async () => {
  const limits = []
  const feed = new SeatFeed({ call: async (args, { timeoutMs }) => {
    limits.push([args.cursor, timeoutMs])
    if (args.cursor) await new Promise(done => setTimeout(done, 20))
    return { structuredContent: { cursor: 'c1', full: true, sessions: [] } }
  } })
  await feed.list()
  await new Promise(done => setTimeout(done, 5))
  await feed.stop()
  assert.deepEqual(limits.slice(0, 2), [[undefined, undefined], ['c1', 40_000]])
})

test('our own launch sets the old launch row aside, never the new one', async () => {
  const { feed, next } = aiterm()
  const first = feed.list()
  ;(await next()).answer({ cursor: 'c1', full: true, sessions: [row('a', '1')] })
  await first
  const settle = feed.setAside('a')
  const during = await feed.list()
  assert.deepEqual([during.unread, during.all], [['a'], null])
  ;(await next()).answer({ cursor: 'c2', full: false, sessions: [row('a', '2')], gone: [] })
  await next()
  settle(true, '2')
  assert.deepEqual(ids(await feed.list()), ['a:2'])
  await feed.stop()
})

test('a launch that returns the running seat keeps its row; a failed one reads the whole list again', async () => {
  const { feed, next } = aiterm()
  const first = feed.list()
  ;(await next()).answer({ cursor: 'c1', full: true, sessions: [row('a', '1')] })
  await first
  feed.setAside('a')(true, '1')
  assert.deepEqual(ids(await feed.list()), ['a:1'])
  const waiting = await next()
  feed.setAside('a')(false)
  assert.deepEqual(ids(await feed.list()), ['a:1'])
  const again = await next()
  assert.equal(waiting.signal.aborted, true)
  assert.equal(again.args.cursor, undefined)
  await feed.stop()
})

test('an Aiterm without a cursor is read at every judgment, as before; stop cancels the waiting call', async () => {
  const old = aiterm()
  const first = old.feed.list()
  ;(await old.next()).answer({ sessions: [row('a', '1')] })
  const direct = await old.next()
  assert.deepEqual(direct.args, { wait_ms: 0 })
  direct.answer({ sessions: [row('a', '1')] })
  assert.deepEqual(ids(await first), ['a:1'])
  const updated = old.feed.list()
  ;(await old.next()).answer({ cursor: 'c1', full: true, sessions: [row('a', '1')] })
  await updated
  const waiting = old.feed.list()
  ;(await old.next()).answer({ cursor: 'c1', full: true, sessions: [row('a', '2')] })
  assert.deepEqual(ids(await waiting), ['a:2'], 'an updated Aiterm is waited on again')
  await old.feed.stop()

  const { feed, next } = aiterm()
  const pending = feed.list()
  pending.catch(() => {})
  const call = await next()
  await feed.stop()
  assert.equal(call.signal.aborted, true)
  await assert.rejects(pending, { code: 'AITERM_SEAT_FEED_STOPPED' })
})

test('while the observer runs, judgments read the fed table: one waiting pty_list, no timed one', async () => {
  const launch = '0'.repeat(32), calls = []
  let answer
  const seat = { session_id: 'bot-a', harness: 'claude-code', launch_id: launch, current_command: 'claude', turn: { state: 'idle' }, own_work: null }
  const transport = new AitermTransport({ client: { async call(name, args, { signal } = {}) {
    if (name !== 'pty_list') return { structuredContent: { outcome: 'closed' } }
    calls.push(args)
    if (!args.cursor) return { structuredContent: { cursor: 'c1', full: true, sessions: [seat] } }
    return new Promise((resolve, reject) => {
      answer = resolve
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  } } })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/tmp/bot-a' }
  let changes = 0
  transport.startSeatFeed(() => changes++)
  await transport.watchSeatTurns([bot])
  await transport.watchSeatTurns([bot])
  assert.equal(transport.currentWork(bot).state, 'idle')
  assert.deepEqual(calls.map(args => [args.wait_ms, args.cursor ?? null]), [[10_000, null], [10_000, 'c1']])
  assert.deepEqual([...await transport.runningBots([bot], { liveOnly: true })], ['bot-a'])
  assert.equal(calls.length, 2, 'the held seat list comes from the same table')
  answer({ structuredContent: { cursor: 'c2', full: false, sessions: [], gone: ['bot-a'] } })
  await new Promise(done => setTimeout(done, 5))
  assert.equal(changes, 1)
  await transport.changeSession(bot, 'pty_close', { session_id: 'bot-a' })
  await transport.stopSeatFeed()
  assert.equal(transport.seatFeed, null)
})

test('a terminal has its own waiting call, on its route', async () => {
  const calls = []
  const client = { async call(name, args, { signal } = {}) {
    calls.push(args)
    if (!args.cursor) return { structuredContent: { cursor: 'm1', full: true,
      sessions: [{ session_id: 'bot-r', harness: 'claude-code', launch_id: '1'.repeat(32), current_command: 'claude', turn: { state: 'idle' } }] } }
    return new Promise((resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  } }
  const routes = new RemoteRoutes({ terminals: {} })
  routes.client = client
  routes.add('bot-r', 'mac-1', { remote: { host: 'mac' } })
  const transport = new AitermTransport({ client, remoteSeats: { routes } })
  transport.startSeatFeed(() => {})
  assert.deepEqual((await routes.views({}, true)).unread, ['bot-r'], 'no answer yet: unread, not waited for')
  await new Promise(done => setTimeout(done, 5))
  const view = await routes.views({}, true)
  assert.deepEqual([view.rows.map(item => item.session_id), view.unread, Number.isInteger(view.mark)], [['bot-r'], [], true])
  assert.deepEqual(calls[0].remote, { host: 'mac' })
  await transport.stopSeatFeed()
})

test('a machine that never answers delays nobody: a local turn starts and ends and both are judged at once', async () => {
  const launch = '0'.repeat(32)
  const seat = (session_id, state) => ({ session_id, harness: 'claude-code', launch_id: launch, current_command: 'claude', own_work: null,
    turn: state === 'running' ? { state, turn_id: 't', started_at: '2027-01-01T00:00:00.000Z', event_cursor: null, interim_from: null, wait_process: null } : { state } })
  let answer
  const client = { async call(name, args, { signal } = {}) {
    if (!args.remote && !args.cursor) return { structuredContent: { cursor: 'c1', full: true, sessions: [seat('bot-a', 'idle')] } }
    return new Promise((resolve, reject) => {
      if (!args.remote) answer = resolve
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  } }
  const routes = new RemoteRoutes({ terminals: {} })
  routes.client = client
  routes.add('bot-r', 'fox', { remote: { host: 'fox' } })
  const transport = new AitermTransport({ client, remoteSeats: { routes } })
  const bots = [{ id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/tmp/bot-a' }, { id: 'bot-r', session: 'bot-r', harness: 'claude', project: '/tmp/bot-r' }]
  transport.startSeatFeed(() => {})
  await transport.watchSeatTurns(bots, { allowNew: () => false })
  for (const state of ['running', 'idle']) {
    answer({ structuredContent: { cursor: state, full: true, sessions: [seat('bot-a', state)] } })
    await new Promise(done => setTimeout(done, 5))
    await transport.watchSeatTurns(bots, { allowNew: () => false })
    assert.equal(transport.currentWork(bots[0]).state, state === 'running' ? 'working' : 'idle')
    assert.equal(transport.currentWork(bots[1]).state, 'unknown')
  }
  await transport.stopSeatFeed()
})

test('a terminal on an Aiterm without a cursor is read in the background and asks for a judgment when it answers', async () => {
  const answers = [], seen = []
  let changes = 0
  const feed = new SeatFeed({ held: true, retryMs: 1, onChange: () => changes++,
    call: (args, { signal } = {}) => new Promise((resolve, reject) => {
      seen.push(args)
      answers.push(sessions => resolve({ structuredContent: { sessions } }))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }) })
  await assert.rejects(feed.list(), { code: 'AITERM_SEAT_FEED_STALE' })
  answers[0]([row('a', '1')])
  await new Promise(done => setTimeout(done, 10))
  assert.equal(changes, 1)
  assert.deepEqual(ids(await feed.list()), ['a:1'], 'held while the next call is open')
  while (seen.length < 2) await new Promise(done => setTimeout(done, 5)) // a loaded runner may not have made the next call yet
  assert.deepEqual(seen[1], { wait_ms: 0 })
  await feed.stop()
})
