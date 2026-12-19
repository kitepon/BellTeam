import assert from 'node:assert/strict'
import test from 'node:test'
import { createOwnerRoomPost } from '../src/owner-room-post.mjs'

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
  const only = createOwnerRoomPost({ roomMessenger: { route: async () => route }, messenger: { enqueueUserTurn: async input => { if (input.target === 'bot-a') throw refuse('BOT_NOT_FOUND'); return { delivery: 'queued', delivery_id: 'd' } } } })
  assert.deepEqual((await only.sendroommessage({ from: 'user', room: 'room-a', message: 'x' })).failed, [{ target: 'bot-a', code: 'BOT_NOT_FOUND' }])
  const none = createOwnerRoomPost({ roomMessenger: { route: async () => route }, messenger: { enqueueUserTurn: async () => { throw refuse('BOT_NOT_FOUND') } } })
  await assert.rejects(none.sendroommessage({ from: 'user', room: 'room-a', message: 'x' }), { code: 'BOT_NOT_FOUND', status: 404 })
})
