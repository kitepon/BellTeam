import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BellTeamMessenger, unsettledForkInquiries } from '../src/messenger.mjs'
import { callConversationTool, conversationTools } from '../src/mcp-conversation-tools.mjs'

const asker = { id: 'bot-asker', name: 'Asker' }, owner = { id: 'bot-owner', name: 'Owner Bot' }

async function setup(t, forkInquiry) {
  const root = await mkdtemp(join(tmpdir(), 'fork-inquiry-')); t.after(() => rm(root, { recursive: true, force: true }))
  const notified = [], turnEnds = []
  let n = 0
  const transport = {
    forkInquiry,
    async notify(bot, text, options) { notified.push({ bot: bot.id, text, options }); return { delivery: 'running' } },
  }
  const messenger = new BellTeamMessenger({
    bots: new Map([[asker.id, asker], [owner.id, owner]]), transport,
    logPath: join(root, 'direct.jsonl'), deliveryId: () => `id-${++n}`, onTurnEnd: turn => turnEnds.push(turn),
  })
  const rows = async () => (await readFile(join(root, 'direct.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { messenger, notified, turnEnds, rows }
}

// The relay runs after the receipt settles and the saved rows are appended.
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

test('ask_readonly returns the receipt at once, labels target rows and relays the answer once to the asker', async t => {
  let callbacks, envelope
  const { messenger, notified, turnEnds, rows } = await setup(t, async (bot, text, options) => {
    envelope = text; callbacks = options; return { delivery: 'running' }
  })
  const receipt = await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?' })
  assert.deepEqual(receipt, { delivery: 'running', delivery_id: 'id-2', fork_id: 'id-1', from: asker.id, target: owner.id, seat: 'fork' })
  assert.match(envelope, /^「Asker」から読み取り専用の問い合わせ.+最後の返答が、そのまま「Asker」へ届きます。答えはsendmessage.+送らず.+\n\nWhat is X\?$/s, 'the fork answers in its last reply, not by sendmessage')
  assert.equal(callbacks.forkId, 'id-1'); assert.equal(callbacks.deliveryId, 'id-2')
  assert.equal(notified.length, 0, 'nothing is sent to any main seat before the answer')

  await callbacks.onInterim([{ text: 'reading' }])
  await callbacks.onAnswer('X is Y.')
  assert.equal(callbacks.onTurnEnd, undefined, 'a fork registers no turn-end (fork-inquiry B4)')
  await callbacks.onStatus('delivered')
  callbacks.onStatus('failed', { code: 'LATE' })
  await settle(); await settle()

  assert.equal(notified.length, 1, 'exactly one relay')
  assert.equal(notified[0].bot, asker.id)
  assert.match(notified[0].text, /「Owner Bot（分身）」（bot-owner）からあなたへ次のメッセージが届いています。\n\nX is Y\./)
  assert.equal(turnEnds.length, 0, 'fork turns never trigger turn reports on the main seat')
  const saved = await rows()
  const inquiry = saved.find(row => row.delivery_id === 'id-2' && row.schema === 'bellteam.direct-message.v1')
  assert.deepEqual(inquiry.seat, { kind: 'fork', fork_id: 'id-1' })
  assert.equal(inquiry.target, owner.id)
  assert.ok(saved.some(row => row.schema === 'bellteam.interim-word.v1' && row.bot === owner.id && row.group_id === 'id-2' && row.kind === 'answer'))
  const relayRow = saved.find(row => row.schema === 'bellteam.direct-message.v1' && row.in_reply_to === 'id-2')
  assert.deepEqual([relayRow.from, relayRow.target, relayRow.seat.kind, relayRow.message], [owner.id, asker.id, 'fork', 'X is Y.'])
  assert.ok(saved.filter(row => row.schema === 'bellteam.interim-word.v1').every(row => row.seat?.kind === 'fork'))

  // History items keep the label for clients (inquiry, interim, answer and relay); main rows stay without seat.
  const items = await messenger.store.timeline(owner.id)
  const forkItems = items.filter(item => item.seat?.kind === 'fork')
  assert.deepEqual(forkItems.map(item => [item.kind, item.direction]).sort(),
    [['interim', 'incoming'], ['message', 'incoming'], ['peer', 'received'], ['peer', 'sent']].sort())
})

test('a failure after receipt relays ONE FORK_FAILED message with the reason', async t => {
  let callbacks
  const { messenger, notified } = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  await callbacks.onStatus('failed', { code: 'FORK_FAILED', delivery_error: { code: 'FORK_FAILED' }, reason: 'NATIVE_EXITED' })
  await callbacks.onStatus('delivered')
  await settle(); await settle()
  assert.equal(notified.length, 1)
  assert.match(notified[0].text, /FORK_FAILED: NATIVE_EXITED$/)
})

test('delivered without an answer relays FORK_FAILED: NO_ANSWER', async t => {
  let callbacks
  const { messenger, notified } = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  await callbacks.onAnswer('  ')
  await callbacks.onStatus('delivered')
  await settle(); await settle()
  assert.equal(notified.length, 1)
  assert.match(notified[0].text, /FORK_FAILED: NO_ANSWER$/)
})

test('a rejected fork launch is the tool error, recorded failed, never relayed and never queued on main', async t => {
  const unavailable = Object.assign(new Error('FORK_UNAVAILABLE'), { code: 'FORK_UNAVAILABLE', reason: 'readonly_unenforceable' })
  const { messenger, notified, rows } = await setup(t, async (bot, text, options) => {
    options.onStatus('failed', unavailable); throw unavailable
  })
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' }), { code: 'FORK_UNAVAILABLE' })
  await settle(); await settle()
  assert.equal(notified.length, 0)
  assert.ok((await rows()).some(row => row.schema === 'bellteam.delivery-status.v1' && row.delivery === 'failed'))
})

test('an unknown-outcome launch error (IPC timeout) is the tool error but the fork answer that follows is still relayed once', async t => {
  let callbacks
  const timeout = Object.assign(new Error('CONVERSATION_IPC_TIMEOUT'), { code: 'CONVERSATION_IPC_TIMEOUT', outcome: 'unknown', status: 503 })
  const { messenger, notified, rows } = await setup(t, async (bot, text, options) => { callbacks = options; throw timeout })
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' }), { code: 'CONVERSATION_IPC_TIMEOUT' })
  assert.ok(!(await rows()).some(row => row.schema === 'bellteam.delivery-status.v1' && row.delivery === 'failed'), 'not refused')
  await callbacks.onAnswer('late answer'); await settle(); await settle()
  assert.equal(notified.length, 1)
  assert.match(notified[0].text, /late answer/)
})

test('a confirmed non-start (4xx or effect not_started) never relays a later answer', async t => {
  for (const extra of [{ status: 409 }, { effect: 'not_started', status: 503 }]) {
    let callbacks
    const error = Object.assign(new Error('X'), { code: 'FORK_SOURCE_UNAVAILABLE', outcome: 'unknown', ...extra })
    const { messenger, notified } = await setup(t, async (bot, text, options) => { callbacks = options; throw error })
    await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' }))
    await callbacks.onAnswer('ghost'); await settle(); await settle()
    assert.equal(notified.length, 0)
  }
})

test('the Owner is never a fork target, and the tool carries no image input', async t => {
  const { messenger } = await setup(t, async () => assert.fail('must not fork'))
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: 'user', message: 'Q' }), /FORK_TARGET_USER/)
  const registry = { get: id => [asker, owner].find(bot => bot.id === id), list: () => [asker, owner] }
  await assert.rejects(callConversationTool({ name: 'ask_readonly', args: { target: 'user', message: 'Q' }, from: asker.id, registry, messenger }), /FORK_TARGET_USER/)
  const tool = conversationTools.find(item => item.name === 'ask_readonly')
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['target', 'message'])
  assert.deepEqual(conversationTools.filter(item => item.annotations?.readOnlyHint === true).map(item => item.name),
    ['list_messages', 'list_rooms', 'get_room', 'list_queued_messages', 'list_room_messages'], 'only read tools are listed to fork seats')
  assert.match(tool.description, /読み取り専用/); assert.match(tool.description, /中断されず/); assert.match(tool.description, /sendmessage/)
})

