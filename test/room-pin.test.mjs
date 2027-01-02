import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { validateConversationInput } from '../src/conversation/requests.mjs'
import { validateConversationResult } from '../src/conversation/results.mjs'
import { createRoomApi } from '../src/http-room-api.mjs'
import { RoomRegistry } from '../src/room-registry.mjs'
import { conversationTools } from '../src/mcp-conversation-tools.mjs'

const bots = new Map(['bot-a', 'bot-b', 'bot-c'].map(id => [id, { id }]))
async function registry(t, ids = ['room-a', 'room-b', 'room-c']) {
  const root = await mkdtemp(join(tmpdir(), 'room-pin-')); t.after(() => rm(root, { recursive: true, force: true }))
  let tick = 0, made = 0
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => ids[made++],
    now: () => new Date(Date.UTC(2027, 0, 2, 0, 0, tick++)) })
  await rooms.initialize()
  const saved = async id => JSON.parse(await readFile(join(root, 'rooms', id, 'room.json'), 'utf8'))
  return { rooms, saved, root }
}

test('pin: keep order on re-pin, drop the key on unpin, never take pinnedAt from input', async t => {
  const { rooms, saved, root } = await registry(t)
  await rooms.create({ name: 'A', memberIds: ['bot-a', 'bot-b'], pinnedAt: '2026-01-01T00:00:00Z' })
  assert.equal(Object.hasOwn(await saved('room-a'), 'pinnedAt'), false)
  const first = (await rooms.update('room-a', { pinned: true })).pinnedAt
  assert.equal((await rooms.update('room-a', { pinned: true })).pinnedAt, first)
  assert.equal((await rooms.update('room-a', { purpose: 'x' })).pinnedAt, first)
  await rooms.removeBot('bot-b')
  assert.equal(rooms.get('room-a').pinnedAt, first)
  validateConversationResult('room.update', { room: { ...rooms.get('room-a') } })
  await assert.rejects(rooms.update('room-a', { pinned: 'yes' }), /ROOM_PINNED_INVALID/u)
  await assert.rejects(rooms.update('room-a', { pinnedAt: first }), /ROOM_UPDATE_FIELD_INVALID/u)
  await rooms.update('room-a', { pinned: false })
  assert.equal(Object.hasOwn(await saved('room-a'), 'pinnedAt'), false)
  await writeFile(join(root, 'rooms/room-a/room.json'), JSON.stringify({ ...await saved('room-a'), pinnedAt: 'January 2, 2027' }))
  await rooms.refresh()
  assert.equal(Object.hasOwn(rooms.get('room-a'), 'pinnedAt'), false)
})

test('pin: only the Owner may send pinned', async t => {
  const bot = { kind: 'bot', botId: 'bot-a' }, update = changes => ({ roomId: 'room-a', changes })
  assert(validateConversationInput('room.update', update({ pinned: true }), { kind: 'owner' }))
  assert(validateConversationInput('room.update', update({ purpose: 'x' }), bot))
  assert.throws(() => validateConversationInput('room.update', update({ pinned: false }), bot), { status: 403, code: 'CONVERSATION_METHOD_FORBIDDEN' })
  const tool = conversationTools.find(item => item.name === 'update_room')
  assert.equal(Object.hasOwn(tool.inputSchema.properties, 'pinned'), false)
  assert.equal(tool.inputSchema.additionalProperties, false)
})

async function call(api, method, path, body) {
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const response = { headers: {}, setHeader(k, v) { this.headers[k] = v }, writeHead(status) { this.status = status; return this }, end(value) { this.body = value ? JSON.parse(value) : null } }
  await api(request, response, new URL(path, 'http://x'))
  return response
}

test('HTTP: pinned first, lamp from active members only, PATCH refusals', async t => {
  const { rooms } = await registry(t)
  for (const [name, memberIds] of [['A', ['bot-a']], ['B', ['bot-b']], ['C', ['bot-a', 'bot-c']]]) await rooms.create({ name, memberIds })
  const asked = []
  const roster = Object.assign(new Map(bots), { clientListingState: id => id === 'bot-c' ? 'pending' : 'active' })
  const transport = { runningBots: async list => { asked.push(list.map(bot => bot.id)); return new Set(['bot-b', 'bot-c']) },
    currentWork: () => undefined }
  const options = { bots: roster, rooms, transport, sources: async () => [] }
  const api = createRoomApi(options)
  assert.equal((await call(api, 'PATCH', '/api/rooms/room-c', { pinned: true })).body.room.pinned, true)
  await call(api, 'PATCH', '/api/rooms/room-b', { pinned: true })
  const list = (await call(api, 'GET', '/api/rooms')).body.rooms
  assert.deepEqual(list.map(room => [room.id, room.pinned, room.online, room.working]),
    [['room-c', true, false, false], ['room-b', true, true, false], ['room-a', false, false, false]])
  assert.deepEqual(asked, [['bot-a', 'bot-b']])
  assert.equal((await call(api, 'GET', '/api/rooms/room-a')).body.room.pinnedAt, null)
  for (const [body, error] of [[{ pinned: 1 }, 'ROOM_PINNED_INVALID'], [{ pinnedAt: null }, 'ROOM_UPDATE_FIELD_INVALID'], [[], 'ROOM_UPDATE_FIELD_INVALID']]) {
    const answer = await call(api, 'PATCH', '/api/rooms/room-a', body)
    assert.deepEqual([answer.status, answer.body.error], [400, error])
  }
  const seat = createRoomApi({ ...options, internal: true })
  assert.equal((await call(seat, 'PATCH', '/api/rooms/room-a', { pinned: true })).status, 403)
  assert.equal((await call(seat, 'PATCH', '/api/rooms/room-a', { purpose: 'x' })).status, 200)
})
