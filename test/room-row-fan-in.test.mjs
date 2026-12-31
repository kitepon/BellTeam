import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RoomRegistry } from '../src/room-registry.mjs'
import { RoomRowFanIn } from '../src/room-row-fan-in.mjs'
import { appendRoomEntries, roomEntry } from '../src/room-timeline.mjs'
import { TimelineIndex, recentTimeline } from '../src/timeline-index.mjs'
import { ConversationStore } from '../src/conversation-store.mjs'
import { writeFile } from 'node:fs/promises'

// room-v2: the body's writer for machine rows and Owner cards (room-row-fan-in.mjs)
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-rows-'))
  const bots = new Map(['bot-a', 'bot-b'].map(id => [id, { id, name: id.toUpperCase() }]))
  let n = 0
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => ['room-a', 'room-b'][n++] })
  await rooms.initialize()
  await rooms.create({ name: 'A', memberIds: ['bot-a'] })
  await rooms.create({ name: 'B', memberIds: ['bot-b'] })
  const events = [], reports = []
  return { rooms, events, reports, rows: new RoomRowFanIn({ roomsRoot: join(root, 'rooms'), bots, notify: change => events.push(change), report: error => reports.push(error) }) }
}
const machineRow = (seq, extra = {}) => ({ id: `me-${seq}-0`, kind: 'machine_event', direction: 'incoming', at: `2026-12-04T00:00:0${seq}.000Z`, message: 'tool_use: Bash', machine_event: { view: 'tool_use', display: 'fold' }, ...extra })

test('機械席の行は、そのBotが入っている部屋の統合ログへだけ書かれ、部屋のSSEが出る', async t => {
  const f = await fixture(t)
  await f.rows.rows('bot-a', [machineRow(1), machineRow(2)])
  assert.deepEqual((await f.rooms.messages('room-a')).map(item => [item.id, item.kind, item.botId]), [['bot-a:me-1-0', 'machine_event', 'bot-a'], ['bot-a:me-2-0', 'machine_event', 'bot-a']])
  assert.deepEqual(await f.rooms.messages('room-b'), [])
  assert.deepEqual(f.events, [{ all: false, topics: ['timeline'], botIds: [], roomIds: ['room-a'] }])
})

test('会話の子と本体が同じ部屋ログへ同時に書いても、行が混ざらず全部残る', async t => {
  const f = await fixture(t), path = join(f.rooms.roomPath('room-a'), 'timeline.jsonl')
  const bot = { id: 'bot-a', name: 'A' }
  await Promise.all([
    ...Array.from({ length: 25 }, (_, i) => f.rows.rows('bot-a', [machineRow(i % 9, { id: `body-${i}`, message: 'x'.repeat(5000) })])),
    ...Array.from({ length: 25 }, (_, i) => appendRoomEntries(path, [roomEntry(bot, { id: `child-${i}`, kind: 'message', at: '2026-12-04T00:00:00.000Z', message: 'y'.repeat(5000) })])),
  ])
  assert.equal((await f.rooms.messages('room-a')).length, 50)
})

test('Ownerカードは変わった行だけを書き直し、同じ行は二度書かない', async t => {
  const f = await fixture(t)
  const source = new EventEmitter(), rows = [{ id: 'q1', kind: 'owner_question', at: '2026-12-04T00:00:01.000Z', message: '?', owner_question: { status: 'open' } }]
  source.watch = listener => { source.on('change', listener); return () => source.off('change', listener) }
  source.timelineView = ({ botId }) => new TimelineIndex(botId === 'bot-a' ? rows : [])
  f.rows.watchCards(source)
  const settle = async () => { await f.rows.queue; await new Promise(resolve => setImmediate(resolve)); await f.rows.queue }
  source.emit('change', { botIds: ['bot-a'] }); await settle()
  source.emit('change', { botIds: ['bot-a'] }); await settle()
  rows[0] = { ...rows[0], owner_question: { status: 'answered' } }
  source.emit('change', { botIds: ['bot-a'] }); await settle()
  const messages = await f.rooms.messages('room-a')
  assert.deepEqual(messages.map(item => [item.id, item.owner_question.status]), [['bot-a:q1', 'answered']])
  assert.equal(f.events.length, 2)
})

test('部屋ログへ書けなかった時は報告し、次の行は止まらない', async t => {
  const f = await fixture(t)
  const original = f.rows.registry.appendEntries
  f.rows.registry.appendEntries = async () => { throw Object.assign(new Error('x'), { code: 'DISK_FULL' }) }
  await assert.rejects(f.rows.rows('bot-a', [machineRow(1)]), { code: 'DISK_FULL' })
  assert.deepEqual(f.reports.map(error => error.code), ['DISK_FULL'])
  f.rows.registry.appendEntries = original
  await f.rows.rows('bot-a', [machineRow(2)])
  assert.deepEqual((await f.rooms.messages('room-a')).map(item => item.id), ['bot-a:me-2-0'])
})

test('本体が保存したOwnerの直接発言は、そのBotが入っている部屋の統合ログへ書かれる（room-log-owner-dm）', async t => {
  const f = await fixture(t), logPath = join(await mkdtemp(join(tmpdir(), 'bellteam-direct-')), 'direct-messages.jsonl')
  const record = { schema: 'bellteam.direct-message.v1', delivery_id: 'd-1', from: 'user', target: 'bot-a', at: '2026-12-04T08:00:00.000Z', message: 'ルームそのものの修正もある', image: false, delivery: 'running' }
  await writeFile(logPath, JSON.stringify(record) + '\n')
  const store = new ConversationStore({ logPath, onCorruption: () => {} })
  await f.rows.records(record, saved => store.rowsOf(saved))
  assert.deepEqual((await f.rooms.messages('room-a')).map(item => [item.id, item.kind, item.direction, item.message]), [['bot-a:d-1', 'message', 'outgoing', 'ルームそのものの修正もある']])
  assert.deepEqual(await f.rooms.messages('room-b'), [])
  assert.deepEqual(f.events.at(-1), { all: false, topics: ['timeline'], botIds: [], roomIds: ['room-a'] })
  assert.deepEqual(f.reports, [])
})

test('部屋一覧の最新行は、畳まれた機械の行を飛ばして直前の会話の行を選ぶ', () => {
  const rows = new TimelineIndex([
    { id: 'a', kind: 'message', direction: 'outgoing', at: '2026-12-04T08:00:00.000Z', message: 'hi' },
    machineRow(1, { at: '2026-12-04T08:00:05.000Z' }),
  ])
  const keep = item => item.kind !== 'machine_event' || item.machine_event?.display === 'show'
  assert.equal(recentTimeline([rows], keep).id, 'a')
  assert.equal(recentTimeline([rows]).kind, 'machine_event')
})

test('a single entry is appended to the named room and notifies its timeline; a failed write is only reported', async t => {
  const f = await fixture(t)
  await f.rows.entry('room-a', { schema: 'bellteam.room-timeline.v1', item: { id: 'send:s', kind: 'room_send_refused', at: '2026-12-31T00:00:00.000Z', room_send: 's', refused: [] } })
  assert.deepEqual(f.events.at(-1).roomIds, ['room-a'])
  await f.rows.entry('room-missing', { item: {} })
  assert.equal(f.reports.length, 1)
})