test('ask_readonly from a fork seat waits and returns the answer as its result, with no relay to main', async t => {
  let callbacks, envelope
  const { messenger, notified, rows } = await setup(t, async (bot, text, options) => {
    envelope = text; callbacks = options
    setTimeout(() => callbacks.onAnswer('X is Y.'), 10)
    return { delivery: 'running' }
  })
  const result = await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?', askerSeat: { kind: 'fork', forkId: 'f-asker' } })
  assert.deepEqual(result, { delivery: 'answered', answer: 'X is Y.', delivery_id: 'id-2', fork_id: 'id-1', from: asker.id, target: owner.id, seat: 'fork' })
  assert.match(envelope, /^「Asker（分身）」から読み取り専用の問い合わせ/)
  await settle()
  assert.equal(notified.length, 0, 'the asking fork gets the answer itself; main is not notified')
  const inquiry = (await rows()).find(row => row.delivery_id === 'id-2' && row.schema === 'bellteam.direct-message.v1')
  assert.deepEqual(inquiry.from_seat, { kind: 'fork', fork_id: 'f-asker' })

  const failing = await setup(t, async (bot, text, options) => { setTimeout(() => options.onStatus('failed', { code: 'BOOM' }), 10); return { delivery: 'running' } })
  const failed = await failing.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q', askerSeat: { kind: 'fork', forkId: 'f-asker' } })
  assert.equal(failed.answer, 'FORK_FAILED: BOOM')
})

