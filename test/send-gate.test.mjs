import assert from 'node:assert/strict'
import test from 'node:test'

import { callConversationTool, conversationTools } from '../src/mcp-conversation-tools.mjs'
import { directEnvelope } from '../src/messenger.mjs'
import { TimelineIndex } from '../src/timeline-index.mjs'
import { GEMINI_WEB_TAIL, createSendGate, OWNER_CHECK_CODE, OWNER_SKILL, OWNER_SKILL_PATH, RECEIVER_LINE, ownerCheckRefusal, ownerSkillPath, receiverLine } from '../src/conversation/send-gate.mjs'

const registry = new Map([
  ['bot-a', { id: 'bot-a', name: 'A' }],
  ['bot-b', { id: 'bot-b', name: 'B', position: '開発', role: '開発担当' }],
  ['bot-c', { id: 'bot-c', name: 'C' }],
])
const setup = ({ failOnce = false } = {}) => {
  const sent = []
  let fail = failOnce
  const context = { registry, from: 'bot-a', sendGate: createSendGate(),
    deliverMessage: async value => { if (fail) { fail = false; throw new Error('BOT_STOPPED') } sent.push(value); return { delivery: 'running' } } }
  const send = target => callConversationTool({ ...context, name: 'sendmessage', args: { target, message: 'm' } })
  return { sent, send }
}

test('first sendmessage to a Bot is refused and stores nothing, the next one for the same pair is delivered once', async () => {
  const { sent, send } = setup()
  await assert.rejects(send('B'), error => error.code === OWNER_CHECK_CODE && error.message.includes(OWNER_SKILL) && error.message.includes('「B」（開発 / 開発担当、bot-b）'))
  assert.equal(sent.length, 0)
  assert.deepEqual(await send('bot-b'), { delivery: 'running' })
  assert.equal(sent.length, 1)
  await assert.rejects(send('bot-b'), { code: OWNER_CHECK_CODE }, 'a pass is for one message')
})

test('a read arms only the returned targets for one delivery within 30 minutes, and never shortens a refusal', () => {
  let at = 0
  const gate = createSendGate({ now: () => at })
  const b = registry.get('bot-b'), c = registry.get('bot-c')
  gate.armRead('bot-a', ['bot-b'])
  gate.admit('bot-a', b)()
  assert.throws(() => gate.admit('bot-a', b), { code: OWNER_CHECK_CODE }, 'a read pass is for one message')
  assert.throws(() => gate.admit('bot-a', c), { code: OWNER_CHECK_CODE }, 'an unread target is refused')
  gate.armRead('bot-a', ['bot-b', 'bot-c'])
  at = 24 * 60 * 60 * 1000
  gate.admit('bot-a', b)(); gate.admit('bot-a', c)()
  gate.armRead('bot-a', ['bot-b'])
  at += 30 * 60 * 1000
  assert.throws(() => gate.admit('bot-a', b), { code: OWNER_CHECK_CODE }, 'expired')
})

test('each target is judged on its own, and user and unknown targets are not gated', async () => {
  const { sent, send } = setup()
  await assert.rejects(send('bot-b'), { code: OWNER_CHECK_CODE })
  await assert.rejects(send('bot-c'), { code: OWNER_CHECK_CODE })
  await send('bot-c')
  assert.deepEqual(sent.map(value => value.target), ['bot-c'])
  await send('user')
  assert.equal(sent.at(-1).target, 'user')
  await assert.rejects(send('missing'), /BOT_NOT_FOUND/u)
})

test('a delivery that fails after the pass keeps the pass for the retry', async () => {
  const { sent, send } = setup({ failOnce: true })
  await assert.rejects(send('bot-b'), { code: OWNER_CHECK_CODE })
  await assert.rejects(send('bot-b'), /BOT_STOPPED/u)
  await send('bot-b')
  assert.equal(sent.length, 1)
})

test('the receiver line goes into a Bot request, not into the Owner, scheduler or fork answer envelope', () => {
  const bot = { id: 'bot-a', name: 'A', position: '', role: '' }
  assert.equal(directEnvelope(bot, '本文'), `「A」（bot-a）からあなたへ次のメッセージが届いています。\n\n${RECEIVER_LINE}\n\n本文`)
  assert.equal(directEnvelope(bot, '本文', { fork: true }).includes(RECEIVER_LINE), true)
  for (const id of ['user', 'scheduler']) assert.doesNotMatch(directEnvelope({ id, name: id }, '本文'), /assign-owner/u)
  assert.doesNotMatch(directEnvelope(bot, '本文', { answer: true }), /assign-owner/u)
  assert.ok(RECEIVER_LINE.includes(OWNER_SKILL))
  assert.match(conversationTools.find(tool => tool.name === 'sendmessage').description, /assign-owner/u)
})

