import assert from 'node:assert/strict'
import test from 'node:test'

import { createRoomApi, roomSummary } from '../src/http-room-api.mjs'

const work = (summary, at, status = 'current') => ({ state: 'working', summary, summaryStatus: status, summaryUpdatedAt: at, observedAt: at, source: 'background_agent' })

test('roomSummary: the newest current summary among the members; none when no member has one', () => {
  assert.deepEqual(roomSummary([
    { botId: 'bot-a', currentWork: work('古い要約', '2026-12-04T09:00:00.000Z') },
    { botId: 'bot-b', currentWork: work('新しい要約', '2026-12-04T09:05:00.000Z') },
    { botId: 'bot-c', currentWork: work('期限切れ', '2026-12-04T09:09:00.000Z', 'stale') },
    { botId: 'bot-d', currentWork: { state: 'idle', summary: null, summaryStatus: 'missing', summaryUpdatedAt: null } }]),
  { text: '新しい要約', botId: 'bot-b', at: '2026-12-04T09:05:00.000Z' })
  assert.equal(roomSummary([{ botId: 'bot-d', currentWork: { state: 'idle', summary: null, summaryStatus: 'missing', summaryUpdatedAt: null } }]), null)
  assert.equal(roomSummary([]), null)
})

test('GET /api/rooms gives every room summary (or null) next to recent and currentWork', async () => {
  const rooms = new Map([['room-a', { id: 'room-a', name: 'A', memberIds: ['bot-a', 'bot-b'] }], ['room-b', { id: 'room-b', name: 'B', memberIds: ['bot-c'] }]])
  rooms.refresh = async () => rooms
  const bots = new Map(['bot-a', 'bot-b', 'bot-c'].map(id => [id, { id }]))
  const stamps = { 'bot-a': work('調べている', '2026-12-04T09:00:00.000Z'), 'bot-b': work('直している', '2026-12-04T09:02:00.000Z'), 'bot-c': { state: 'idle', summary: null, summaryStatus: 'missing', summaryUpdatedAt: null, observedAt: null, source: null } }
  const api = createRoomApi({ bots, rooms, transport: { currentWork: bot => stamps[bot.id] }, sources: async () => [] })
  let status, body
  const response = { writeHead(code) { status = code }, end(text) { body = JSON.parse(text) }, setHeader() {} }
  assert.notEqual(await api({ method: 'GET', headers: {} }, response, new URL('http://x/api/rooms')), false)
  assert.equal(status, 200)
  assert.deepEqual(body.rooms.map(room => [room.id, room.summary]), [['room-a', { text: '直している', botId: 'bot-b', at: '2026-12-04T09:02:00.000Z' }], ['room-b', null]])
})

test('GET /api/rooms/:id/messages: the page\'s own room check answers, and the list of every room is not read first', async () => {
  let refreshed = 0, status, body
  const response = { writeHead(code) { status = code }, end(text) { body = JSON.parse(text) }, setHeader() {} }
  const failing = code => async () => { throw Object.assign(new Error(code), { code }) }
  const api = messagePage => createRoomApi({ rooms: { async refresh() { refreshed++ }, has: () => true }, messagePage })
  const read = messagePage => api(messagePage)({ method: 'GET', headers: {} }, response, new URL('http://x/api/rooms/room-a/messages?limit=10'))
  await read(async (kind, id) => ({ items: [], kind, id }))
  assert.deepEqual([status, body, refreshed], [200, { items: [], kind: 'rooms', id: 'room-a' }, 0])
  // The child's refusal crosses the channel as a code; an in-process store throws "ROOM_NOT_FOUND: <id>".
  for (const messagePage of [failing('ROOM_NOT_FOUND'), async () => { throw new Error('ROOM_NOT_FOUND: room-a') }]) {
    await read(messagePage)
    assert.deepEqual([status, body, refreshed], [404, { error: 'ROOM_NOT_FOUND' }, 0])
  }
  for (const code of ['ROOM_MEMBER_REQUIRED', 'CONVERSATION_UNAVAILABLE']) await assert.rejects(read(failing(code)), { code })
})