test('sendmessage from a fork seat keeps its receipt and labels the record and envelope as the fork', async t => {
  const { messenger, notified, rows } = await setup(t, async () => ({ delivery: 'running' }))
  const receipt = await messenger.sendmessage({ from: asker.id, target: owner.id, message: 'please', askerSeat: { kind: 'fork', forkId: 'f-asker' } })
  assert.deepEqual([receipt.delivery, receipt.from, receipt.target], ['running', asker.id, owner.id])
  assert.match(notified[0].text, /「Asker（分身）」（bot-asker）からあなたへ/)
  const row = (await rows()).find(item => item.schema === 'bellteam.direct-message.v1')
  assert.deepEqual(row.from_seat, { kind: 'fork', fork_id: 'f-asker' })
  assert.equal(row.seat, undefined)
})

test('a failed relay stays owed and the next fork.sweep relays it once (fork-inquiry Owed notice)', async t => {
  let callbacks, refuse = true
  const { messenger, notified } = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  // Refused before handover (admission check): still owed. A refusal after handover is not resent (test below).
  messenger.admitWork = () => () => { if (refuse) throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) }
  await callbacks.onAnswer('A.')
  await settle()
  assert.equal(notified.length, 0)
  assert.equal(messenger.forkNotices.in('owed').length, 1)
  assert.deepEqual(await messenger.sweepForkNotices(), { relayed: 0, owed: 1 }, 'still refused: kept for the next sweep')
  refuse = false
  assert.deepEqual(await messenger.sweepForkNotices(), { relayed: 1, owed: 0 })
  assert.deepEqual(await messenger.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.equal(notified.length, 1)
  assert.match(notified[0].text, /「Owner Bot（分身）」（bot-owner）からあなたへ次のメッセージが届いています。\n\nFORK_LATE: asked .+ JST, answered .+ JST, relayed \d+m later\. It shows the target's state at that time, not now\.\n\nA\.$/)
})

test('an admission-refused relay leaves no relay row, so a restarted process still owes it and relays it once', async t => {
  let callbacks
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  first.messenger.admitWork = () => () => { throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) }
  await callbacks.onAnswer('A.')
  await settle()
  assert.deepEqual(await first.messenger.sweepForkNotices(), { relayed: 0, owed: 1 })
  assert.ok(!(await first.rows()).some(row => row.in_reply_to), 'no relay row, stopped or otherwise')
  const notified = []
  const restarted = new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath,
    transport: { async notify(bot, text) { notified.push(text); return { delivery: 'running' } } } })
  assert.deepEqual(await restarted.sweepForkNotices(), { relayed: 1, owed: 0 })
  assert.deepEqual(await restarted.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.equal(notified.length, 1)
  assert.match(notified[0], /\n\nA\.$/)
  assert.equal((await first.rows()).filter(row => row.in_reply_to === 'id-2').length, 1)
})

