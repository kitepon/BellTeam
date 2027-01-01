import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AitermClient, AitermTransport, turnFailureWords } from '../src/aiterm-transport.mjs'
import { sendRefusal } from './helpers/aiterm-send-refusal.mjs'

// wait-contract.md "The CLI exits during a turn".
const launch = 'a'.repeat(32)
const receipt = { session_id: 'synthetic', launch_id: launch, wait_process: { executable: 'stub', args: [] } }
const dead = { exists: true, state: 'dead', reason: 'harness_exited', launch_id: launch }
const busy = { exists: true, state: 'busy', launch_id: launch }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// A stubbed wait that never returns holds nothing open, unlike a real waiter process.
const held = setInterval(() => {}, 1000)
test.after(() => clearInterval(held))

// seats: one answer per observe, the last repeats; an Error rejects.
function fixture(seats, waitProcess = () => new Promise(() => {})) {
  let reads = 0
  const transport = new AitermTransport({ seatExitCheckMs: 5, waitProcess,
    client: { async call() {
      const seat = seats[Math.min(reads++, seats.length - 1)]
      if (seat instanceof Error) throw seat
      return { structuredContent: seat }
    } } })
  return { transport, reads: () => reads }
}

test('two dead reads end a turn whose wait never returns', async t => {
  const f = fixture([dead])
  t.after(() => f.transport.close())
  await assert.rejects(f.transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED', waitOutcome: 'closed', turnCompleted: true })
  assert.equal(f.reads(), 2)
  assert.equal(f.transport.exitedLaunches.get('synthetic'), launch)
  assert.equal(turnFailureWords('AITERM_TURN_CLI_EXITED'), 'AIのプログラムが途中で止まったため、このターンはここで止まりました。')
})

test('anything but two dead reads of this launch in a row never ends the turn', async t => {
  for (const seats of [[dead, busy], [busy], [{ ...busy, state: 'blocked' }], [{ ...busy, state: 'unknown' }], [new Error('unreadable')],
    [dead, new Error('unreadable'), busy], [{ ...dead, launch_id: 'b'.repeat(32) }], [{ ...dead, launch_id: null }]]) {
    const stop = new AbortController()
    const f = fixture(seats)
    t.after(() => f.transport.close())
    let settled = null
    f.transport.waitUntilDone(receipt, stop.signal).then(() => { settled = 'done' }, error => { settled = error.message })
    await sleep(60)
    assert.ok(f.reads() > 2)
    assert.equal(settled, null, JSON.stringify(seats))
    f.transport.endTurnWaits()
  }
})

test('a turn end returned between the two dead reads wins', async t => {
  const done = { outcome: 'done' }
  const f = fixture([dead], async () => { await sleep(7); return done })
  t.after(() => f.transport.close())
  assert.equal(await f.transport.waitUntilDone(receipt), done)
})

test('a lost wait is not judged until it is read again, and its dead seat is left to the exit check', async t => {
  const steps = [Object.assign(new Error('AITERM_WAIT_INVALID'), { code: 'AITERM_WAIT_INVALID', waitLayer: 'ssh' }), { outcome: 'timeout' }]
  const f = fixture([dead], async () => {
    const step = steps.shift()
    if (step instanceof Error) throw step
    return step ?? new Promise(() => {})
  })
  f.transport.killedWaitDelays = [30]
  t.after(() => f.transport.close())
  await assert.rejects(f.transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(f.reads(), 3) // one by the lost-link check, two by the exit check
})

const lostSsh = () => Object.assign(new Error('AITERM_WAIT_INVALID'), { code: 'AITERM_WAIT_INVALID', waitLayer: 'ssh' })

// bug-dead-cli-late-end-20270101: the check must not wait for the read again of a lost wait to return.
test('the exit check runs while a lost wait is read again', async t => {
  let waits = 0
  const f = fixture([dead], async () => { if (!waits++) throw lostSsh(); return new Promise(() => {}) })
  f.transport.killedWaitDelays = [1]
  t.after(() => f.transport.close())
  await assert.rejects(f.transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(f.reads(), 2)
})

test('the pause of a lost wait drops the dead count, however short', async t => {
  let lose, reads = 0
  const steps = [new Promise((_, reject) => { lose = reject })]
  const transport = new AitermTransport({ seatExitCheckMs: 30, waitProcess: () => steps.shift() ?? new Promise(() => {}),
    client: { async call() { if (++reads === 1) setImmediate(lose, lostSsh()); return { structuredContent: dead } } } })
  transport.killedWaitDelays = [1]
  t.after(() => transport.close())
  await assert.rejects(transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(reads, 3)
})

test('a launch that already exited ends a queued receipt at its first dead read', async t => {
  const f = fixture([dead])
  f.transport.exitedLaunches.set('synthetic', launch)
  t.after(() => f.transport.close())
  await assert.rejects(f.transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(f.reads(), 1)
  // A receipt without a launch never matches a session that has no exited launch.
  const g = fixture([dead])
  t.after(() => g.transport.close())
  await assert.rejects(g.transport.waitUntilDone({ ...receipt, launch_id: undefined }), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(g.reads(), 2)
})

test('the turn rows of an ended launch read idle, another launch is shown as it is', async t => {
  const running = { state: 'running', turn_id: 'turn', wait_process: { executable: 'stub', args: [] } }
  let row = launch
  const transport = new AitermTransport({ client: { async call() {
    return { _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [{ session_id: 'bot-x', launch_id: row, harness: 'codex-cli', turn: running }] } } }
  } } })
  t.after(() => transport.close())
  const bots = [{ id: 'bot-x', session: 'bot-x', harness: 'codex' }]
  assert.deepEqual((await transport.seatTurns(bots)).get('bot-x'), { ...running, launch_id: launch })
  transport.exitedLaunches.set('bot-x', launch)
  assert.deepEqual((await transport.seatTurns(bots)).get('bot-x'), { state: 'idle', codex: false, launch_id: launch })
  row = 'c'.repeat(32)
  assert.equal((await transport.seatTurns(bots)).get('bot-x').state, 'running')
})

test('a words-only watch ends on a dead CLI and says so', async t => {
  const bot = { id: 'bot-c', session: 'bot-c', harness: 'claude' }
  const turn = { state: 'running', turn_id: 'managed:' + 'c'.repeat(32), started_at: new Date().toISOString(),
    event_cursor: null, interim_from: 'v1:7:b:120', wait_process: null }
  const transport = new AitermTransport({ seatExitCheckMs: 5, interimInterval: 1,
    client: { async call(name) {
      if (name === 'pty_list') return { _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1',
        seats: [{ session_id: 'bot-c', launch_id: launch, harness: 'claude-code', turn }] } } }
      return { structuredContent: dead }
    } },
    waitProcess: () => assert.fail('a non-Codex span has no waiter') })
  t.after(() => transport.close())
  const said = []
  await transport.watchSeatTurns([bot], { onInterim: async (botId, groupId, words) => { said.push(...words) } })
  const watch = transport.activity.watches.get(bot.id)
  await watch.completion
  assert.equal(transport.activity.watches.size, 0)
  assert.deepEqual(said, [{ text: 'AIのプログラムが途中で止まったため、このターンはここで止まりました。', kind: 'error' }])
  // The row of that launch now reads idle, so no new watch starts.
  await transport.watchSeatTurns([bot], { onInterim: async () => {} })
  assert.equal(transport.activity.watches.size, 0)
})

// bug-self-started-turn-silent-20270101: after the kill pty_list keeps the row with turn null (unread), a closed seat drops it.
test('a words-only watch stays on an unread row until the exit is proven, and ends on a gone session', async t => {
  const bot = { id: 'bot-c', session: 'bot-c', harness: 'claude' }
  const row = { session_id: 'bot-c', launch_id: launch, harness: 'claude-code', current_command: 'claude', turn: { state: 'running',
    turn_id: 'managed:' + 'c'.repeat(32), started_at: new Date().toISOString(), interim_from: 'v1:7:b:120' } }
  const watching = async seatExitCheckMs => {
    let sessions = [row]
    const transport = new AitermTransport({ seatExitCheckMs, interimInterval: 1,
      client: { async call(name) { return name === 'pty_list' ? { structuredContent: { sessions } } : { structuredContent: dead } } } })
    t.after(() => transport.close())
    const said = [], poll = () => transport.watchSeatTurns([bot], { onInterim: async (botId, groupId, words) => { said.push(...words) } })
    await poll()
    return { transport, said, poll, list: next => { sessions = next }, watch: transport.activity.watches.get(bot.id) }
  }
  const killed = await watching(20)
  killed.list([{ ...row, current_command: 'bash', turn: null }])
  await killed.poll()
  assert.equal(killed.transport.activity.watches.get(bot.id), killed.watch)
  await killed.watch.completion
  assert.deepEqual(killed.said, [{ text: 'AIのプログラムが途中で止まったため、このターンはここで止まりました。', kind: 'error' }])

  const gone = await watching(60_000)
  gone.list([])
  await gone.poll()
  await gone.watch.completion
  assert.deepEqual(gone.said, [])
})

// A seat that refuses input until it is closed and launched again; `seat.state` is what pty_observe answers until then.
function refusingSeat(state, harness) {
  const calls = [], seat = { launched: false, state, refuse: true }
  const classifier = new AitermClient()
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push(name === 'pty_close' && args.hibernate ? 'pty_close:hibernate' : name)
    if (name === 'pty_send' && seat.refuse && !seat.launched) return sendRefusal(
      "aiterm: AGENT_INPUT_TARGET_UNAVAILABLE: agent session 'bot-a' の TUI が入力受付状態になりません。文字列は送信していません。", args.session_id)
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, harness,
      launch_id: launch, state: seat.launched ? 'idle' : seat.state, reason: 'harness_exited' } }
    if (name === 'pty_list') return { _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [{ session_id: 'bot-a', launch_id: launch, harness,
      turn: { state: 'running', turn_id: 'managed:' + 'c'.repeat(32), started_at: new Date().toISOString(), event_cursor: null, interim_from: 'v1:7:b:120', wait_process: null } }] } } }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') { seat.launched = true; return { structuredContent: { session_id: 'bot-a' } } }
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', launch_id: launch, event_cursor: 1, wait_process: { executable: 'stub', args: [] } } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    return { structuredContent: {} }
  } }
  // Options are dropped on purpose: launchProject would make AitermClient start a real Aiterm and a real seat.
  return { calls, seat, client: { call: (name, args) => classifier.call(name, args) } }
}

