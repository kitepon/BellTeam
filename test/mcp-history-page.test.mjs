import test from 'node:test'
import assert from 'node:assert/strict'
import { callConversationTool } from '../src/mcp-conversation-tools.mjs'

const rows = Array.from({ length: 1000 }, (_, i) => ({ id: 'r' + i, kind: 'message', at: new Date(Date.UTC(2026, 11, 5, 0, 0, i)).toISOString(), message: 'm' + i }))
const registry = { get: id => id === 'bot-b' ? { id } : undefined, has: id => id === 'bot-b' }
const store = { timeline: async () => rows }
const rooms = { refresh: async () => {}, get: () => ({ id: 'room-a', memberIds: ['bot-a'] }), has: () => true, messages: async () => rows }
const call = (name, args) => callConversationTool({ name, args, from: 'bot-a', registry, store, rooms })

test('list_messages / list_room_messages return the newest page, then older pages by before', async () => {
  for (const [name, key, id] of [['list_messages', 'botId', 'bot-b'], ['list_room_messages', 'roomId', 'room-a']]) {
    const first = await call(name, { [key]: id })
    assert.equal(first.items.length, 100); assert.equal(first.items.at(-1).id, 'r999'); assert.equal(first.has_more, true)
    const next = await call(name, { [key]: id, before: 'r150', limit: 500 })
    assert.equal(next.items.length, 150); assert.equal(next.items[0].id, 'r0'); assert.equal(next.items.at(-1).id, 'r149'); assert.equal(next.has_more, false)
    assert.equal((await call(name, { [key]: id, before: first.items[0].id, limit: 500 })).items.length, 500)
    assert.equal((await call(name, { [key]: id, limit: 5000 })).items.length, 500) // capped
  }
})