for (const recovery of ['resume', 'restart']) test(`a global stop during the relay preparation awaits leaves no relay row; ${recovery} relays it once`, async t => {
  let callbacks, paused = false
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  // Like the real checker: captured at start, refuses if a stop happened since.
  first.messenger.admitWork = () => () => { if (paused) throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) }
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  first.messenger.requireAccess = async () => { throw new Error('ACCESS_LOST') } // live relay lost before its row
  await callbacks.onAnswer('A.')
  await settle()
  first.messenger.requireAccess = async () => { paused = true } // the stop lands inside prepareDirect's access await
  assert.deepEqual(await first.messenger.sweepForkNotices(), { relayed: 0, owed: 1 })
  assert.ok(!(await first.rows()).some(row => row.in_reply_to), 'no relay row after a stop during preparation')
  paused = false
  const sweeper = recovery === 'resume' ? (first.messenger.requireAccess = async () => {}, first.messenger)
    : new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath, transport: { async notify() { return { delivery: 'running' } } } })
  assert.deepEqual(await sweeper.sweepForkNotices(), { relayed: 1, owed: 0 })
  assert.deepEqual(await sweeper.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.equal((await first.rows()).filter(row => row.in_reply_to === 'id-2').length, 1)
})

test('a sweep relay says how old it is; overlapping sweeps relay it once; an error after handover is never resent', async t => {
  const clock = ['2026-11-11T11:30:00.000Z']
  let callbacks
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  first.messenger.now = () => clock[0]
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  clock[0] = '2026-11-11T11:31:20.000Z'
  first.messenger.requireAccess = async () => { throw new Error('AI_GLOBAL_PAUSED') } // relay lost before its row
  await callbacks.onAnswer('Old answer.')
  await settle()
  // New process 10 h later: two ticks overlap while the first relay is still being handed over.
  const notified = [], release = Promise.withResolvers(), entered = Promise.withResolvers()
  const second = new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath, now: () => '2026-11-11T21:51:00.000Z',
    transport: { async notify(bot, text) { notified.push(text); entered.resolve(); await release.promise; throw Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' }) } } })
  const a = second.sweepForkNotices()
  await entered.promise // observed: the first sweep is inside notify; a fixed sleep let the second sweep reach notify first and wait on release forever
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 0, owed: 0 }, 'claimed by the sweep in flight')
  release.resolve()
  assert.deepEqual(await a, { relayed: 1, owed: 0 }, 'handed over: the relay row is the issued notice, the timeout is not resent')
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.equal(notified.length, 1)
  assert.match(notified[0], /\n\nFORK_LATE: asked 2026-11-11 20:30 JST, answered 2026-11-11 20:31 JST, relayed 10h20m later\. It shows the target's state at that time, not now\.\n\nOld answer\.$/)
  const relayRows = (await first.rows()).filter(row => row.schema === 'bellteam.direct-message.v1' && row.in_reply_to === 'id-2')
  assert.equal(relayRows.length, 1)
})

test('a new process sweeps inquiries the lost one left: saved answer, interrupted, never a refusal or a fork asker', async t => {
  const callbacks = []
  const first = await setup(t, async (bot, text, options) => { callbacks.push(options); return { delivery: 'running' } })
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'answered, relay lost' })
  const access = first.messenger.requireAccess
  first.messenger.requireAccess = async () => { throw new Error('AI_GLOBAL_PAUSED') } // the relay fails before its row; the process is then lost
  await callbacks[0].onAnswer('Saved answer.')
  await settle()
  first.messenger.requireAccess = access
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'still running' })
  void first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'fork asker', askerSeat: { kind: 'fork', forkId: 'f-1' } }) // waits for its answer (tool result)
  await settle()
  first.messenger.transport.forkInquiry = async () => { throw Object.assign(new Error('FORK_UNAVAILABLE'), { code: 'FORK_UNAVAILABLE', status: 503 }) }
  await assert.rejects(first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'refused' }), { code: 'FORK_UNAVAILABLE' })
  first.notified.length = 0
  // Same log, new process: a fresh messenger knows nothing in memory.
  const { BellTeamMessenger: Messenger } = await import('../src/messenger.mjs')
  const notified = []
  const second = new Messenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath, deliveryId: (() => { let n = 100; return () => `id-${++n}` })(),
    transport: { async notify(bot, text) { notified.push({ bot: bot.id, text }); return { delivery: 'running' } } } })
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 2, owed: 0 })
  assert.deepEqual(notified.map(item => item.text.split('\n\n').at(-1)).sort(), ['FORK_FAILED: INTERRUPTED', 'Saved answer.'])
  assert.ok(notified.every(item => item.bot === asker.id))
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 0, owed: 0 })
  // A third process sees the relay rows and owes nothing.
  const third = new Messenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath, transport: { notify: () => assert.fail('nothing owed') } })
  assert.deepEqual(await third.sweepForkNotices(), { relayed: 0, owed: 0 })
})