test('a message to a dead seat with a words-only watch waits for the watch to end, then is answered', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-cli-exit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = refusingSeat('dead', 'claude-code')
  const transport = new AitermTransport({ client, seatExitCheckMs: 30, interimInterval: 1000, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  t.after(() => transport.close())
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }
  await transport.watchSeatTurns([bot], { onInterim: async () => {} })
  const watch = transport.activity.watches.get(bot.id)
  await assert.rejects(transport.turn(bot, '次の依頼'), { code: 'BOT_AWAITING_USER', awaitingReason: 'SEAT_TURN_RUNNING', effect: 'not_started' })
  assert.equal(calls.some(name => name.startsWith('pty_close')), false)
  await watch.completion
  assert.equal(await transport.turn(bot, '次の依頼'), '了解')
  assert.ok(calls.includes('agent_launch'))
})

test('a message to an unknown seat with a followed turn is not held', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-cli-exit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls, seat } = refusingSeat('unknown', 'codex-cli')
  seat.refuse = false
  let waits = 0
  const transport = new AitermTransport({ client, handoffContext: async () => '',
    waitProcess: () => waits++ ? Promise.resolve({ outcome: 'done' }) : new Promise(() => {}) })
  t.after(() => transport.close())
  t.after(() => transport.endTurnWaits())
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  transport.turn(bot, '長い依頼').catch(() => {})
  while (!waits) await sleep(5)
  seat.refuse = true
  transport.turn(bot, '次の依頼').catch(() => {})
  for (let n = 0; n < 200 && !calls.includes('agent_launch'); n++) await sleep(10)
  assert.ok(calls.some(name => name.startsWith('pty_close')) && calls.includes('agent_launch'))
})

