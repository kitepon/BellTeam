import assert from 'node:assert/strict'
import test from 'node:test'
import { createOwnerRoomPost } from '../src/owner-room-post.mjs'
import { validateConversationInput } from '../src/conversation/requests.mjs'

const route = { room: 'room-a', mode: 'all', recipients: ['bot-a', 'bot-b'], routedBy: 'rule' }

test('an Owner room post is saved per recipient by the durable messenger and stays queued; the scheduler keeps the child path', async () => {
  const saved = [], child = []
  const post = createOwnerRoomPost({
    roomMessenger: { route: async () => route, sendroommessage: async input => (child.push(input), { ok: true, scheduler: true }) },
    messenger: { enqueueUserTurn: async input => (saved.push(input.target), { delivery: 'queued', delivery_id: 'd-' + input.target }) } })
  const result = await post.sendroommessage({ from: 'user', room: 'room-a', message: 'hi', images: [] })
  assert.deepEqual(saved, ['bot-a', 'bot-b'])
  assert.deepEqual([result.id, result.deliveries.map(item => item.delivery)], ['bot-a:d-bot-a', ['queued', 'queued']])
  assert.equal((await post.sendroommessage({ from: 'scheduler', room: 'room-a', message: 'tick' })).scheduler, true); assert.equal(child.length, 1)
})

test('one refused recipient is its own failure; all refused rethrows the first refusal with its code', async () => {
  const refuse = code => Object.assign(new Error(code), { code, status: 404 })
  const only = createOwnerRoomPost({ roomMessenger: { route: async () => route }, bots: new Map(), appendRoomEntry: async () => {}, messenger: { enqueueUserTurn: async input => { if (input.target === 'bot-a') throw refuse('BOT_NOT_FOUND'); return { delivery: 'queued', delivery_id: 'd' } } } })
  assert.deepEqual((await only.sendroommessage({ from: 'user', room: 'room-a', message: 'x' })).failed, [{ target: 'bot-a', code: 'BOT_NOT_FOUND' }])
  const none = createOwnerRoomPost({ roomMessenger: { route: async () => route }, messenger: { enqueueUserTurn: async () => { throw refuse('BOT_NOT_FOUND') } } })
  await assert.rejects(none.sendroommessage({ from: 'user', room: 'room-a', message: 'x' }), { code: 'BOT_NOT_FOUND', status: 404 })
})

// Centi pre-acceptance of 6b0d159d: a mock messenger hid that the real validator rejects keys present as undefined.
test('every enqueued turn passes the real conversation request validator, with and without optional keys', async () => {
  const seen = []
  const post = createOwnerRoomPost({ roomMessenger: { route: async () => route }, messenger: { enqueueUserTurn: async input => (seen.push(input), validateConversationInput('user.post', (({ roomSend: _mark, ...rest }) => rest)(input), { kind: 'owner' }), { delivery: 'queued', delivery_id: 'd' }) } })
  await post.sendroommessage({ from: 'user', room: 'room-a', message: 'plain' })
  await post.sendroommessage({ from: 'user', room: 'room-a', message: 'quoted', replyTo: 'bot-a:d1', replyQuote: { text: 'q' } })
  assert.equal(seen.length, 4); assert.equal(Object.hasOwn(seen[0], 'replyTo'), false); assert.equal(seen[2].replyTo, 'bot-a:d1')
})

test('a child that refuses room.route (old conversation row after a Body swap) keeps the old room.post path; other refusals pass through', async () => {
  const old = createOwnerRoomPost({ roomMessenger: { route: async () => { throw Object.assign(new Error('x'), { code: 'CONVERSATION_METHOD_FORBIDDEN', status: 403 }) }, sendroommessage: async () => ({ ok: true, viaChild: true }) }, messenger: { enqueueUserTurn: async () => { throw new Error('not reached') } } })
  assert.equal((await old.sendroommessage({ from: 'user', room: 'room-a', message: 'x' })).viaChild, true)
  const missing = createOwnerRoomPost({ roomMessenger: { route: async () => { throw Object.assign(new Error('x'), { code: 'ROOM_NOT_FOUND', status: 404 }) } }, messenger: {} })
  await assert.rejects(missing.sendroommessage({ from: 'user', room: 'r', message: 'x' }), { code: 'ROOM_NOT_FOUND' })
})

test('one mark goes to every recipient and only the refused ones get a room entry', async () => {
  const marks = [], appended = []
  const post = createOwnerRoomPost({ roomMessenger: { route: async () => ({ ...route, recipients: ['bot-a', 'bot-b#0123456789ab', 'bot-c'] }) }, bots: new Map([['bot-b', { name: 'B' }]]),
    appendRoomEntry: async (room, entry) => appended.push([room, entry]),
    messenger: { enqueueUserTurn: async input => { marks.push(input.roomSend); if (input.target.startsWith('bot-b')) throw Object.assign(new Error('x'), { code: 'BOT_NOT_FOUND' }); return { delivery: 'queued', delivery_id: 'd' } } } })
  await post.sendroommessage({ from: 'user', room: 'room-a', message: 'x' })
  assert.match(marks[0], /^[0-9a-f-]{36}$/u); assert.equal(new Set(marks).size, 1)
  assert.equal(appended.length, 1); assert.equal(appended[0][0], 'room-a')
  assert.deepEqual([appended[0][1].item.room_send, appended[0][1].item.refused], [marks[0], [{ target: 'bot-b#0123456789ab', name: 'B', code: 'BOT_NOT_FOUND' }]])
})
