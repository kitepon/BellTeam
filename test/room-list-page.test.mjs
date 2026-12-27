import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { validateConversationInput } from '../src/conversation/requests.mjs'
import { roomForwardSource } from '../src/origin-reference.mjs'
import { appendRoomEntries, roomEntry, RoomTimeline } from '../src/room-timeline.mjs'
import { newestPage, roomRowPeer } from '../src/timeline-index.mjs'

const at = n => `2026-12-17T0${n}:00:00Z`
const b = { id: 'bot-b', name: 'B' }, c = { id: 'bot-c', name: 'C' }

test('F3: room page filters on the Ref and forward source keeps forward.md row semantics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'room-page-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'timeline.jsonl'), image = { owner: 'user', file: 'x.png' }, origin = { kind: 'forward', from: c, at: at(0), content_start: 0 }
  await appendRoomEntries(path, [
    roomEntry(b, { id: '1', at: at(1), kind: 'message', direction: 'outgoing', message: '', image: true, imageAsset: image, imageAssets: [] }),
    roomEntry(b, { id: '2', at: at(2), kind: 'message', direction: 'incoming', message: 'fwd', origin, file_assets: [{ name: 'a' }] }),
    roomEntry(b, { id: '3', at: at(3), kind: 'peer', direction: 'received', peer: 'bot-z', peerName: 'Z', message: 'hi' }),
    roomEntry(c, { id: '4', at: at(4), kind: 'secret_request', direction: 'incoming', message: 'card' }),
    roomEntry(c, { id: '5', at: at(5), kind: 'machine_event', direction: 'incoming', message: 'tool', machine_event: { display: 'fold' } }),
  ])
  const timeline = new RoomTimeline(path)
  const source = async id => roomForwardSource(await timeline.source(id))
  const own = await source('bot-b:1')
  assert.deepEqual([own.sender.id, own.imageAssets], ['user', [image]])
  const forwarded = await source('bot-b:2')
  assert.deepEqual([forwarded.origin, forwarded.fileAssets.length], [origin, 1])
  assert.deepEqual((await source('bot-b:3')).sender, { id: 'bot-z', name: 'Z' })
  assert.equal(await source('bot-c:4'), null)
  assert.equal(await source('bot-c:5'), null)

  const index = await timeline.view()
  assert.equal(index.nodes[0].key.peer, 'user')
  const page = newestPage(index, { limit: 1, peer: 'bot-b' }, roomRowPeer)
  assert.deepEqual([page.items.map(row => row.id), page.has_more], [['bot-b:3'], true])
})

test('F3: history.page room-list / room-source are closed shapes', () => {
  const actor = { kind: 'bot', botId: 'bot-b' }, base = { kind: 'room-list', id: 'r', cards: [], query: { limit: '100', before: null, since: null, peer: null } }
  const check = params => validateConversationInput('history.page', params, actor)
  assert(check(base))
  assert(check({ ...base, kind: 'room-source', query: { id: 'bot-b:1' } }))
  for (const bad of [{ cards: [[]] }, { query: { ...base.query, limit: '501' } }, { query: { ...base.query, after: null } }, { kind: 'room-source', query: { id: '' } }])
    assert.throws(() => check({ ...base, ...bad }))
})