// bug-windows-cursor-exit-unknown-20270101: a Windows Cursor seat on a slow link, with the real intervals.
test('with 7 s reads and a kill right after a read began, the turn ends in time for the sentence within 120 s', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0, killedAt = null, ended = null
  const transport = new AitermTransport({ waitProcess: () => new Promise(() => {}),
    client: { async call() {
      const answer = killedAt === null ? busy : dead
      killedAt ??= now // the first read began while the CLI was alive
      await new Promise(resolve => setTimeout(resolve, 7000))
      return { structuredContent: answer }
    } } })
  t.after(() => transport.close())
  transport.waitUntilDone(receipt).catch(error => { ended = { message: error.message, at: now } })
  while (!ended && now < 300_000) {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(1000)
    now += 1000
  }
  assert.equal(ended?.message, 'AITERM_TURN_CLI_EXITED')
  // The sentence follows the end by up to two more reads (the interim words).
  assert.ok(ended.at - killedAt + 2 * 7000 <= 120_000, `ended ${ended.at - killedAt} ms after the kill`)
})

test('a read that never answers is given up at its own limit', async t => {
  let reads = 0
  const transport = new AitermTransport({ seatExitCheckMs: 5, seatExitReadMs: 20, waitProcess: () => new Promise(() => {}),
    client: { async call() { return ++reads === 1 ? new Promise(() => {}) : { structuredContent: dead } } } })
  t.after(() => transport.close())
  await assert.rejects(transport.waitUntilDone(receipt), { message: 'AITERM_TURN_CLI_EXITED' })
  assert.equal(reads, 3)
})