test('a post-accept failure is saved before its relay, so a new process still owes it after the relay and process are lost', async t => {
  let callbacks
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  first.messenger.requireAccess = async () => { throw new Error('AI_GLOBAL_PAUSED') } // the relay fails before its row
  await callbacks.onStatus('failed', { code: 'FORK_FAILED', delivery_error: { code: 'FORK_FAILED' }, reason: 'NATIVE_EXITED' })
  await settle()
  const saved = await first.rows()
  assert.ok(saved.some(row => row.schema === 'bellteam.interim-word.v1' && row.kind === 'error' && row.seat?.kind === 'fork'
    && row.group_id === 'id-2' && row.text === 'FORK_FAILED: NATIVE_EXITED'), 'the outcome row is written before the relay')
  assert.ok(!saved.some(row => row.in_reply_to), 'no relay row yet')
  const notified = []
  const second = new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath,
    transport: { async notify(bot, text) { notified.push({ bot: bot.id, text }); return { delivery: 'running' } } } })
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 1, owed: 0 })
  assert.equal(notified[0].bot, asker.id)
  assert.match(notified[0].text, /FORK_FAILED: NATIVE_EXITED$/)
})

test('the failure outcome row is written before the failed status, so a loss between them still owes the failure', async t => {
  let callbacks
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'Q' })
  // The process dies at the status write: the outcome row is already saved, the status is not.
  first.messenger.appendDeliveryStatus = async () => { throw new Error('PROCESS_EXIT') }
  await assert.rejects(callbacks.onStatus('failed', { code: 'FORK_FAILED', delivery_error: { code: 'FORK_FAILED' }, reason: 'NATIVE_EXITED' }), /PROCESS_EXIT/)
  const saved = await first.rows()
  const inquiry = saved.find(row => row.schema === 'bellteam.direct-message.v1' && row.delivery_id === 'id-2')
  assert.equal(inquiry.delivery, 'running')
  assert.ok(!saved.some(row => row.schema === 'bellteam.delivery-status.v1' && row.delivery_id === 'id-2' && row.delivery === 'failed'))
  assert.ok(saved.some(row => row.kind === 'error' && row.group_id === 'id-2'), 'outcome row saved first')
  const notified = []
  const second = new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath,
    transport: { async notify(bot, text) { notified.push(text); return { delivery: 'running' } } } })
  assert.deepEqual(await second.sweepForkNotices(), { relayed: 1, owed: 0 })
  assert.match(notified[0], /FORK_FAILED: NATIVE_EXITED$/, 'the saved failure wins over INTERRUPTED')
})