test('a gemini-web receiver gets no receiver line; its sender-side refusal is plain words', () => {
  const gem = { id: 'bot-g', terminalId: '', harness: 'gemini-web', projectRoot: '/srv/bellteam/bots/bot-g' }
  const from = { id: 'bot-a', name: 'A', position: '', role: '' }
  assert.equal(receiverLine(gem), '')
  assert.equal(directEnvelope(from, '本文', { to: gem }), `「A」（bot-a）からあなたへ次のメッセージが届いています。\n\n本文\n\n${GEMINI_WEB_TAIL}`)
  assert.equal(directEnvelope(from, '本文', { to: gem, answer: true }), '「A」（bot-a）からあなたへ次のメッセージが届いています。\n\n本文')
  assert.equal(directEnvelope(from, '本文', { to: { ...gem, harness: 'claude' } }), `「A」（bot-a）からあなたへ次のメッセージが届いています。\n\n${RECEIVER_LINE}\n\n本文`)
  const target = { id: 'bot-b', name: 'B', position: '', role: '' }
  const message = ownerCheckRefusal(target, gem).message
  assert.doesNotMatch(message, /assign-owner|SKILL\.md|\/srv\//u)
  assert.match(message, /^SENDMESSAGE_OWNER_CHECK_REQUIRED/u)
  assert.match(ownerCheckRefusal(target, from).message, /assign-owner/u)
})

test('the skill path is the one valid on the seat that reads the text (remote: <workspaceRoot>/shared/tools)', () => {
  const mac = { id: 'bot-m', terminalId: 'mac', projectRoot: '/Users/q/BellTeam/bots/bot-m' }
  const win = { id: 'bot-w', terminalId: 'fox', projectRoot: 'C:\\Users\\q\\BellTeam\\bots\\bot-w' }
  assert.equal(ownerSkillPath({ id: 'bot-c', terminalId: '', projectRoot: '/srv/bellteam/bots/bot-c' }), OWNER_SKILL_PATH)
  assert.equal(ownerSkillPath(mac), '/Users/q/BellTeam/shared/tools/assign-owner/SKILL.md')
  assert.equal(ownerSkillPath(win), 'C:\\Users\\q\\BellTeam\\shared\\tools\\assign-owner\\SKILL.md')
  assert.equal(ownerSkillPath({ ...mac, projectRoot: '/odd/place' }), OWNER_SKILL_PATH)
  assert.equal(directEnvelope({ id: 'bot-a', name: 'A', position: '', role: '' }, '本文', { to: mac }).includes('/Users/q/BellTeam/shared/tools/assign-owner/SKILL.md'), true)
  const bot = { id: 'bot-b', name: 'B', position: '', role: '' }
  assert.throws(() => createSendGate().admit('bot-m', bot, mac), error => error.message.includes('/Users/q/BellTeam/shared/tools/assign-owner/SKILL.md'))
})

test('A3: a Bot sender header carries its id and a sanitized, capped assignment; user and scheduler are unchanged', () => {
  const from = { id: 'bot-a', name: 'A', position: '開発「X」\n(y)', role: '' }
  assert.equal(directEnvelope(from, '本文').split('\n')[0], '「A」（bot-a / 開発 X   y）からあなたへ次のメッセージが届いています。')
  assert.equal(directEnvelope({ ...from, position: 'x'.repeat(300) }, '本文').split('\n')[0].length, '「A」（bot-a / ）からあなたへ次のメッセージが届いています。'.length + 100)
  assert.equal(directEnvelope('scheduler', '本文').split('\n')[0], '「scheduler」からあなたへ次のメッセージが届いています。')
  assert.equal(directEnvelope({ id: 'user', name: 'u' }, '本文'), '「オーナー」からあなたへ次のメッセージが届いています。\n\n本文')
})

const peerRow = (id, at, direction, peer) => ({ id, at, kind: 'peer', direction, peer })
const withRows = (rows, extra = {}) => {
  const sent = []
  const context = { registry, from: 'bot-a', sendGate: createSendGate(), store: { timelineView: async () => new TimelineIndex(rows) },
    deliverMessage: async value => { sent.push(value); return { delivery: 'running' } }, ...extra }
  return { sent, call: (name, args) => callConversationTool({ ...context, name, args }) }
}

test('A2: one reply per inbound DM skips the first-call refusal and carries the reminder; the next send is gated again', async () => {
  const owed = withRows([peerRow('1', '2026-12-17T01:00:00Z', 'sent', 'bot-b'), peerRow('2', '2026-12-17T02:00:00Z', 'received', 'bot-b')])
  const receipt = await owed.call('sendmessage', { target: 'bot-b', message: 'r' })
  assert.equal(owed.sent.length, 1)
  assert.match(receipt.owner_check, /assign-owner/u)
  const notOwed = withRows([peerRow('1', '2026-12-17T02:00:00Z', 'sent', 'bot-b'), peerRow('2', '2026-12-17T01:00:00Z', 'received', 'bot-b')])
  await assert.rejects(notOwed.call('sendmessage', { target: 'bot-b', message: 'r' }), { code: OWNER_CHECK_CODE })
  const other = withRows([peerRow('2', '2026-12-17T02:00:00Z', 'received', 'bot-c')])
  await assert.rejects(other.call('sendmessage', { target: 'bot-b', message: 'r' }), { code: OWNER_CHECK_CODE }, 'an inbound DM from another Bot owes nothing to this one')
})

test('B3: an array target is checked and armed in one refusal naming every Bot, then delivered with a receipt each; a failed pair stays armed', async () => {
  let failC = true
  const sent = []
  const context = { registry, from: 'bot-a', sendGate: createSendGate(),
    deliverMessage: async value => { if (value.target === 'bot-c' && failC) { failC = false; throw new Error('BOT_STOPPED') } sent.push(value.target); return { delivery: 'running' } } }
  const call = args => callConversationTool({ ...context, name: 'sendmessage', args })
  await assert.rejects(call({ target: ['B', 'bot-c', 'bot-b'], message: 'm' }), error => error.code === OWNER_CHECK_CODE && error.message.includes('「B」') && error.message.includes('「C」'))
  assert.equal(sent.length, 0)
  const result = await call({ target: ['B', 'bot-c'], message: 'm' })
  assert.deepEqual(result.deliveries.map(row => [row.target, row.error ? 'error' : 'ok']), [['bot-b', 'ok'], ['bot-c', 'error']])
  assert.deepEqual(sent, ['bot-b'])
  const retry = await call({ target: ['bot-c'], message: 'm' })
  assert.deepEqual(sent, ['bot-b', 'bot-c'])
  assert.equal(retry.deliveries[0].receipt.delivery, 'running')
  await assert.rejects(call({ target: ['bot-b'], message: 'm' }), { code: OWNER_CHECK_CODE }, 'a settled pair is gated again')
})

test('D2: list_messages filters by peer and since on the index and pages over the filtered sequence', async () => {
  const rows = [
    peerRow('1', '2026-12-17T01:00:00Z', 'sent', 'bot-b'), peerRow('2', '2026-12-17T02:00:00Z', 'received', 'bot-c'),
    peerRow('3', '2026-12-17T03:00:00Z', 'received', 'bot-b'), { id: '4', at: '2026-12-17T04:00:00Z', kind: 'message', direction: 'outgoing' },
    peerRow('5', '2026-12-17T05:00:00Z', 'sent', 'bot-b'),
  ]
  const { call } = withRows(rows)
  const ids = page => page.items.map(row => row.id)
  assert.deepEqual(ids(await call('list_messages', { botId: 'bot-a', peer: 'B' })), ['1', '3', '5'])
  assert.deepEqual(ids(await call('list_messages', { botId: 'bot-a', peer: 'user' })), ['4'])
  const first = await call('list_messages', { botId: 'bot-a', peer: 'bot-b', limit: 2 })
  assert.deepEqual([ids(first), first.has_more], [['3', '5'], true])
  const second = await call('list_messages', { botId: 'bot-a', peer: 'bot-b', limit: 2, before: '3' })
  assert.deepEqual([ids(second), second.has_more], [['1'], false])
  assert.deepEqual(ids(await call('list_messages', { botId: 'bot-a', since: '2026-12-17T03:00:00Z' })), ['3', '4', '5'])
  assert.equal((await call('list_messages', { botId: 'bot-a' })).items.length, 5)
  await assert.rejects(call('list_messages', { botId: 'bot-a', since: 'nope' }), /TOOL_ARGUMENT_INVALID/u)
})

test('D2: list_room_messages filters by since and by member peer', async () => {
  const items = [
    { id: 'a:1', at: '2026-12-17T01:00:00Z', botId: 'bot-b', bot: { id: 'bot-b' }, direction: 'incoming' },
    { id: 'a:2', at: '2026-12-17T02:00:00Z', botId: 'bot-c', bot: { id: 'bot-c' }, direction: 'incoming' },
    { id: 'a:3', at: '2026-12-17T03:00:00Z', botId: 'bot-b', bot: { id: 'bot-b' }, direction: 'outgoing' },
  ]
  const rooms = { refresh: async () => {}, get: () => ({ id: 'r', memberIds: ['bot-a'] }), values: () => [], messageView: async () => new TimelineIndex(items) }
  const { call } = withRows([], { rooms })
  const ids = page => page.items.map(row => row.id)
  assert.deepEqual(ids(await call('list_room_messages', { roomId: 'r', peer: 'bot-b' })), ['a:1'])
  assert.deepEqual(ids(await call('list_room_messages', { roomId: 'r', peer: 'user' })), ['a:3'])
  assert.deepEqual(ids(await call('list_room_messages', { roomId: 'r', since: '2026-12-17T02:00:00Z' })), ['a:2', 'a:3'])
})
