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
  assert.notEqual(await api({ method: 'GET' }, response, new URL('http://x/api/rooms')), false)
  assert.equal(status, 200)
  assert.deepEqual(body.rooms.map(room => [room.id, room.summary]), [['room-a', { text: '直している', botId: 'bot-b', at: '2026-12-04T09:02:00.000Z' }], ['room-b', null]])
})