test('the first sweep settles inquiry rows a lost process left running; a live row is left to its callbacks', async t => {
  let callbacks
  const first = await setup(t, async (bot, text, options) => { callbacks = options; return { delivery: 'running' } })
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'answered' }) // id-2
  await callbacks.onAnswer('A.') // relayed; the process is lost before delivered
  await settle()
  await first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'lost' }) // id-6, lost while running
  void first.messenger.askReadonly({ from: asker.id, target: owner.id, message: 'fork asker', askerSeat: { kind: 'fork', forkId: 'f' } }) // id-8, never answered
  await settle()
  const entries = await first.messenger.store.entries()
  assert.deepEqual(unsettledForkInquiries(entries).map(row => [row.deliveryId, row.delivery]),
    [['id-2', 'delivered'], ['id-6', 'failed'], ['id-8', 'failed']])

  const restarted = new BellTeamMessenger({ bots: first.messenger.bots, logPath: first.messenger.store.logPath,
    transport: { async notify() { return { delivery: 'running' } } } })
  restarted.forkNotices.hold('id-8') // held live by this process
  await restarted.sweepForkNotices()
  const resolved = await restarted.store.entries()
  const status = id => resolved.find(row => row.schema === 'bellteam.direct-message.v1' && row.delivery_id === id)
  assert.equal(status('id-2').delivery, 'delivered')
  assert.equal(status('id-6').delivery, 'failed')
  assert.equal(status('id-8').delivery, 'running')
  const settled = (await first.rows()).filter(row => row.schema === 'bellteam.delivery-status.v1')
  await restarted.sweepForkNotices()
  assert.equal((await first.rows()).filter(row => row.schema === 'bellteam.delivery-status.v1').length, settled.length, 'settled once')
})

test('a first sweep in the gap right after the inquiry row is appended leaves the launching inquiry alone', async t => {
  let launched = false
  const { messenger, notified, rows } = await setup(t, async () => { launched = true; return { delivery: 'running' } })
  const append = messenger.append
  let swept = null
  // The sweep runs right after the inquiry row is durable, before askReadonly resumes.
  messenger.append = async function (row) {
    await append.call(this, row)
    if (!swept && row.seat?.kind === 'fork') swept = await this.sweepForkNotices()
  }
  const receipt = await messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?' })
  assert.equal(receipt.delivery, 'running'); assert.ok(launched)
  assert.deepEqual(swept, { relayed: 0, owed: 0 }, 'nothing owed for an inquiry still launching')
  assert.equal(notified.length, 0, 'no interruption notice')
  assert.equal((await rows()).filter(row => row.schema === 'bellteam.delivery-status.v1').length, 0, 'the row is not settled')
})

// A first sweep that runs while a pre-accept refusal writes its terminal status must not see running + not live.
async function refusalOverlap(t, { forkInquiry, admit, onMessage }) {
  const { messenger, notified, rows } = await setup(t, forkInquiry)
  if (admit) messenger.admitWork = admit
  if (onMessage) messenger.onMessage = onMessage
  const appendStatus = messenger.appendDeliveryStatus
  let swept = null, sweeping = false
  messenger.appendDeliveryStatus = async function (...args) {
    if (!sweeping) { sweeping = true; swept = await this.sweepForkNotices() } // during the terminal write
    return appendStatus.apply(this, args)
  }
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?' }))
  swept ??= await messenger.sweepForkNotices() // no terminal write happened: sweep right after the refusal
  assert.deepEqual(swept, { relayed: 0, owed: 0 }, 'a pre-accept refusal owes no notice')
  assert.equal(notified.length, 0, 'only the tool error, no interruption notice')
  const statuses = (await rows()).filter(row => row.schema === 'bellteam.delivery-status.v1').map(row => row.delivery)
  return { statuses, messenger }
}

test('a check() refusal keeps the inquiry live until its stopped status is durable', async t => {
  const { statuses } = await refusalOverlap(t, {
    forkInquiry: async () => assert.fail('never launched'),
    admit: () => () => { throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) },
  })
  assert.deepEqual(statuses, ['stopped'])
})

test('a forkInquiry refusal keeps the inquiry live until its failed status is durable', async t => {
  const { statuses } = await refusalOverlap(t, {
    forkInquiry: async () => { throw Object.assign(new Error('FORK_REFUSED'), { code: 'FORK_REFUSED' }) },
  })
  assert.deepEqual(statuses, ['failed'])
})

test('prepareDirect failing after the inquiry row is durable settles that row before live ends', async t => {
  const { statuses, messenger } = await refusalOverlap(t, {
    forkInquiry: async () => assert.fail('never launched'),
    onMessage: async row => { if (row.seat?.kind === 'fork') throw new Error('ON_MESSAGE_FAILED') },
  })
  assert.deepEqual(statuses, ['failed'])
  assert.equal(messenger.forkNotices.in('live').length, 0)
})

