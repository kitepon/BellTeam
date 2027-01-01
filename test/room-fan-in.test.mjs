import assert from 'node:assert/strict'
import { access, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RoomFanIn } from '../src/room-fan-in.mjs'
import { RoomRegistry } from '../src/room-registry.mjs'

async function fixture(t, rowsOf) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-fan-in-'))
  const bots = new Map(['bot-a', 'bot-b', 'bot-c'].map(id => [id, { id, name: id.toUpperCase() }]))
  let n = 0
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => ['room-ab', 'room-b'][n++] })
  await rooms.initialize()
  await rooms.create({ name: 'AB', memberIds: ['bot-a', 'bot-b'] })
  await rooms.create({ name: 'B', memberIds: ['bot-b'] })
  const events = []
  return { rooms, events, fanIn: new RoomFanIn({ rooms, bots, rowsOf }), publish: async event => { events.push(event) } }
}
const row = (id, extra = {}) => ({ id, kind: 'message', direction: 'incoming', at: `2026-12-04T00:00:0${id.slice(-1)}.000Z`, message: id, ...extra })

test('一つの行は、そのメンバーが入っている部屋だけへ一行ずつ書かれ、部屋のSSEが出る', async t => {
  const f = await fixture(t, async () => [{ botId: 'bot-b', item: row('d1') }, { botId: 'bot-c', item: row('d2') }])
  await f.fanIn.record({}, f.publish)
  assert.deepEqual((await f.rooms.messages('room-ab')).map(item => [item.id, item.botId]), [['bot-b:d1', 'bot-b']])
  assert.deepEqual((await f.rooms.messages('room-b')).map(item => item.id), ['bot-b:d1'])
  assert.deepEqual(f.events.map(event => event.roomIds), [['room-ab', 'room-b']])
})

test('同じ部屋にいる二人のBot間の一通は一行（送信者の行）だけで、受信側の行は省く', async t => {
  const f = await fixture(t, async () => [
    { botId: 'bot-a', item: row('d3', { kind: 'peer', direction: 'sent', peer: 'bot-b' }) },
    { botId: 'bot-b', item: row('d3', { kind: 'peer', direction: 'received', peer: 'bot-a' }) }])
  await f.fanIn.record({}, f.publish)
  assert.deepEqual((await f.rooms.messages('room-ab')).map(item => item.id), ['bot-a:d3'])
  // a room that has only the receiver keeps its row: nobody else in the room has the sender's copy
  assert.deepEqual((await f.rooms.messages('room-b')).map(item => item.id), ['bot-b:d3'])
})

test('同じ行IDの後の保存（配送状態）は前の行を置き換え、保存順が部屋の順になる', async t => {
  const rows = [[{ botId: 'bot-a', item: row('d4', { delivery: 'running' }) }], [{ botId: 'bot-a', item: row('d4', { delivery: 'delivered' }) }], [{ botId: 'bot-a', item: row('d5') }]]
  const f = await fixture(t, async () => rows.shift())
  await Promise.all([f.fanIn.record({}, f.publish), f.fanIn.record({}, f.publish), f.fanIn.record({}, f.publish)])
  assert.deepEqual((await f.rooms.messages('room-ab')).map(item => [item.id, item.delivery ?? null]), [['bot-a:d4', 'delivered'], ['bot-a:d5', null]])
  assert.equal(f.events.length, 3)
})

test('メンバーのいない行や空の行は何も書かず、読めなかった時は呼出し側へ失敗を返す', async t => {
  const f = await fixture(t, async () => [])
  await f.fanIn.record({}, f.publish)
  assert.deepEqual(f.events, [])
  const broken = await fixture(t, async () => { throw new Error('ROWS_UNREADABLE') })
  await assert.rejects(broken.fanIn.record({}, broken.publish), /ROWS_UNREADABLE/u)
  await assert.rejects(access(join(broken.rooms.roomPath('room-ab'), 'timeline.jsonl')), /ENOENT/u)
})

test('Botの発言（message/interim/machine_event, incoming）は、読む時にsenderを持つ。古い行も、Ownerの行・既にsenderがある行はそのまま', async t => {
  const f = await fixture(t, async () => [
    { botId: 'bot-b', item: row('d1') },
    { botId: 'bot-b', item: row('d2', { kind: 'interim' }) },
    { botId: 'bot-b', item: row('d3', { kind: 'machine_event', sender: { id: 'bot-b', name: '席の名' } }) },
    { botId: 'bot-b', item: row('d4', { direction: 'outgoing' }) },
    { botId: 'bot-b', item: row('d5', { kind: 'peer', direction: 'received' }) }])
  await f.fanIn.record({}, f.publish)
  assert.deepEqual((await f.rooms.messages('room-b')).map(item => [item.id, item.sender ?? null]), [
    ['bot-b:d1', { id: 'bot-b', name: 'BOT-B' }], ['bot-b:d2', { id: 'bot-b', name: 'BOT-B' }], ['bot-b:d3', { id: 'bot-b', name: '席の名' }],
    ['bot-b:d4', null], ['bot-b:d5', null]])
})

test('the step to dispatching writes no room row and reads none; running does', async t => {
  let reads = 0
  const f = await fixture(t, async () => { reads++; return [{ botId: 'bot-a', item: row('d6', { delivery: 'running' }) }] })
  const status = delivery => ({ schema: 'bellteam.delivery-status.v1', delivery_id: 'd6', delivery })
  await f.fanIn.record(status('dispatching'), f.publish)
  assert.deepEqual([reads, f.events.length], [0, 0])
  await f.fanIn.record(status('running'), f.publish)
  assert.deepEqual((await f.rooms.messages('room-ab')).map(item => item.id), ['bot-a:d6'])
})