test('prepareDirect refusing before the inquiry row writes nothing and ends live', async t => {
  const { messenger, rows } = await setup(t, async () => assert.fail('never launched'))
  await assert.rejects(messenger.askReadonly({ from: 'bot-missing', target: owner.id, message: 'What is X?' }), /SENDER_NOT_FOUND/)
  assert.equal(messenger.forkNotices.in('live').length, 0)
  await assert.rejects(rows(), { code: 'ENOENT' }, 'no row at all')
})

// A refusal whose terminal status write fails stays live; the next normal sweep after storage recovers settles it.
async function transientStatusWrite(t, { forkInquiry, onMessage, refusal, status }) {
  const { messenger, notified, rows } = await setup(t, forkInquiry)
  if (onMessage) messenger.onMessage = onMessage
  const appendStatus = messenger.appendDeliveryStatus
  let broken = true
  messenger.appendDeliveryStatus = async function (...args) {
    if (broken) throw Object.assign(new Error('EIO'), { code: 'EIO' })
    return appendStatus.apply(this, args)
  }
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?' }), refusal, 'the tool error is the refusal')
  const statuses = async () => (await rows()).filter(row => row.schema === 'bellteam.delivery-status.v1').map(row => [row.delivery_id, row.delivery])
  assert.deepEqual(await messenger.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.deepEqual(await statuses(), [], 'storage still failing: nothing settled')
  assert.ok(messenger.forkNotices.isLive('id-2'), 'still held live')
  broken = false // storage recovers
  assert.deepEqual(await messenger.sweepForkNotices(), { relayed: 0, owed: 0 })
  assert.deepEqual(await statuses(), [['id-2', status]], 'the next normal sweep settles the same inquiry once')
  assert.equal(messenger.forkNotices.in('live').length, 0)
  await messenger.sweepForkNotices()
  assert.deepEqual(await statuses(), [['id-2', status]])
  assert.equal(notified.length, 0, 'never an interruption notice')
}

test('a forkInquiry refusal whose status write fails is settled by the next sweep after storage recovers', t =>
  transientStatusWrite(t, { forkInquiry: async () => { throw Object.assign(new Error('FORK_REFUSED'), { code: 'FORK_REFUSED' }) }, refusal: /FORK_REFUSED/, status: 'failed' }))

test('a durable row whose prepareDirect failed and whose status write fails is settled by the next sweep', t =>
  transientStatusWrite(t, { forkInquiry: async () => assert.fail('never launched'),
    onMessage: async row => { if (row.seat?.kind === 'fork') throw new Error('ON_MESSAGE_FAILED') }, refusal: /ON_MESSAGE_FAILED/, status: 'failed' }))

test('in the conversation child a forkInquiry refusal with an effect error code still writes its failed status', async t => {
  const { conversationCallbackFailureFields } = await import('../src/conversation/callbacks.mjs')
  const root = await mkdtemp(join(tmpdir(), 'fork-inquiry-')); t.after(() => rm(root, { recursive: true, force: true }))
  let n = 0
  const messenger = new BellTeamMessenger({
    bots: new Map([[asker.id, asker], [owner.id, owner]]), logPath: join(root, 'direct.jsonl'), deliveryId: () => `id-${++n}`,
    failureFields: conversationCallbackFailureFields, // the child's strict status fields
    transport: { async forkInquiry() { throw Object.assign(new Error('CONVERSATION_OPERATION_FAILED'), { code: 'CONVERSATION_OPERATION_FAILED', outcome: 'not_accepted', status: 503 }) } },
  })
  await assert.rejects(messenger.askReadonly({ from: asker.id, target: owner.id, message: 'What is X?' }), /CONVERSATION_OPERATION_FAILED/)
  const rows = (await readFile(join(root, 'direct.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.filter(row => row.schema === 'bellteam.delivery-status.v1').map(row => [row.delivery_id, row.delivery]), [['id-2', 'failed']])
  assert.equal(messenger.forkNotices.in('refused').length, 0, 'nothing left to retry')
  assert.equal(messenger.forkNotices.in('live').length, 0)
})
